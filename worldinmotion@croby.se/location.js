// Works out where the computer is, offline and without asking for location
// permission:
//  1. the city chosen in GNOME Weather (also used by the shell's weather
//     indicator), when there is one;
//  2. otherwise the system time zone, looked up in the tz database's own
//     table of zone coordinates (zone1970.tab / zone.tab).

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

// The shell's weather list first (that is what the top bar shows), then the
// Weather app's own.
const WEATHER_SCHEMAS = ['org.gnome.shell.weather', 'org.gnome.Weather'];

const ZONEINFO = '/usr/share/zoneinfo';
const TABLES = ['zone1970.tab', 'zone.tab'];

function readText(path) {
    try {
        const [ok, bytes] = GLib.file_get_contents(path);
        return ok ? new TextDecoder().decode(bytes) : null;
    } catch {
        return null;
    }
}

function parseIso6709(s) {
    const m = /^([+-])(\d{2})(\d{2})(\d{2})?([+-])(\d{3})(\d{2})(\d{2})?$/.exec(s);
    if (!m)
        return null;
    const lat = (+m[2] + +m[3] / 60 + (+m[4] || 0) / 3600) * (m[1] === '-' ? -1 : 1);
    const lon = (+m[6] + +m[7] / 60 + (+m[8] || 0) / 3600) * (m[5] === '-' ? -1 : 1);
    return {lat, lon};
}

export function currentTimezoneId() {
    let id = GLib.TimeZone.new_local().get_identifier();
    if (id && !id.startsWith('/') && !id.startsWith(':') && id.includes('/'))
        return id;
    try {
        const target = GLib.file_read_link('/etc/localtime');
        const i = target.indexOf('zoneinfo/');
        if (i >= 0)
            return target.slice(i + 'zoneinfo/'.length);
    } catch {}
    id = readText('/etc/timezone')?.trim();
    return id || 'UTC';
}

function lookup(id) {
    for (const table of TABLES) {
        const text = readText(`${ZONEINFO}/${table}`);
        if (!text)
            continue;
        for (const line of text.split('\n')) {
            if (line.startsWith('#'))
                continue;
            const cols = line.split('\t');
            if (cols[2] === id)
                return parseIso6709(cols[1]);
        }
    }
    return null;
}

// Returns {lat, lon, timezone, source}.
export function locationFromTimezone() {
    const tz = currentTimezoneId();
    let pos = lookup(tz);

    if (!pos) {
        // Backward-compatible names (e.g. "US/Eastern") are links to a
        // canonical zone; follow the link and try again.
        try {
            const target = GLib.file_read_link(`${ZONEINFO}/${tz}`);
            const i = target.lastIndexOf('zoneinfo/');
            const canon = i >= 0 ? target.slice(i + 9) : target.replace(/^(\.\.\/)+/, '');
            pos = lookup(canon);
        } catch {}
    }

    if (pos)
        return {...pos, timezone: tz, source: 'timezone'};

    // Last resort: longitude from the UTC offset.
    const offsetHours = GLib.DateTime.new_now_local().get_utc_offset() / 3.6e9;
    return {lat: 25, lon: offsetHours * 15, timezone: tz, source: 'utc-offset'};
}

// Gio.Settings for every installed weather schema (missing ones skipped).
export function weatherSettings() {
    const source = Gio.SettingsSchemaSource.get_default();
    return WEATHER_SCHEMAS
        .filter(id => source?.lookup(id, true)?.has_key('locations'))
        .map(id => new Gio.Settings({schema_id: id}));
}

// The first city in a weather "locations" list, or null. Each entry is a
// serialized GWeather.Location: (version, (name, station code, ?, coords,
// parent coords)), coordinates as [latitude, longitude] in radians.
function firstWeatherCity(settings) {
    try {
        for (const [, loc] of settings.get_value('locations').recursiveUnpack()) {
            const [name, , , coords, parentCoords] = loc;
            const c = coords?.[0] ?? parentCoords?.[0];
            if (c && Number.isFinite(c[0]) && Number.isFinite(c[1])) {
                return {
                    lat: c[0] * 180 / Math.PI,
                    lon: c[1] * 180 / Math.PI,
                    name,
                };
            }
        }
    } catch (e) {
        console.warn(`World in Motion: could not read weather locations: ${e}`);
    }
    return null;
}

// Returns {lat, lon, name, schema, source: 'weather'} or null.
export function locationFromWeather(settingsList = weatherSettings()) {
    for (const settings of settingsList) {
        const city = firstWeatherCity(settings);
        if (city)
            return {...city, schema: settings.schema_id, source: 'weather'};
    }
    return null;
}

// The automatic location: GNOME Weather's city, else the time zone.
export function automaticLocation(settingsList = weatherSettings()) {
    return locationFromWeather(settingsList) ?? locationFromTimezone();
}
