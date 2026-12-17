// Subsolar point (where the sun is directly overhead) for a given instant.
// Low-precision solar ephemeris; accurate to a fraction of a degree, which is
// far finer than anything visible on a wallpaper.

const DEG = Math.PI / 180;

function wrap180(x) {
    x = ((x + 180) % 360 + 360) % 360;
    return x - 180;
}

export function subsolarPoint(date) {
    const jd = date.getTime() / 86400000 + 2440587.5;
    const n = jd - 2451545.0;

    const L = 280.460 + 0.9856474 * n;            // mean longitude
    const g = (357.528 + 0.9856003 * n) * DEG;    // mean anomaly
    const lambda = (L + 1.915 * Math.sin(g) + 0.020 * Math.sin(2 * g)) * DEG;
    const eps = (23.439 - 0.0000004 * n) * DEG;   // obliquity

    const decl = Math.asin(Math.sin(eps) * Math.sin(lambda));
    const ra = Math.atan2(Math.cos(eps) * Math.sin(lambda), Math.cos(lambda));
    const gmst = 280.46061837 + 360.98564736629 * n;

    return {lat: decl / DEG, lon: wrap180(ra / DEG - gmst)};
}

// Sun altitude above the horizon (degrees) at a place and instant.
export function sunAltitude(lat, lon, date) {
    const s = subsolarPoint(date);
    const p = lat * DEG, d = s.lat * DEG, h = (lon - s.lon) * DEG;
    return Math.asin(Math.sin(p) * Math.sin(d) + Math.cos(p) * Math.cos(d) * Math.cos(h)) / DEG;
}

// The next sunrise or sunset after `date`, whichever comes first:
// {type: 'sunrise' | 'sunset', time: Date}, or {type: 'polar-day' |
// 'polar-night'} when neither happens in the next 24 hours.
// "Rise/set" is the standard altitude of the sun's upper limb with
// refraction: -0.833°.
export function nextSunEvent(lat, lon, date = new Date()) {
    const H0 = -0.833;
    const f = t => sunAltitude(lat, lon, new Date(t)) - H0;
    const start = date.getTime(), step = 5 * 60000;
    let t0 = start, f0 = f(t0);
    for (let t1 = start + step; t1 <= start + 86400000; t1 += step) {
        const f1 = f(t1);
        if ((f0 < 0) !== (f1 < 0)) {
            // Bisect to the second.
            let a = t0, b = t1, fa = f0;
            while (b - a > 1000) {
                const m = (a + b) / 2, fm = f(m);
                if ((fa < 0) === (fm < 0)) {
                    a = m;
                    fa = fm;
                } else {
                    b = m;
                }
            }
            return {type: f0 < 0 ? 'sunrise' : 'sunset', time: new Date(b)};
        }
        t0 = t1;
        f0 = f1;
    }
    return {type: f0 >= 0 ? 'polar-day' : 'polar-night'};
}
