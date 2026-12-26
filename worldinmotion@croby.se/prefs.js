import Adw from 'gi://Adw';
import Gdk from 'gi://Gdk';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';
import Cairo from 'cairo';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {WorldRenderer} from './globe.js';
import {automaticLocation} from './location.js';

const WEBSITE = 'https://github.com/tobcro/worldinmotion';
const ISSUES = `${WEBSITE}/issues`;
const LICENSE_URL = 'https://www.gnu.org/licenses/old-licenses/gpl-2.0.html';
const NATURAL_EARTH = 'https://www.naturalearthdata.com/';

const MOVEMENTS = [
    ['zoom', 'Zoom in on my location'],
    ['sway', 'Sway around my location'],
    ['spin', 'Spin the whole Earth'],
    ['all', 'All of the above'],
    ['still', 'Still'],
];

function toHex(rgba) {
    const c = v => Math.round(v * 255).toString(16).padStart(2, '0');
    return `#${c(rgba.red)}${c(rgba.green)}${c(rgba.blue)}`;
}

export default class WorldInMotionPrefs extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        this._settings = settings;
        this._window = window;
        window.set_default_size(780, 820);
        window.search_enabled = true;

        // Disconnect everything we connect to the settings when the window
        // closes (the settings object outlives it).
        this._handlers = [];
        window.connect('close-request', () => {
            for (const id of this._handlers)
                settings.disconnect(id);
            this._handlers = [];
            for (const id of this._timers ?? [])
                GLib.source_remove(id);
            this._timers = [];
            return false;
        });

        window.add(this._appearancePage());
        window.add(this._motionPage());
        window.add(this._clockPage());
        window.add(this._locationPage());
        window.add(this._aboutPage());
    }

    _watch(signal, callback) {
        this._handlers.push(this._settings.connect(signal, callback));
    }

    // --- pages -------------------------------------------------------------

    _appearancePage() {
        const s = this._settings;
        const page = new Adw.PreferencesPage({
            title: 'Appearance',
            icon_name: 'preferences-desktop-appearance-symbolic',
        });
        page.add(this._previewGroup());

        const colours = new Adw.PreferencesGroup({title: 'Colours'});
        colours.add(this._colorRow('background-color', 'Background', 'The sky behind the globe'));
        colours.add(this._colorRow('line-color', 'Lines', 'Coastlines, grid, glow and the clock'));
        colours.add(this._colorRow('accent-color', 'Location marker'));
        const reset = new Gtk.Button({
            label: 'Reset',
            tooltip_text: 'Back to the default colours',
            valign: Gtk.Align.CENTER,
            css_classes: ['flat'],
        });
        reset.connect('clicked', () => {
            for (const key of ['background-color', 'line-color', 'accent-color'])
                s.reset(key);
        });
        colours.set_header_suffix(reset);
        page.add(colours);

        const globe = new Adw.PreferencesGroup({title: 'Globe'});
        globe.add(this._spinRow('globe-scale', 'Size', 'Share of the screen height', 0.2, 0.98, 0.02, 2));
        globe.add(this._spinRow('shadow-strength', 'Night shadow',
            'How dark the side facing away from the sun gets', 0, 0.95, 0.05, 2));
        globe.add(this._switchRow('show-graticule', 'Latitude and longitude grid'));
        globe.add(this._switchRow('show-land-lines', 'Land lines',
            'Fill the continents with lines; off shows coastlines only'));
        const spacing = this._spinRow('line-spacing', 'Line spacing',
            'Degrees between the lines that fill the land', 0.5, 10, 0.25, 2);
        s.bind('show-land-lines', spacing, 'sensitive', Gio.SettingsBindFlags.GET);
        globe.add(spacing);
        globe.add(this._switchRow('show-stars', 'Stars'));
        globe.add(this._switchRow('show-marker', 'Pulsing location marker'));
        page.add(globe);
        return page;
    }

    _motionPage() {
        const s = this._settings;
        const page = new Adw.PreferencesPage({
            title: 'Motion',
            icon_name: 'object-rotate-right-symbolic',
        });
        page.add(this._previewGroup());

        const movement = new Adw.PreferencesGroup({title: 'Movement'});
        movement.add(this._comboRow('motion-style', 'Movement', MOVEMENTS));
        const cycle = this._spinRow('cycle-seconds', 'Cycle length', '', 5, 3600, 5, 0);
        const distance = this._spinRow('sway-degrees', 'Distance', '', 0, 45, 0.5, 1);
        movement.add(cycle);
        movement.add(distance);
        page.add(movement);

        // Explain the two numbers in terms of the chosen movement.
        const syncMovement = () => {
            const style = s.get_string('motion-style');
            const zoomX = (1 + Math.min(45, s.get_double('sway-degrees')) / 15).toFixed(2);
            cycle.subtitle = {
                zoom: 'Seconds to zoom in and back out',
                sway: 'Seconds per sway',
                spin: 'Seconds per turn of the Earth',
                all: 'Seconds for each movement in turn',
                still: 'Not used when the globe is still',
            }[style] ?? '';
            distance.subtitle = {
                zoom: `How far to zoom in, in degrees (now ${zoomX}×)`,
                sway: 'How far to sway, in degrees',
                all: `How far to sway, and to zoom in (${zoomX}×)`,
            }[style] ?? 'Not used by this movement';
            cycle.sensitive = style !== 'still';
            distance.sensitive = ['zoom', 'sway', 'all'].includes(style);
        };
        this._watch('changed::motion-style', syncMovement);
        this._watch('changed::sway-degrees', syncMovement);
        syncMovement();

        const perf = new Adw.PreferencesGroup({
            title: 'Performance',
            description: 'Motion between redraws is smoothed by the graphics card.',
        });
        perf.add(this._spinRow('frame-rate', 'Redraws per second',
            'Higher is smoother but uses more CPU', 1, 60, 1, 0));
        perf.add(this._switchRow('pause-when-covered', 'Pause behind maximized windows',
            'Saves power while the wallpaper is hidden'));
        perf.add(this._comboRow('monitors', 'Show the globe on', [
            ['primary', 'Primary monitor only'],
            ['all', 'All monitors'],
        ], 'Other monitors get a still starfield'));
        page.add(perf);
        return page;
    }

    _clockPage() {
        const s = this._settings;
        const page = new Adw.PreferencesPage({
            title: 'Clock',
            icon_name: 'preferences-system-time-symbolic',
        });

        const placement = new Adw.PreferencesGroup({
            title: 'Clock and info',
            description: 'A clock in the interface font, with the place, the weather and the next sunrise or sunset.',
        });
        placement.add(this._comboRow('info-position', 'Position', [
            ['below', 'Below the globe'],
            ['above', 'Above the globe'],
            ['off', 'Hidden'],
        ]));
        const size = this._spinRow('info-scale', 'Size',
            'Follows the globe size; 1.00 is automatic', 0.5, 2.0, 0.01, 2);
        placement.add(size);
        page.add(placement);

        const show = new Adw.PreferencesGroup({title: 'Show'});
        const place = this._switchRow('info-show-place', 'Location name',
            'The city from GNOME Weather, or your time zone’s city');
        const weather = this._switchRow('info-show-weather', 'Weather',
            'Temperature and conditions, when GNOME Weather is installed and has a location');
        const sun = this._switchRow('info-show-sun', 'Sunrise and sunset', 'Whichever comes next');
        for (const row of [place, weather, sun])
            show.add(row);
        page.add(show);

        const sync = () => {
            const on = s.get_string('info-position') !== 'off';
            size.sensitive = on;
            show.sensitive = on;
        };
        this._watch('changed::info-position', sync);
        sync();
        return page;
    }

    _locationPage() {
        const s = this._settings;
        const page = new Adw.PreferencesPage({
            title: 'Location',
            icon_name: 'mark-location-symbolic',
        });
        const detected = automaticLocation();
        const fmt = (v, pos, neg) => `${Math.abs(v).toFixed(2)}° ${v >= 0 ? pos : neg}`;

        const group = new Adw.PreferencesGroup({
            title: 'Location',
            description: 'The globe turns to face this place, and the marker sits on it.',
        });
        const where = detected.source === 'weather'
            ? `${detected.name}, from GNOME Weather`
            : `${detected.timezone}, from the time zone`;
        const auto = new Adw.SwitchRow({
            title: 'Automatic',
            subtitle: `${where} (${fmt(detected.lat, 'N', 'S')}, ${fmt(detected.lon, 'E', 'W')})`,
        });
        auto.active = s.get_string('location-mode') === 'auto';
        auto.connect('notify::active', () => {
            s.set_string('location-mode', auto.active ? 'auto' : 'manual');
        });
        group.add(auto);
        page.add(group);

        const manual = new Adw.PreferencesGroup({title: 'Manual location'});
        manual.add(this._spinRow('latitude', 'Latitude', 'Degrees north; negative for south', -90, 90, 0.1, 2));
        manual.add(this._spinRow('longitude', 'Longitude', 'Degrees east; negative for west', -180, 180, 0.1, 2));
        page.add(manual);

        const sync = () => {
            const isManual = s.get_string('location-mode') === 'manual';
            manual.sensitive = isManual;
            auto.active = !isManual;
        };
        this._watch('changed::location-mode', sync);
        sync();

        // Seed the manual coordinates with the detected ones the first time.
        if (s.get_double('latitude') === 0 && s.get_double('longitude') === 0) {
            s.set_double('latitude', Math.round(detected.lat * 100) / 100);
            s.set_double('longitude', Math.round(detected.lon * 100) / 100);
        }
        return page;
    }

    _aboutPage() {
        const page = new Adw.PreferencesPage({
            title: 'About',
            icon_name: 'help-about-symbolic',
        });
        const meta = this.metadata;
        const version = meta['version-name'] ?? String(meta.version ?? '');

        const header = new Adw.PreferencesGroup();
        const box = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL,
            spacing: 6,
            halign: Gtk.Align.CENTER,
            margin_top: 12,
            margin_bottom: 6,
        });
        box.append(new Gtk.Image({
            file: this.dir.get_child('icons').get_child('worldinmotion.svg').get_path(),
            pixel_size: 128,
            margin_bottom: 12,
            css_classes: ['icon-dropshadow'],
        }));
        box.append(new Gtk.Label({label: meta.name ?? 'World in Motion', css_classes: ['title-1']}));
        if (version) {
            const pill = new Gtk.Label({label: `Version ${version}`, css_classes: ['dim-label'], margin_bottom: 6});
            box.append(pill);
        }
        box.append(new Gtk.Label({
            label: meta.description ?? '',
            wrap: true,
            justify: Gtk.Justification.CENTER,
            max_width_chars: 46,
            margin_bottom: 12,
        }));
        const buttons = new Gtk.Box({spacing: 12, halign: Gtk.Align.CENTER});
        buttons.append(this._linkButton('Website', WEBSITE, ['pill', 'suggested-action']));
        buttons.append(this._linkButton('Report an Issue', ISSUES, ['pill']));
        box.append(buttons);
        header.add(box);
        page.add(header);

        const credits = new Adw.PreferencesGroup({title: 'Credits'});
        credits.add(this._linkRow('Made by', 'Tobias (tobcro)', WEBSITE));
        credits.add(this._linkRow('Coastlines', 'Natural Earth, public domain', NATURAL_EARTH));
        credits.add(new Adw.ActionRow({
            title: 'Weather',
            subtitle: 'GNOME Weather and its data providers, through libgweather',
        }));
        page.add(credits);

        const legal = new Adw.PreferencesGroup({title: 'Legal'});
        legal.add(this._linkRow('License', 'GNU General Public License, version 2 or later', LICENSE_URL));
        legal.add(new Adw.ActionRow({
            title: 'Supported GNOME Shell versions',
            subtitle: (meta['shell-version'] ?? []).join(', '),
        }));
        page.add(legal);
        return page;
    }

    // --- live preview ------------------------------------------------------

    // One renderer feeds every preview (the map data is parsed once).
    _previewRenderer() {
        if (this._renderer)
            return this._renderer;
        const s = this._settings;
        const [, bytes] = this.dir.get_child('land.json').load_contents(null);
        const renderer = new WorldRenderer(JSON.parse(new TextDecoder().decode(bytes)).rings);
        const sync = () => {
            renderer.setOptions({
                backgroundColor: s.get_string('background-color'),
                lineColor: s.get_string('line-color'),
                accentColor: s.get_string('accent-color'),
                globeScale: s.get_double('globe-scale'),
                lineSpacing: s.get_double('line-spacing'),
                shadowStrength: s.get_double('shadow-strength'),
                showGraticule: s.get_boolean('show-graticule'),
                showLandLines: s.get_boolean('show-land-lines'),
                showStars: s.get_boolean('show-stars'),
                showMarker: s.get_boolean('show-marker'),
                motionStyle: s.get_string('motion-style'),
                cycleSeconds: s.get_int('cycle-seconds'),
                swayDegrees: s.get_double('sway-degrees'),
            });
            if (s.get_string('location-mode') === 'manual') {
                renderer.setLocation(s.get_double('latitude'), s.get_double('longitude'));
            } else {
                const loc = automaticLocation();
                renderer.setLocation(loc.lat, loc.lon);
            }
        };
        sync();
        this._watch('changed', sync);
        this._renderer = renderer;
        return renderer;
    }

    _previewGroup() {
        const renderer = this._previewRenderer();
        const group = new Adw.PreferencesGroup();
        const area = new Gtk.DrawingArea({content_height: 280, hexpand: true});
        area.add_css_class('card');
        area.set_overflow(Gtk.Overflow.HIDDEN);
        area.set_draw_func((_a, cr, w, h) => this._drawPreview(renderer, cr, w, h));

        this._watch('changed', () => area.queue_draw());
        // Animate only while visible (GTK skips drawing hidden pages).
        this._timers ??= [];
        this._timers.push(GLib.timeout_add(GLib.PRIORITY_DEFAULT, 100, () => {
            if (area.get_mapped())
                area.queue_draw();
            return GLib.SOURCE_CONTINUE;
        }));
        group.add(area);
        return group;
    }

    _drawPreview(renderer, cr, w, h) {
        const now = new Date();
        const t = now.getTime() / 1000;
        renderer.setTime(t, now);
        renderer.drawBackdrop(cr, w, h);
        const {cx, cy, R, lw} = renderer.layout(w, h);
        const z = renderer.zoom(t);
        const Rz = R * z;
        if (z > 1) {
            // The backdrop's disc is the unzoomed one: cover it with the
            // zoomed disc.
            const {bg, line} = renderer.colors();
            cr.setSourceRGB(...bg.map((c, i) => c + (line[i] - c) * 0.05));
            cr.arc(cx, cy, Rz, 0, 2 * Math.PI);
            cr.fill();
        }
        const surf = new Cairo.ImageSurface(Cairo.Format.ARGB32, w, h);
        const gc = new Cairo.Context(surf);
        gc.translate(cx - w / 2, cy - h / 2);
        renderer.drawGlobe(gc, [w, h], Rz, lw);
        gc.$dispose();
        cr.setSourceSurface(surf, 0, 0);
        cr.paint();
        const m = renderer.options.showMarker ? renderer.markerOffset(Rz) : null;
        if (m) {
            const ms = Math.ceil(lw * 26);
            const ms2 = new Cairo.ImageSurface(Cairo.Format.ARGB32, ms, ms);
            const mc = new Cairo.Context(ms2);
            renderer.drawMarker(mc, ms, lw, 'core');
            mc.$dispose();
            cr.setSourceSurface(ms2, cx + m.x - ms / 2, cy + m.y - ms / 2);
            cr.paint();
        }
    }

    // --- rows --------------------------------------------------------------

    _switchRow(key, title, subtitle = null) {
        const row = new Adw.SwitchRow({title});
        if (subtitle)
            row.subtitle = subtitle;
        this._settings.bind(key, row, 'active', Gio.SettingsBindFlags.DEFAULT);
        return row;
    }

    _spinRow(key, title, subtitle, min, max, step, digits) {
        const row = Adw.SpinRow.new_with_range(min, max, step);
        row.set({title, subtitle, digits});
        this._settings.bind(key, row, 'value', Gio.SettingsBindFlags.DEFAULT);
        return row;
    }

    _comboRow(key, title, choices, subtitle = null) {
        const s = this._settings;
        const row = new Adw.ComboRow({
            title,
            model: Gtk.StringList.new(choices.map(c => c[1])),
        });
        if (subtitle)
            row.subtitle = subtitle;
        const sync = () => {
            const i = Math.max(0, choices.findIndex(c => c[0] === s.get_string(key)));
            if (row.selected !== i)
                row.selected = i;
        };
        sync();
        row.connect('notify::selected', () => {
            const value = choices[row.selected]?.[0];
            if (value && value !== s.get_string(key))
                s.set_string(key, value);
        });
        this._watch(`changed::${key}`, sync);
        return row;
    }

    _colorRow(key, title, subtitle = null) {
        const s = this._settings;
        const row = new Adw.ActionRow({title});
        if (subtitle)
            row.subtitle = subtitle;
        const button = new Gtk.ColorDialogButton({
            dialog: new Gtk.ColorDialog({with_alpha: false}),
            valign: Gtk.Align.CENTER,
        });
        const load = () => {
            const rgba = new Gdk.RGBA();
            if (rgba.parse(s.get_string(key)))
                button.rgba = rgba;
        };
        load();
        button.connect('notify::rgba', () => {
            const hex = toHex(button.rgba);
            if (hex !== s.get_string(key))
                s.set_string(key, hex);
        });
        this._watch(`changed::${key}`, load);
        row.add_suffix(button);
        row.activatable_widget = button;
        return row;
    }

    _linkRow(title, subtitle, uri) {
        const row = new Adw.ActionRow({title, subtitle, activatable: true, tooltip_text: uri});
        row.add_suffix(new Gtk.Image({icon_name: 'adw-external-link-symbolic'}));
        row.connect('activated', () => this._open(uri));
        return row;
    }

    _linkButton(label, uri, classes) {
        const button = new Gtk.Button({label, css_classes: classes, tooltip_text: uri});
        button.connect('clicked', () => this._open(uri));
        return button;
    }

    _open(uri) {
        new Gtk.UriLauncher({uri}).launch(this._window, null, null);
    }
}
