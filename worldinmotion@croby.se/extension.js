// World in Motion — an animated line-art Earth as your GNOME wallpaper.
//
// GNOME Shell creates a Meta.BackgroundActor for every monitor (desktop,
// overview workspaces, lock screen, …) through BackgroundManager._createBackgroundActor.
// We hook that method and place a WorldLayer on top of each background actor.

import Cairo from 'cairo';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import St from 'gi://St';
import Meta from 'gi://Meta';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as Background from 'resource:///org/gnome/shell/ui/background.js';
import {Extension, InjectionManager} from 'resource:///org/gnome/shell/extensions/extension.js';

import GWeather from 'gi://GWeather';

import {formatTime} from 'resource:///org/gnome/shell/misc/dateUtils.js';

import {WorldRenderer} from './globe.js';
import {nextSunEvent} from './sun.js';
import {automaticLocation, currentTimezoneId, weatherSettings} from './location.js';

const PULSE_SECONDS = 3.2;
const RING_MIN = 4;   // ring radius range, in line widths
const RING_MAX = 28;
// Redraw on every tick while the globe moves at all (even slow sway reads as
// choppy if frames are skipped); only a truly still globe stops redrawing.
const MIN_MOVE_PX = 0.02;
const SUN_REDRAW_SECONDS = 30;  // redraw at least this often for the sun

const PaintArea = GObject.registerClass(
class WorldInMotionPaintArea extends St.DrawingArea {
    _init(painter) {
        super._init();
        this._painter = painter;
    }

    vfunc_repaint() {
        const cr = this.get_context();
        try {
            const [w, h] = this.get_surface_size();
            if (w > 0 && h > 0)
                this._painter(cr, w, h);
        } catch (e) {
            console.error(`World in Motion: ${e}\n${e.stack}`);
        } finally {
            cr.$dispose();
        }
    }
});

const WorldLayer = GObject.registerClass(
class WorldInMotionLayer extends Clutter.Actor {
    _init(ext, backgroundActor, monitorIndex, isDesktop) {
        super._init({reactive: false});
        this._ext = ext;
        this.monitorIndex = monitorIndex;
        this.isDesktop = isDesktop;
        this._size = [0, 0];
        this._R = 0;
        this._lw = 1;
        this._twinkles = [];

        this.add_constraint(new Clutter.BindConstraint({
            source: backgroundActor,
            coordinate: Clutter.BindCoordinate.SIZE,
        }));

        const r = () => this._ext.renderer;

        // Static backdrop: precomputed, dithered pixels (see backdropPixels).
        this._backdrop = new Clutter.Actor({content_gravity: Clutter.ContentGravity.RESIZE_FILL});
        this._backdrop.add_constraint(new Clutter.BindConstraint({
            source: this,
            coordinate: Clutter.BindCoordinate.SIZE,
        }));
        this.add_child(this._backdrop);

        this._starGroup = new Clutter.Actor();
        this.add_child(this._starGroup);

        // Zoom motion only: the disc and its glow, scaled by the compositor
        // (in the other motions they are part of the static backdrop).
        this._disc = new Clutter.Actor({content_gravity: Clutter.ContentGravity.RESIZE_FILL, visible: false});
        this._disc.set_pivot_point(0.5, 0.5);
        this.add_child(this._disc);

        // Lines and lighting are separate layers: between redraws the line
        // layer glides on the GPU while the lit disc and its rim stay put.
        // Both are drawn off-screen (see _startJob) and only copied here,
        // so a repaint inside the compositor's frame costs a fraction of a ms.
        this._globe = new PaintArea(cr => this._blit(cr, 'lines'));
        this.add_child(this._globe);
        this._light = new PaintArea(cr => this._blit(cr, 'light'));
        this.add_child(this._light);
        for (const a of [this._globe, this._light])
            a.set_pivot_point(0.5, 0.5);

        this._marker = new Clutter.Actor();
        this._rings = [0, 1].map(() => {
            const ring = new PaintArea((cr, w) => r().drawMarker(cr, w, this._lw, 'ring'));
            ring.set_pivot_point(0.5, 0.5);
            this._marker.add_child(ring);
            return ring;
        });
        this._core = new PaintArea((cr, w) => r().drawMarker(cr, w, this._lw, 'core'));
        this._marker.add_child(this._core);
        this.add_child(this._marker);

        // Clock / weather / sun widget, placed above or below the globe.
        this._infoBin = new St.Bin({reactive: false});
        this._info = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_align: Clutter.ActorAlign.CENTER,
        });
        this._infoBin.set_child(this._info);
        this._clock = new St.Label({x_align: Clutter.ActorAlign.CENTER});
        this._info.add_child(this._clock);
        this._place = new St.Label({x_align: Clutter.ActorAlign.CENTER});
        this._info.add_child(this._place);
        // Never shorten with "…": the labels always have room on the screen.
        for (const l of [this._clock, this._place])
            l.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        this._details = new St.BoxLayout({x_align: Clutter.ActorAlign.CENTER});
        this._info.add_child(this._details);
        this._weatherIcon = new St.Icon({y_align: Clutter.ActorAlign.CENTER});
        this._weatherLabel = new St.Label({y_align: Clutter.ActorAlign.CENTER});
        this._separator = new St.Label({text: '·', y_align: Clutter.ActorAlign.CENTER});
        this._sunIcon = new St.Icon({y_align: Clutter.ActorAlign.CENTER});
        this._sunLabel = new St.Label({y_align: Clutter.ActorAlign.CENTER});
        for (const a of [this._weatherIcon, this._weatherLabel, this._separator, this._sunIcon, this._sunLabel]) {
            this._details.add_child(a);
            a.clutter_text?.set_ellipsize(Pango.EllipsizeMode.NONE);
        }
        this.add_child(this._infoBin);

        this.connect('notify::allocation', () => this._queueRelayout());
        this.connect('notify::mapped', () => this._queueRelayout());
        this.connect('destroy', () => this._onDestroy());
    }

    // The size from the last completed allocation. (this.width falls back to
    // the *preferred* width, 0 here, whenever a relayout is pending.)
    _allocatedSize() {
        const box = this.get_allocation_box();
        return [Math.round(box.get_width()), Math.round(box.get_height())];
    }

    _queueRelayout() {
        const [w, h] = this._allocatedSize();
        if (w === this._size[0] && h === this._size[1])
            return;
        if (this._laterId)
            return;
        // Never resize children from inside an allocation cycle.
        this._laterId = global.compositor.get_laters().add(Meta.LaterType.BEFORE_REDRAW, () => {
            this._laterId = 0;
            this.relayout();
            return GLib.SOURCE_REMOVE;
        });
    }

    relayout() {
        const [w, h] = this._allocatedSize();
        if (w < 2 || h < 2)
            return;
        this._size = [w, h];
        console.log(`World in Motion: layout ${w}x${h} on monitor ${this.monitorIndex}`);
        const renderer = this._ext.renderer;
        const {cx, cy, R, lw} = renderer.layout(w, h);
        this._R = R;
        this._lw = lw;

        // Drawing surfaces: a square around the globe; when zooming, around
        // the largest globe but cut to the screen (plus a margin, so scaling
        // down between redraws never shows an empty edge).
        const zmax = renderer.zoomMax();
        this._zooming = zmax > 1;
        const even = v => 2 * Math.ceil(v / 2);
        let sw = even(2 * R + 4), sh = sw;
        if (this._zooming) {
            const full = even(2 * R * zmax + 4);
            sw = Math.min(full, even(w * 1.08));
            sh = Math.min(full, even(h * 1.08));
        }
        for (const a of [this._globe, this._light, this._disc]) {
            a.remove_all_transitions();
            a.set_scale(1, 1);
        }
        for (const a of [this._globe, this._light]) {
            a.set_size(sw, sh);
            a.set_position(Math.round(cx - sw / 2), Math.round(cy - sh / 2));
        }
        this._center = [this._globe.x + sw / 2, this._globe.y + sh / 2];
        this._side = [sw, sh];
        this._allocateBuffers();

        const ringSize = Math.ceil(2 * lw * RING_MAX + 4);
        for (const ring of this._rings) {
            ring.set_size(ringSize, ringSize);
            ring.set_position(-ringSize / 2, -ringSize / 2);
        }
        const coreSize = Math.ceil(lw * 26);
        this._core.set_size(coreSize, coreSize);
        this._core.set_position(-coreSize / 2, -coreSize / 2);

        this._layoutInfo(w, h, cx, cy, R);

        this._starGroup.destroy_all_children();
        this._twinkles = [];
        if (renderer.options.showStars) {
            const {line} = renderer.colors();
            const rgb = line.map(c => Math.round(c * 255)).join(',');
            for (const s of renderer.stars(w, h)) {
                if (!s.twinkle)
                    continue;
                const d = Math.max(2, Math.round(s.r * 2));
                const star = new St.Widget({
                    width: d,
                    height: d,
                    x: Math.round(s.x - d / 2),
                    y: Math.round(s.y - d / 2),
                    style: `background-color: rgba(${rgb},1); border-radius: ${d}px;`,
                });
                star._star = s;
                this._starGroup.add_child(star);
                this._twinkles.push(star);
            }
        }

        this.repaintAll();
    }

    repaintAll() {
        this._updateBackdrop();
        for (const a of [this._core, ...this._rings])
            a.queue_repaint();
        this._lastView = null;
        // Draw the globe right away (synchronously) so it never shows empty.
        const t = this._ext.renderer.timeSeconds;
        this._cancelJob();
        this._startJob(t, false);
        this._runJob(Infinity);
        this.tick(t, false, 0);
    }

    _updateBackdrop() {
        const [w, h] = this._size;
        const renderer = this._ext.renderer;
        const scale = this._scale ?? 1;
        const px = renderer.backdropPixels(w, h, scale, this._zooming ? 'zoom' : true);
        const content = St.ImageContent.new_with_preferred_size(w, h);
        const cogl = global.stage.context.get_backend().get_cogl_context();
        content.set_bytes(cogl, new GLib.Bytes(px.data), Cogl.PixelFormat.RGBA_8888,
            px.width, px.height, px.stride);
        this._backdrop.set_content(content);

        this._disc.visible = !!this._zooming;
        if (this._zooming) {
            // Drawn somewhat larger than its smallest size, so it stays
            // smooth when the compositor scales it up.
            const {cx, cy, R} = renderer.layout(w, h);
            const d = renderer.discPixels(R, scale * Math.min(2, renderer.zoomMax()));
            const dc = St.ImageContent.new_with_preferred_size(d.size, d.size);
            dc.set_bytes(cogl, new GLib.Bytes(d.data), Cogl.PixelFormat.RGBA_8888,
                d.width, d.height, d.stride);
            this._disc.set_content(dc);
            this._disc.set_size(d.size, d.size);
            this._disc.set_position(cx - d.size / 2, cy - d.size / 2);
        } else {
            this._disc.set_content(null);
        }
    }

    // --- off-screen globe rendering ----------------------------------------

    _allocateBuffers() {
        let scale = 1;
        try {
            scale = Math.max(1, this._globe.get_resource_scale());
        } catch {}
        this._scale = scale;
        const pw = Math.ceil(this._side[0] * scale), ph = Math.ceil(this._side[1] * scale);
        const make = () => ({
            lines: new Cairo.ImageSurface(Cairo.Format.ARGB32, pw, ph),
            light: new Cairo.ImageSurface(Cairo.Format.ARGB32, pw, ph),
            T: 0,
            R: 0,
        });
        this._cancelJob();
        this._front = null;
        this._back = make();
        this._spareBuf = make();
    }

    _blit(cr, which) {
        if (!this._front)
            return;
        cr.setOperator(Cairo.Operator.SOURCE);
        cr.scale(1 / this._scale, 1 / this._scale);
        cr.setSourceSurface(this._front[which], 0, 0);
        cr.paint();
    }

    // Prepare the globe as it will look at time T, into the back buffer.
    // The work is a generator run in small slices by the extension's idle
    // scheduler, between compositor frames.
    _startJob(T, schedule = true) {
        const renderer = this._ext.renderer;
        const buf = this._back;
        const side = this._side, lw = this._lw, sc = this._scale;
        const R = this._R * renderer.zoom(T);
        const lc = new Cairo.Context(buf.lines);
        const gc = new Cairo.Context(buf.light);
        lc.scale(sc, sc);
        gc.scale(sc, sc);
        buf.T = T;
        buf.R = R;
        this._job = (function* () {
            try {
                yield* renderer.globeLinesSteps(lc, side, R, lw, T);
                yield* renderer.globeLightSteps(gc, side, R, lw, true, T);
            } finally {
                lc.$dispose();
                gc.$dispose();
            }
        })();
        this._jobStarted = GLib.get_monotonic_time();
        this._jobCpu = 0;
        if (schedule)
            this._ext.scheduleJob(this);
    }

    _cancelJob() {
        if (this._job) {
            this._job.return();
            this._job = null;
        }
    }

    // Run the job until done or `deadline` (monotonic µs). True when done.
    _runJob(deadline) {
        if (!this._job)
            return true;
        for (;;) {
            const t0 = GLib.get_monotonic_time();
            const {done} = this._job.next();
            const t1 = GLib.get_monotonic_time();
            this._jobCpu += t1 - t0;
            this._ext.stats?.slice(t1 - t0);
            if (done) {
                this._job = null;
                this._ext.stats?.job(this._jobCpu, t1 - this._jobStarted);
                this._present();
                return true;
            }
            if (t1 >= deadline)
                return false;
        }
    }

    // Swap the finished drawing in. Its time T is usually a little in the
    // future, so the glide starts from the matching (small) offset.
    _present() {
        // Double buffering: St.DrawingArea copies the front buffer when it
        // repaints, so the old front can be drawn into next.
        const old = this._front ?? this._spareBuf;
        this._front = this._back;
        this._back = old;
        this._shownT = this._front.T;
        this._globe.queue_repaint();
        this._light.queue_repaint();

        const renderer = this._ext.renderer;
        const now = Date.now() / 1000;
        this._globe.remove_all_transitions();
        const {ms, slide} = this._glideMode();
        if (slide) {
            const a = renderer.centerShift(this._R, this._shownT, now);
            this._globe.set_translation(a.x, a.y, 0);
            const b = renderer.centerShift(this._R, this._shownT, now + this._ext.interval);
            glideTo(this._globe, ms, {translation_x: b.x, translation_y: b.y});
        } else {
            this._globe.set_translation(0, 0, 0);
            this._placeMarker(this._shownT);
        }
        if (this._zooming) {
            if (ms)
                this._zoomTo(now, ms, now + this._ext.interval);
            else
                this._zoomTo(this._shownT, 0, this._shownT);
        }
    }

    // Zoom between redraws: scale the shown drawing (made at radius
    // front.R) and the disc to the radius at time t, gliding to glideT.
    _zoomTo(t, ms, glideT) {
        const r = this._ext.renderer;
        const drawnR = this._front?.R || this._R;
        const z0 = r.zoom(t), z1 = r.zoom(glideT);
        const set = (a, s0, s1) => {
            // Only our own (scale) glides: sway's slide may be running too.
            a.remove_transition('scale-x');
            a.remove_transition('scale-y');
            a.set_scale(s0, s0);
            if (ms)
                glideTo(a, ms, {scale_x: s1, scale_y: s1});
        };
        for (const a of [this._globe, this._light])
            set(a, this._R * z0 / drawnR, this._R * z1 / drawnR);
        set(this._disc, z0, z1);
    }

    _glideMode(t = Date.now() / 1000) {
        // Implicit transitions are skipped on unmapped actors (e.g. when the
        // layer is only visible through an overview clone) and when the user
        // turned animations off; then things simply step.
        const ms = this.is_mapped() && St.Settings.get().enable_animations
            ? Math.round(this._ext.interval * 1000) : 0;
        // Sliding the drawn lines is a good stand-in for a small rotation
        // (sway), not for the fast rotation of spin.
        return {ms, slide: ms > 0 && this._ext.renderer.styleAt(t).style === 'sway'};
    }

    _placeMarker(t, glideMs = 0, glideT = t) {
        const renderer = this._ext.renderer;
        const now = renderer.options.showMarker ? renderer.markerOffset(this._R, t) : null;
        this._markerOffset = now;
        this._marker.remove_all_transitions();
        if (!now) {
            this._marker.hide();
            return;
        }
        this._marker.show();
        this._core.opacity = Math.round(255 * now.fade);
        this._marker.set_translation(this._center[0] + now.x, this._center[1] + now.y, 0);
        const next = glideMs ? renderer.markerOffset(this._R, glideT) : null;
        if (next) {
            glideTo(this._marker, glideMs, {
                translation_x: this._center[0] + next.x,
                translation_y: this._center[1] + next.y,
            });
        }
    }

    // One clock tick: start the next off-screen drawing and (re)aim all GPU
    // glides at where things will be at the next tick, so motion is smooth
    // at the display's refresh rate.
    tick(t, drawGlobe, glide) {
        // Safety net: if a size change was ever missed, catch it here.
        this._queueRelayout();
        if (!this._center || !this._front)
            return;
        const renderer = this._ext.renderer;
        const {ms, slide} = glide ? this._glideMode(t) : {ms: 0, slide: false};

        // Target the drawing at the next tick, which is when it is needed.
        if (drawGlobe && !this._job && this._globeMoved(t + glide))
            this._startJob(t + glide);

        // After a pause (covered desktop, overview) the shown drawing is old;
        // don't glide it across the screen, wait for the fresh one.
        const stale = t - this._shownT > 2 * glide + 0.5;
        if (slide && !stale) {
            const b = renderer.centerShift(this._R, this._shownT, t + glide);
            glideTo(this._globe, ms, {translation_x: b.x, translation_y: b.y});
        }
        if (this._zooming && ms && !stale)
            this._zoomTo(t, ms, t + glide);

        for (const star of this._twinkles) {
            const s = star._star;
            const at = tt => Math.round(255 * s.a * (0.55 + 0.45 * Math.sin(tt * s.speed + s.phase)));
            star.remove_all_transitions();
            star.opacity = at(t);
            if (ms)
                glideTo(star, ms, {opacity: at(t + glide)});
        }

        // With sliding, the marker glides along its true path (the line layer
        // follows the same motion). Without it, it moves with each new drawing.
        if (slide && !stale)
            this._placeMarker(t, ms, t + glide);
        else if (this._markerOffset === undefined || !renderer.options.showMarker)
            this._placeMarker(this._shownT);

        const m = this._markerOffset;
        if (!m)
            return;

        this._rings.forEach((ring, j) => {
            const state = ph => {
                const scale = (RING_MIN + (RING_MAX - RING_MIN) * ph) / RING_MAX;
                return {
                    scale_x: scale,
                    scale_y: scale,
                    opacity: Math.round(255 * m.fade * 0.85 * (1 - ph) * (1 - ph)),
                };
            };
            const ph = (t / PULSE_SECONDS + j * 0.5) % 1;
            ring.remove_all_transitions();
            ring.set(state(ph));
            if (ms) {
                // Ease to the next tick's state, or to the end of this pulse
                // if it finishes first (the next tick starts a new one).
                const step = glide / PULSE_SECONDS;
                if (ph + step <= 1)
                    glideTo(ring, ms, state(ph + step));
                else
                    glideTo(ring, Math.round((1 - ph) * PULSE_SECONDS * 1000), state(1));
            }
        });
    }

    locationChanged() {
        this._lastView = null;
        this._markerOffset = undefined;
    }

    // Redraw the globe only once it has moved by a visible amount (or the
    // sun has had time to move).
    _globeMoved(t) {
        const vc = this._ext.renderer.viewCenter(t);
        const z = this._ext.renderer.zoom(t);
        const last = this._lastView;
        if (last) {
            const dLat = vc.lat - last.lat;
            const dLon = (vc.lon - last.lon) * Math.cos(vc.lat * Math.PI / 180);
            const px = Math.hypot(dLat, dLon) * Math.PI / 180 * this._R * z;
            const dz = Math.abs(z - last.z) * this._R;
            if (px < MIN_MOVE_PX && dz < MIN_MOVE_PX && t - last.t < SUN_REDRAW_SECONDS)
                return false;
        }
        this._lastView = {lat: vc.lat, lon: vc.lon, t, z};
        return true;
    }

    relayoutInfo() {
        const [w, h] = this._size;
        if (w < 2 || h < 2)
            return;
        const {cx, cy, R} = this._ext.renderer.layout(w, h);
        this._layoutInfo(w, h, cx, cy, R);
    }

    // Place and style the info widget. It sits in the space between the
    // globe's glow and the screen edge, hugging the globe.
    _layoutInfo(w, h, cx, cy, R) {
        const o = this._ext.renderer.options;
        if (o.infoPosition === 'off') {
            this._infoBin.hide();
            return;
        }
        this._infoBin.show();
        const gap = R * 0.16;
        if (o.infoPosition === 'above') {
            this._infoBin.set_position(0, 0);
            this._infoBin.set_size(w, Math.max(0, Math.round(cy - R - gap)));
            this._info.y_align = Clutter.ActorAlign.END;
        } else {
            const top = Math.round(cy + R + gap);
            this._infoBin.set_position(0, top);
            this._infoBin.set_size(w, Math.max(0, h - top));
            this._info.y_align = Clutter.ActorAlign.START;
        }

        const {line} = this._ext.renderer.colors();
        const rgb = line.map(c => Math.round(c * 255)).join(',');
        // Sized from the globe, times the user's scale.
        const k = this._ext.infoScale ?? 1;
        const big = Math.round(R * 0.11 * k), small = Math.max(10, Math.round(R * 0.032 * k));
        this._clock.style = `font-size: ${big}px; font-weight: 300; ` +
            `font-feature-settings: "tnum"; color: rgba(${rgb},0.92);`;
        const detail = `font-size: ${small}px; color: rgba(${rgb},0.7);`;
        for (const l of [this._weatherLabel, this._sunLabel])
            l.style = detail;
        this._separator.style = `${detail} margin: 0 ${Math.round(small * 0.8)}px;`;
        for (const i of [this._weatherIcon, this._sunIcon]) {
            i.icon_size = Math.round(small * 1.15);
            i.style = `color: rgba(${rgb},0.7); margin-right: ${Math.round(small * 0.4)}px;`;
        }
        this._place.style = `font-size: ${small}px; font-weight: 600; color: rgba(${rgb},0.8);`;
        this._details.style = `margin-top: ${Math.round(small * 0.3)}px;`;
        this.updateInfo(this._ext.infoState);
    }

    updateInfo(state) {
        if (!state || !this._infoBin.visible)
            return;
        this._clock.text = state.clock;
        this._place.text = state.place ?? '';
        this._place.visible = !!state.place;
        const {weather, sun} = state;
        this._weatherIcon.visible = this._weatherLabel.visible = !!weather;
        if (weather) {
            this._weatherIcon.icon_name = weather.icon;
            this._weatherLabel.text = weather.text;
        }
        this._sunIcon.visible = this._sunLabel.visible = !!sun;
        if (sun) {
            this._sunIcon.icon_name = sun.icon;
            this._sunLabel.text = sun.text;
        }
        this._separator.visible = !!weather && !!sun;
        this._details.visible = !!weather || !!sun;
    }

    _onDestroy() {
        this._cancelJob();
        if (this._laterId) {
            global.compositor.get_laters().remove(this._laterId);
            this._laterId = 0;
        }
        this._ext?.layers?.delete(this);
        this._ext = null;
    }
});

// The still sky (background colour and stars, no globe) for monitors that
// don't show the globe. Drawn once per size or settings change and never
// animated, so it costs nothing while the desktop runs.
const StarfieldLayer = GObject.registerClass(
class WorldInMotionStarfieldLayer extends Clutter.Actor {
    _init(ext, backgroundActor, monitorIndex) {
        super._init({reactive: false, content_gravity: Clutter.ContentGravity.RESIZE_FILL});
        this._ext = ext;
        this.monitorIndex = monitorIndex;
        this._size = [0, 0];
        this.add_constraint(new Clutter.BindConstraint({
            source: backgroundActor,
            coordinate: Clutter.BindCoordinate.SIZE,
        }));
        this.connect('notify::allocation', () => this._queueRedraw());
        this.connect('destroy', () => {
            if (this._laterId)
                global.compositor.get_laters().remove(this._laterId);
            this._laterId = 0;
            this._ext?.starfields?.delete(this);
            this._ext = null;
        });
    }

    _queueRedraw(force = false) {
        const box = this.get_allocation_box();
        const w = Math.round(box.get_width()), h = Math.round(box.get_height());
        if (w < 2 || h < 2 || this._laterId)
            return;
        if (!force && w === this._size[0] && h === this._size[1])
            return;
        this._laterId = global.compositor.get_laters().add(Meta.LaterType.BEFORE_REDRAW, () => {
            this._laterId = 0;
            this._redraw(w, h);
            return GLib.SOURCE_REMOVE;
        });
    }

    // Settings changed (colours, stars).
    relayout() {
        this._queueRedraw(true);
    }

    _redraw(w, h) {
        if (!this._ext)
            return;
        this._size = [w, h];
        let scale = 1;
        try {
            scale = Math.max(1, this.get_resource_scale());
        } catch {}
        const px = this._ext.renderer.backdropPixels(w, h, scale, false);
        const content = St.ImageContent.new_with_preferred_size(w, h);
        const cogl = global.stage.context.get_backend().get_cogl_context();
        content.set_bytes(cogl, new GLib.Bytes(px.data), Cogl.PixelFormat.RGBA_8888,
            px.width, px.height, px.stride);
        this.set_content(content);
    }
});

// A GPU copy of a monitor's desktop WorldLayer for the other backgrounds of
// that monitor (overview workspaces, workspace switching). Those can have a
// different shape than the monitor (e.g. the wide strip above the app grid);
// the copy is scaled uniformly to cover it, centred and clipped, so the globe
// stays round instead of being stretched.
const CloneView = GObject.registerClass(
class WorldInMotionCloneView extends Clutter.Actor {
    _init(backgroundActor, monitorIndex) {
        super._init({reactive: false});
        this._monitorIndex = monitorIndex;
        this._bgActor = backgroundActor;
        const mon = Main.layoutManager.monitors[monitorIndex];
        this._monW = mon?.width ?? 1;
        this._monH = mon?.height ?? 1;
        this._clone = new Clutter.Clone({width: this._monW, height: this._monH});
        this.add_child(this._clone);
        // Follow the wallpaper actor's allocation. Only transforms and the
        // clip change here, which never needs a relayout, so this is safe
        // to do while GNOME is allocating.
        backgroundActor.connectObject('notify::allocation', () => this._fit(), this);
    }

    // Take no part in layout. GNOME sizes the overview's workspace cards
    // from their preferred size, which counts the background's children:
    // a monitor-sized copy here made every app-grid card full width.
    vfunc_get_preferred_width(_forHeight) {
        return [0, 0];
    }

    vfunc_get_preferred_height(_forWidth) {
        return [0, 0];
    }

    set source(layer) {
        this._clone.source = layer;
        this._fit();
    }

    // Cover the wallpaper actor's area with the copy, uniformly scaled
    // (never stretched), and clip to it.
    _fit() {
        const box = this._bgActor.get_allocation_box();
        const x = 0, y = 0, w = box.get_width(), h = box.get_height();
        if (w < 1 || h < 1)
            return;
        const s = Math.max(w / this._monW, h / this._monH);
        this._clone.set_scale(s, s);
        this._clone.set_translation(x + (w - this._monW * s) / 2, y + (h - this._monH * s) / 2, 0);
        this.set_clip(x, y, w, h);
    }
});

// Ease an actor's properties linearly using Clutter's implicit transitions
// directly (the shell's ease() adds per-call bookkeeping we don't need).
function glideTo(actor, ms, props) {
    actor.save_easing_state();
    actor.set_easing_mode(Clutter.AnimationMode.LINEAR);
    actor.set_easing_duration(ms);
    actor.set(props);
    actor.restore_easing_state();
}

// A short description ("Light rain", "Overcast") of a GWeather.Info, using
// only values the library marks as valid: its text getters return words like
// "Unknown" or "-" otherwise. met.no often leaves the current sky empty.
function describeWeather(info) {
    if (!info)
        return null;
    try {
        if (info.get_value_conditions()[0]) {
            const c = info.get_conditions();
            if (c && c !== '-')
                return capitalize(c);
        }
        if (info.get_value_sky()[0]) {
            const s = info.get_sky();
            if (s && s !== '-')
                return capitalize(s);
        }
    } catch {}
    return null;
}

// The forecast entry closest to now (forecasts carry the sky when the
// current observation does not).
function nearestForecast(info) {
    try {
        const now = Date.now() / 1000;
        let best = null, bestDiff = Infinity;
        for (const fc of info.get_forecast_list() ?? []) {
            const [ok, ts] = fc.get_value_update();
            if (!ok)
                continue;
            const diff = Math.abs(ts - now);
            if (diff < bestDiff && diff < 3 * 3600) {
                best = fc;
                bestDiff = diff;
            }
        }
        return best;
    } catch {
        return null;
    }
}

// Last resort: the icon is always set, and its name says what it shows.
const ICON_WORDS = [
    ['storm', 'Thunderstorm'], ['snow', 'Snow'], ['showers-scattered', 'Showers'],
    ['showers', 'Rain'], ['freezing', 'Freezing rain'], ['fog', 'Fog'],
    ['windy', 'Windy'], ['overcast', 'Overcast'], ['few-clouds', 'Partly cloudy'],
    ['clear', 'Clear'],
];

function describeIcon(icon) {
    for (const [key, word] of ICON_WORDS) {
        if (icon?.includes(key))
            return word;
    }
    return null;
}

function capitalize(text) {
    return text.charAt(0).toUpperCase() + text.slice(1);
}

function isMaximized(win) {
    try {
        if (typeof win.is_maximized === 'function')
            return win.is_maximized();
        if (typeof win.get_maximized === 'function')
            return win.get_maximized() === Meta.MaximizeFlags.BOTH;
    } catch {}
    return false;
}

const SLICE_US = 2000;  // longest stretch of drawing between two frames

// Optional timing log (gsettings key "debug-stats"), every 10 s.
class Stats {
    constructor() {
        this._reset();
        this._lastPaint = 0;
        this._paintId = global.stage.connect('after-paint', () => {
            const now = GLib.get_monotonic_time();
            if (this._lastPaint && now - this._lastPaint < 250000)
                this._frames.push(now - this._lastPaint);
            this._lastPaint = now;
        });
        this._timerId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 10, () => {
            this._report();
            return GLib.SOURCE_CONTINUE;
        });
    }

    _reset() {
        this._jobs = [];
        this._maxSlice = 0;
        this._frames = [];
    }

    slice(us) {
        this._maxSlice = Math.max(this._maxSlice, us);
    }

    job(cpuUs, wallUs) {
        this._jobs.push([cpuUs, wallUs]);
    }

    _report() {
        const avg = (a, f) => a.length ? a.reduce((x, y) => x + f(y), 0) / a.length : 0;
        const f = [...this._frames].sort((a, b) => a - b);
        const median = f.length ? f[f.length >> 1] : 0;
        const late = f.filter(x => x > median * 1.5).length;
        console.log('World in Motion stats (10 s): ' +
            `${this._jobs.length} redraws, cpu ${(avg(this._jobs, j => j[0]) / 1000).toFixed(1)} ms, ` +
            `wall ${(avg(this._jobs, j => j[1]) / 1000).toFixed(1)} ms, ` +
            `longest slice ${(this._maxSlice / 1000).toFixed(1)} ms; ` +
            `${f.length} frames, median ${(median / 1000).toFixed(1)} ms, ` +
            `late ${late}, worst ${((f[f.length - 1] ?? 0) / 1000).toFixed(1)} ms`);
        this._reset();
    }

    destroy() {
        global.stage.disconnect(this._paintId);
        GLib.source_remove(this._timerId);
    }
}

export default class WorldInMotionExtension extends Extension {
    get interval() {
        return this._interval ?? 1 / 12;
    }

    // Run queued off-screen drawings in slices of at most ~SLICE_US, at idle
    // priority, so they never hold up a compositor frame.
    scheduleJob(layer) {
        this._jobQueue.add(layer);
        if (this._idleId)
            return;
        this._idleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            const deadline = GLib.get_monotonic_time() + SLICE_US;
            for (const l of this._jobQueue) {
                if (l._runJob(deadline))
                    this._jobQueue.delete(l);
                if (GLib.get_monotonic_time() >= deadline)
                    break;
            }
            if (this._jobQueue.size)
                return GLib.SOURCE_CONTINUE;
            this._idleId = 0;
            return GLib.SOURCE_REMOVE;
        });
    }

    _updateStats() {
        const on = this._settings.get_boolean('debug-stats');
        if (on && !this.stats) {
            try {
                this.stats = new Stats();
            } catch (e) {
                console.error(`World in Motion: stats unavailable: ${e}`);
            }
        }
        else if (!on && this.stats) {
            this.stats.destroy();
            this.stats = null;
        }
    }

    enable() {
        this._jobQueue = new Set();
        this._settings = this.getSettings();
        this.layers = new Set();
        this._desktopLayers = new Map();
        this._clones = new Set();
        this.starfields = new Set();
        this._monitorsMode = this._settings.get_string('monitors');
        this.renderer = new WorldRenderer(this._loadLand());
        this._watchWeather();
        this._watchClockFormat();
        this._applySettings();
        this._weatherKey = this._weatherConfigKey();
        this._setupWeather();
        this._updateStats();
        this._settingsId = this._settings.connect('changed', (_s, changedKey) => {
            this._updateStats();
            this._applySettings();
            // The widget's size is cheap to change; don't redraw the globe
            // for every step of the slider.
            if (changedKey === 'info-scale') {
                for (const layer of this.layers)
                    layer.relayoutInfo();
                return;
            }
            // (Re)start the weather only when its own settings change.
            const key = this._weatherConfigKey();
            if (key !== this._weatherKey) {
                this._weatherKey = key;
                this._setupWeather();
            }
            this._restartClock();
            // Switching between "primary" and "all" swaps layer types:
            // rebuild the backgrounds.
            const mode = this._settings.get_string('monitors');
            if (mode !== this._monitorsMode) {
                this._monitorsMode = mode;
                this._refreshBackgrounds();
                return;
            }
            for (const layer of [...this.layers, ...this.starfields])
                layer.relayout();
        });

        // At login GNOME builds its backgrounds while the startup animation
        // (straight into the overview) runs; attaching then leaves actors in a
        // half-initialised state. Wait until startup is complete.
        if (Main.layoutManager._startingUp) {
            this._startupId = Main.layoutManager.connect('startup-complete', () => {
                Main.layoutManager.disconnect(this._startupId);
                this._startupId = 0;
                this._install();
            });
        } else {
            this._install();
        }
    }

    _install() {
        this._injections = new InjectionManager();
        const ext = this;
        this._injections.overrideMethod(Background.BackgroundManager.prototype,
            '_createBackgroundActor', original => function (...args) {
                const actor = original.call(this, ...args);
                try {
                    ext._attach(this, actor);
                } catch (e) {
                    console.error(`World in Motion: could not attach: ${e}`);
                }
                return actor;
            });

        this._refreshBackgrounds();
        this._restartClock();
    }

    disable() {
        if (this._idleId)
            GLib.source_remove(this._idleId);
        this._idleId = 0;
        this._jobQueue?.clear();
        this.stats?.destroy();
        this.stats = null;
        if (this._startupId) {
            Main.layoutManager.disconnect(this._startupId);
            this._startupId = 0;
        }
        this._stopClock();
        this._injections?.clear();
        this._injections = null;
        for (const clone of [...this._clones])
            clone.destroy();
        this._clones.clear();
        for (const layer of [...this.layers, ...this.starfields])
            layer.destroy();
        this.layers.clear();
        this.starfields.clear();
        this._desktopLayers.clear();
        this._unwatchWeather();
        this._unwatchClockFormat();
        this._teardownWeather();
        this.infoState = null;
        if (this._settingsId)
            this._settings.disconnect(this._settingsId);
        this._settingsId = 0;
        this._settings = null;
        this.renderer = null;
    }

    _loadLand() {
        const file = this.dir.get_child('land.json');
        const [, bytes] = file.load_contents(null);
        return JSON.parse(new TextDecoder().decode(bytes)).rings;
    }

    _applySettings() {
        const s = this._settings;
        this.infoScale = s.get_double('info-scale');
        this.renderer.setOptions({
            backgroundColor: s.get_string('background-color'),
            lineColor: s.get_string('line-color'),
            accentColor: s.get_string('accent-color'),
            globeScale: s.get_double('globe-scale'),
            lineSpacing: s.get_double('line-spacing'),
            shadowStrength: s.get_double('shadow-strength'),
            showGraticule: s.get_boolean('show-graticule'),
            showLandLines: s.get_boolean('show-land-lines'),
            infoPosition: s.get_string('info-position'),
            showStars: s.get_boolean('show-stars'),
            showMarker: s.get_boolean('show-marker'),
            motionStyle: s.get_string('motion-style'),
            cycleSeconds: s.get_int('cycle-seconds'),
            swayDegrees: s.get_double('sway-degrees'),
        });
        this._updateLocation();
        this._updateInfo();
    }

    // --- clock / weather / sun ---------------------------------------------

    // Current weather, read the same way GNOME Weather does: the first city
    // saved in the Weather app (with its weather station) and the same data
    // providers, so the widget shows what the app shows. Only runs when the
    // weather line is enabled and GNOME Weather is installed.
    _setupWeather() {
        this._teardownWeather();
        const s = this._settings;
        if (s.get_string('info-position') === 'off' || !s.get_boolean('info-show-weather'))
            return;
        if (!Shell.AppSystem.get_default().lookup_app('org.gnome.Weather.desktop'))
            return;
        const location = this._savedWeatherLocation();
        if (!location)
            return;
        this._gwInfo = new GWeather.Info({
            application_id: 'org.gnome.shell.extensions.worldinmotion',
            contact_info: 'World in Motion (GNOME Shell extension)',
            location,
            enabled_providers: GWeather.Provider.METAR | GWeather.Provider.MET_NO |
                GWeather.Provider.OWM,
        });
        this._gwUpdatedId = this._gwInfo.connect_after('updated', () => this._updateInfo());
        this._gwInfo.update();
        this._gwTimerId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 10 * 60, () => {
            this._gwInfo.update();
            return GLib.SOURCE_CONTINUE;
        });
    }

    _weatherConfigKey() {
        const s = this._settings;
        return `${s.get_string('info-position') !== 'off'}/${s.get_boolean('info-show-weather')}`;
    }

    _teardownWeather() {
        if (this._gwTimerId)
            GLib.source_remove(this._gwTimerId);
        this._gwTimerId = 0;
        if (this._gwUpdatedId)
            this._gwInfo.disconnect(this._gwUpdatedId);
        this._gwUpdatedId = 0;
        this._gwInfo = null;
    }

    // The Weather app's own list first, then the shell's copy of it.
    _savedWeatherLocation() {
        const world = GWeather.Location.get_world();
        const lists = [...(this._weather ?? [])].sort((a, b) =>
            (b.schema_id === 'org.gnome.Weather') - (a.schema_id === 'org.gnome.Weather'));
        for (const ws of lists) {
            try {
                const first = ws.get_value('locations').deepUnpack()[0];
                const loc = first ? world.deserialize(first) : null;
                if (loc)
                    return loc;
            } catch (e) {
                console.warn(`World in Motion: weather location: ${e}`);
            }
        }
        return null;
    }

    _watchClockFormat() {
        this._clockSettings = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
        this._clockSettingsId = this._clockSettings.connect('changed::clock-format',
            () => this._updateInfo());
    }

    _unwatchClockFormat() {
        if (this._clockSettingsId)
            this._clockSettings.disconnect(this._clockSettingsId);
        this._clockSettings = null;
        this._clockSettingsId = 0;
    }

    _weatherSummary() {
        const info = this._gwInfo;
        if (!info?.is_valid())
            return null;
        const [ok, temp] = info.get_value_temp(GWeather.TemperatureUnit.DEFAULT);
        // Icon and words from the same reading: the current observation if
        // it has conditions, else the forecast hour closest to now.
        let text = describeWeather(info), icon = info.get_symbolic_icon_name();
        if (!text) {
            const fc = nearestForecast(info);
            text = describeWeather(fc);
            if (text)
                icon = fc.get_symbolic_icon_name();
            else
                text = describeIcon(icon);
        }
        const parts = [];
        if (ok)
            parts.push(`${Math.round(temp)}°`);
        if (text)
            parts.push(text);
        if (!parts.length)
            return null;
        return {icon, text: parts.join('  ')};
    }

    // The marker's place: GNOME Weather's city (localized, e.g. "Växjö")
    // in automatic mode, else the city of the time zone ("Europe/Stockholm"
    // → "Stockholm").
    _placeName() {
        if (this._settings.get_string('location-mode') !== 'manual') {
            const loc = this._savedWeatherLocation();
            const name = loc?.get_city_name() ?? loc?.get_name();
            if (name)
                return name;
        }
        const tz = currentTimezoneId();
        const city = tz?.split('/').pop()?.replace(/_/g, ' ');
        return city && city !== 'UTC' && city !== 'Etc' ? city : null;
    }

    _sunSummary() {
        const {lat, lon} = this.renderer.location;
        const e = nextSunEvent(lat, lon, new Date());
        switch (e.type) {
        case 'sunrise':
            return {icon: 'daytime-sunrise-symbolic', text: `Sunrise ${formatTime(e.time, {timeOnly: true})}`};
        case 'sunset':
            return {icon: 'daytime-sunset-symbolic', text: `Sunset ${formatTime(e.time, {timeOnly: true})}`};
        case 'polar-day':
            return {icon: 'weather-clear-symbolic', text: 'Sun up all day'};
        default:
            return {icon: 'weather-clear-night-symbolic', text: 'Sun below the horizon all day'};
        }
    }

    _updateInfo() {
        if (!this._settings || this._settings.get_string('info-position') === 'off')
            return;
        this.infoState = {
            clock: formatTime(new Date(), {timeOnly: true}),
            place: this._settings.get_boolean('info-show-place') ? this._placeName() : null,
            weather: this._settings.get_boolean('info-show-weather') ? this._weatherSummary() : null,
            sun: this._settings.get_boolean('info-show-sun') ? this._sunSummary() : null,
        };
        for (const layer of this.layers ?? [])
            layer.updateInfo(this.infoState);
    }

    _updateLocation() {
        const s = this._settings;
        let lat, lon;
        if (s.get_string('location-mode') === 'manual') {
            [lat, lon] = [s.get_double('latitude'), s.get_double('longitude')];
        } else {
            ({lat, lon} = automaticLocation(this._weather));
        }
        const old = this.renderer.location;
        if (old.lat === lat && old.lon === lon)
            return;
        this.renderer.setLocation(lat, lon);
        this._updateInfo();
        // Redraw now, not just when the globe next moves (matters for "still").
        for (const layer of this.layers ?? [])
            layer.locationChanged();
    }

    // Follow the city chosen in GNOME Weather as it changes.
    _watchWeather() {
        this._weather = weatherSettings();
        this._weatherIds = this._weather.map(ws =>
            ws.connect('changed::locations', () => {
                this._updateLocation();
                this._setupWeather();
            }));
    }

    _unwatchWeather() {
        this._weather?.forEach((ws, i) => ws.disconnect(this._weatherIds[i]));
        this._weather = null;
        this._weatherIds = null;
    }

    // Only desktop backgrounds get a real (drawing) WorldLayer. Every other
    // background of the same monitor — overview workspaces, the workspace
    // switch animation — shows a Clutter.Clone of it: a GPU copy that scales
    // for free and never runs any drawing code of its own.
    _attach(manager, backgroundActor) {
        const monitorIndex = manager._monitorIndex ?? 0;
        if (manager._container === Main.layoutManager._backgroundGroup) {
            let layer;
            if (this._showsGlobe(monitorIndex)) {
                layer = new WorldLayer(this, backgroundActor, monitorIndex, true);
                this.layers.add(layer);
            } else {
                layer = new StarfieldLayer(this, backgroundActor, monitorIndex);
                this.starfields.add(layer);
            }
            backgroundActor.add_child(layer);
            this._desktopLayers.set(monitorIndex, layer);
            layer.connect('destroy', () => {
                if (this._desktopLayers?.get(monitorIndex) === layer)
                    this._desktopLayers.delete(monitorIndex);
            });
            for (const clone of this._clones) {
                if (clone._monitorIndex === monitorIndex)
                    clone.source = layer;
            }
            return;
        }

        const clone = new CloneView(backgroundActor, monitorIndex);
        clone.source = this._desktopLayers.get(monitorIndex) ?? null;
        backgroundActor.add_child(clone);
        this._clones.add(clone);
        clone.connect('destroy', () => this._clones?.delete(clone));
    }

    // By default only the primary monitor animates the globe; drawing it on
    // every monitor multiplies the work for little gain.
    _showsGlobe(monitorIndex) {
        return this._settings.get_string('monitors') === 'all' ||
            monitorIndex === Main.layoutManager.primaryIndex;
    }

    _cloneShowing(monitorIndex) {
        for (const clone of this._clones) {
            if (clone._monitorIndex === monitorIndex && clone.is_mapped())
                return true;
        }
        return false;
    }

    // Make every existing BackgroundManager rebuild its actor (which now goes
    // through our hook) the same way a wallpaper change would.
    _refreshBackgrounds() {
        const sources = new Set();
        for (const m of Main.layoutManager._bgManagers ?? []) {
            if (m._backgroundSource)
                sources.add(m._backgroundSource);
        }
        // At login there may be none yet; the hook catches them as they come.
        for (const source of sources) {
            for (const bg of Object.values(source._backgrounds ?? {}))
                bg.emit('bg-changed');
        }
    }

    _restartClock() {
        this._stopClock();
        const fps = Math.max(1, Math.min(60, this._settings.get_int('frame-rate')));
        this._frame = 0;
        this._interval = 1 / fps;
        this._clockId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, Math.round(1000 / fps), () => {
            this._tick();
            return GLib.SOURCE_CONTINUE;
        });
        GLib.Source.set_name_by_id(this._clockId, '[world-in-motion] clock');
    }

    _stopClock() {
        if (this._clockId)
            GLib.source_remove(this._clockId);
        this._clockId = 0;
    }

    _monitorsAsleep() {
        try {
            const mode = global.backend.get_monitor_manager().power_save_mode;
            return mode !== undefined && mode !== 0;
        } catch {
            return false;
        }
    }

    // Monitors whose desktop is hidden behind a fullscreen or maximized window.
    _coveredMonitors() {
        const covered = new Set();
        if (!this._settings.get_boolean('pause-when-covered'))
            return covered;
        Main.layoutManager.monitors.forEach((mon, i) => {
            if (mon.inFullscreen)
                covered.add(i);
        });
        const ws = global.workspace_manager.get_active_workspace();
        for (const win of ws.list_windows()) {
            if (win.minimized || win.get_window_type() !== Meta.WindowType.NORMAL)
                continue;
            if (isMaximized(win) || win.is_fullscreen())
                covered.add(win.get_monitor());
        }
        return covered;
    }

    _tick() {
        if (this.layers.size === 0 || this._monitorsAsleep())
            return;
        const now = new Date();
        const t = now.getTime() / 1000;
        this.renderer.setTime(t, now);

        // Clock and sun times change once a minute.
        const minute = Math.floor(now.getTime() / 60000);
        if (minute !== this._lastMinute) {
            this._lastMinute = minute;
            this._updateInfo();
        }

        // Location only changes with the time zone; re-check every few minutes.
        if (++this._frame % 3000 === 0)
            this._updateLocation();

        const inOverview = Main.overview.visible;
        // Windows don't cover anything while the lock screen is up (the
        // globe shows there, blurred, through the lock screen's own copy).
        const covered = inOverview || Main.sessionMode.isLocked
            ? new Set() : this._coveredMonitors();
        // Never redraw the globe while the overview zooms in or out: that
        // animation must get every frame. In the overview itself, redraw
        // at a reduced rate.
        const drawGlobe = !inOverview ||
            (!Main.overview.animationInProgress && this._frame % 3 === 0);

        for (const layer of this.layers) {
            if (!layer.is_mapped() && !this._cloneShowing(layer.monitorIndex))
                continue;
            if (layer.isDesktop && covered.has(layer.monitorIndex))
                continue;
            layer.tick(t, drawGlobe, this._interval);
        }
    }
}
