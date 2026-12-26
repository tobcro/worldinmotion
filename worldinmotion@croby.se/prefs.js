import Adw from 'gi://Adw';
import Gdk from 'gi://Gdk';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';
import Cairo from 'cairo';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {WorldRenderer} from './globe.js';
import {automaticLocation} from './location.js';

function toHex(rgba) {
    const c = v => Math.round(v * 255).toString(16).padStart(2, '0');
    return `#${c(rgba.red)}${c(rgba.green)}${c(rgba.blue)}`;
}

export default class WorldInMotionPrefs extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        window.set_default_size(640, 860);

        const page = new Adw.PreferencesPage({title: 'World in Motion', icon_name: 'globe-symbolic'});
        window.add(page);

        page.add(this._previewGroup(settings, window));
        page.add(this._locationGroup(settings));
        page.add(this._appearanceGroup(settings));
        page.add(this._infoGroup(settings));
        page.add(this._motionGroup(settings));
    }

    // --- live preview ------------------------------------------------------

    _previewGroup(settings, window) {
        const group = new Adw.PreferencesGroup();
        const [, bytes] = this.dir.get_child('land.json').load_contents(null);
        const renderer = new WorldRenderer(JSON.parse(new TextDecoder().decode(bytes)).rings);

        const sync = () => {
            renderer.setOptions({
                backgroundColor: settings.get_string('background-color'),
                lineColor: settings.get_string('line-color'),
                accentColor: settings.get_string('accent-color'),
                globeScale: settings.get_double('globe-scale'),
                lineSpacing: settings.get_double('line-spacing'),
                shadowStrength: settings.get_double('shadow-strength'),
                showGraticule: settings.get_boolean('show-graticule'),
                showLandLines: settings.get_boolean('show-land-lines'),
                showStars: settings.get_boolean('show-stars'),
                showMarker: settings.get_boolean('show-marker'),
                motionStyle: settings.get_string('motion-style'),
                cycleSeconds: settings.get_int('cycle-seconds'),
                swayDegrees: settings.get_double('sway-degrees'),
            });
            if (settings.get_string('location-mode') === 'manual') {
                renderer.setLocation(settings.get_double('latitude'), settings.get_double('longitude'));
            } else {
                const loc = automaticLocation();
                renderer.setLocation(loc.lat, loc.lon);
            }
        };
        sync();

        const area = new Gtk.DrawingArea({content_height: 300, hexpand: true});
        area.add_css_class('card');
        area.set_draw_func((_a, cr, w, h) => {
            const now = new Date();
            renderer.setTime(now.getTime() / 1000, now);
            renderer.drawBackdrop(cr, w, h);
            const {cx, cy, R, lw} = renderer.layout(w, h);
            const side = Math.ceil(2 * R + 4);
            const surf = new Cairo.ImageSurface(Cairo.Format.ARGB32, side, side);
            const gc = new Cairo.Context(surf);
            renderer.drawGlobe(gc, side, R, lw);
            gc.$dispose();
            cr.setSourceSurface(surf, cx - side / 2, cy - side / 2);
            cr.paint();
            const m = renderer.options.showMarker ? renderer.markerOffset(R) : null;
            if (m) {
                const ms = Math.ceil(lw * 26);
                const ms2 = new Cairo.ImageSurface(Cairo.Format.ARGB32, ms, ms);
                const mc = new Cairo.Context(ms2);
                renderer.drawMarker(mc, ms, lw, 'core');
                mc.$dispose();
                cr.setSourceSurface(ms2, cx + m.x - ms / 2, cy + m.y - ms / 2);
                cr.paint();
            }
        });

        const changedId = settings.connect('changed', () => {
            sync();
            area.queue_draw();
        });
        const timerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 100, () => {
            area.queue_draw();
            return GLib.SOURCE_CONTINUE;
        });
        window.connect('close-request', () => {
            GLib.source_remove(timerId);
            settings.disconnect(changedId);
            return false;
        });

        group.add(area);
        return group;
    }

    // --- location ----------------------------------------------------------

    _locationGroup(settings) {
        const detected = automaticLocation();
        const fmt = (v, pos, neg) => `${Math.abs(v).toFixed(2)}° ${v >= 0 ? pos : neg}`;

        const group = new Adw.PreferencesGroup({
            title: 'Location',
            description: 'The globe turns to face this place.',
        });

        const where = detected.source === 'weather'
            ? `${detected.name} (from GNOME Weather)`
            : `${detected.timezone} (time zone)`;
        const auto = new Adw.SwitchRow({
            title: 'Automatic',
            subtitle: `${where} — ${fmt(detected.lat, 'N', 'S')}, ${fmt(detected.lon, 'E', 'W')}`,
        });
        auto.active = settings.get_string('location-mode') === 'auto';
        auto.connect('notify::active', () => {
            settings.set_string('location-mode', auto.active ? 'auto' : 'manual');
        });
        group.add(auto);

        const lat = this._spinRow(settings, 'latitude', 'Latitude', 'Degrees north (negative for south)', -90, 90, 0.1, 2);
        const lon = this._spinRow(settings, 'longitude', 'Longitude', 'Degrees east (negative for west)', -180, 180, 0.1, 2);
        group.add(lat);
        group.add(lon);

        const syncSensitive = () => {
            const manual = settings.get_string('location-mode') === 'manual';
            lat.sensitive = manual;
            lon.sensitive = manual;
            auto.active = !manual;
        };
        settings.connect('changed::location-mode', syncSensitive);
        syncSensitive();

        // Seed manual coordinates with the detected ones the first time.
        if (settings.get_double('latitude') === 0 && settings.get_double('longitude') === 0) {
            settings.set_double('latitude', Math.round(detected.lat * 100) / 100);
            settings.set_double('longitude', Math.round(detected.lon * 100) / 100);
        }
        return group;
    }

    // --- appearance --------------------------------------------------------

    _appearanceGroup(settings) {
        const group = new Adw.PreferencesGroup({title: 'Appearance'});
        group.add(this._colorRow(settings, 'background-color', 'Background'));
        group.add(this._colorRow(settings, 'line-color', 'Lines'));
        group.add(this._colorRow(settings, 'accent-color', 'Location marker'));
        group.add(this._spinRow(settings, 'globe-scale', 'Globe size', 'Fraction of the screen height', 0.2, 0.98, 0.02, 2));
        group.add(this._switchRow(settings, 'show-land-lines', 'Land lines',
            'Fill the continents with lines; off shows coastlines only'));
        const spacing = this._spinRow(settings, 'line-spacing', 'Line spacing', 'Degrees between the lines that draw the land', 0.5, 10, 0.25, 2);
        settings.bind('show-land-lines', spacing, 'sensitive', Gio.SettingsBindFlags.GET);
        group.add(spacing);
        group.add(this._spinRow(settings, 'shadow-strength', 'Night shadow', 'How dark the side facing away from the sun gets', 0, 0.95, 0.05, 2));
        group.add(this._switchRow(settings, 'show-graticule', 'Latitude/longitude grid'));
        group.add(this._switchRow(settings, 'show-stars', 'Stars'));
        group.add(this._switchRow(settings, 'show-marker', 'Pulsing location marker'));

        const reset = new Gtk.Button({label: 'Reset colours', valign: Gtk.Align.CENTER});
        reset.connect('clicked', () => {
            for (const key of ['background-color', 'line-color', 'accent-color'])
                settings.reset(key);
        });
        group.set_header_suffix(reset);
        return group;
    }

    // --- clock / info widget -------------------------------------------------

    _infoGroup(settings) {
        const group = new Adw.PreferencesGroup({
            title: 'Clock and info',
            description: 'A clock with the current weather and the next sunrise or sunset.',
        });
        const positions = [
            ['below', 'Below the globe'],
            ['above', 'Above the globe'],
            ['off', 'Hidden'],
        ];
        const combo = new Adw.ComboRow({
            title: 'Position',
            model: Gtk.StringList.new(positions.map(p => p[1])),
        });
        const sync = () => {
            combo.selected = Math.max(0, positions.findIndex(p => p[0] === settings.get_string('info-position')));
        };
        sync();
        combo.connect('notify::selected', () => settings.set_string('info-position', positions[combo.selected][0]));
        settings.connect('changed::info-position', sync);
        group.add(combo);

        const size = this._spinRow(settings, 'info-scale', 'Size',
            'Relative to the globe (1.00 = automatic); you can also type a value', 0.5, 2.0, 0.01, 2);
        group.add(size);

        const place = this._switchRow(settings, 'info-show-place', 'Location name',
            'The city from GNOME Weather, or your time zone\'s city');
        group.add(place);
        const weather = this._switchRow(settings, 'info-show-weather', 'Weather',
            'Temperature and conditions from GNOME Weather (shown when it is installed and has a location)');
        const sun = this._switchRow(settings, 'info-show-sun', 'Sunrise and sunset', 'Whichever comes next');
        group.add(weather);
        group.add(sun);
        const sensitive = () => {
            const on = settings.get_string('info-position') !== 'off';
            weather.sensitive = on;
            sun.sensitive = on;
            size.sensitive = on;
            place.sensitive = on;
        };
        settings.connect('changed::info-position', sensitive);
        sensitive();
        return group;
    }

    // --- motion ------------------------------------------------------------

    _motionGroup(settings) {
        const group = new Adw.PreferencesGroup({title: 'Motion'});

        const styles = [
            ['zoom', 'Zoom in on my location'],
            ['sway', 'Sway around my location'],
            ['spin', 'Spin the whole Earth'],
            ['all', 'All of the above'],
            ['still', 'Still'],
        ];
        const combo = new Adw.ComboRow({
            title: 'Movement',
            model: Gtk.StringList.new(styles.map(s => s[1])),
        });
        const syncCombo = () => {
            combo.selected = Math.max(0, styles.findIndex(s => s[0] === settings.get_string('motion-style')));
        };
        syncCombo();
        combo.connect('notify::selected', () => settings.set_string('motion-style', styles[combo.selected][0]));
        settings.connect('changed::motion-style', syncCombo);
        group.add(combo);

        group.add(this._spinRow(settings, 'cycle-seconds', 'Cycle length', 'Seconds per sway or per rotation', 5, 3600, 5, 0));
        group.add(this._spinRow(settings, 'sway-degrees', 'Sway distance',
            'Degrees. For zoom, how far in: 8 is about 1.5×, 45 is 4×', 0, 45, 0.5, 1));
        group.add(this._spinRow(settings, 'frame-rate', 'Redraws per second', 'Motion in between is smoothed by the GPU; higher uses more CPU', 1, 60, 1, 0));
        group.add(this._switchRow(settings, 'pause-when-covered', 'Pause behind maximized windows',
            'Saves power when the wallpaper is not visible'));

        const monitorModes = [
            ['primary', 'Primary monitor only'],
            ['all', 'All monitors'],
        ];
        const monitors = new Adw.ComboRow({
            title: 'Show the globe on',
            subtitle: 'Other monitors get a still starfield; every animated globe adds GPU and CPU work',
            model: Gtk.StringList.new(monitorModes.map(m => m[1])),
        });
        const syncMonitors = () => {
            monitors.selected = Math.max(0,
                monitorModes.findIndex(m => m[0] === settings.get_string('monitors')));
        };
        syncMonitors();
        monitors.connect('notify::selected',
            () => settings.set_string('monitors', monitorModes[monitors.selected][0]));
        settings.connect('changed::monitors', syncMonitors);
        group.add(monitors);
        return group;
    }

    // --- helpers -----------------------------------------------------------

    _switchRow(settings, key, title, subtitle = null) {
        const row = new Adw.SwitchRow({title});
        if (subtitle)
            row.subtitle = subtitle;
        settings.bind(key, row, 'active', Gio.SettingsBindFlags.DEFAULT);
        return row;
    }

    _spinRow(settings, key, title, subtitle, min, max, step, digits) {
        const row = Adw.SpinRow.new_with_range(min, max, step);
        row.set({title, subtitle, digits});
        settings.bind(key, row, 'value', Gio.SettingsBindFlags.DEFAULT);
        return row;
    }

    _colorRow(settings, key, title) {
        const row = new Adw.ActionRow({title});
        const button = new Gtk.ColorDialogButton({
            dialog: new Gtk.ColorDialog({with_alpha: false}),
            valign: Gtk.Align.CENTER,
        });
        const load = () => {
            const rgba = new Gdk.RGBA();
            if (rgba.parse(settings.get_string(key)))
                button.rgba = rgba;
        };
        load();
        button.connect('notify::rgba', () => {
            const hex = toHex(button.rgba);
            if (hex !== settings.get_string(key))
                settings.set_string(key, hex);
        });
        settings.connect(`changed::${key}`, load);
        row.add_suffix(button);
        row.activatable_widget = button;
        return row;
    }
}
