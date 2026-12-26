// World in Motion — line-art Earth renderer (Cairo, orthographic projection).
//
// Everything is precomputed once as unit vectors on the sphere; each frame only
// rotates them into view space, which keeps a redraw to a few milliseconds.

import Cairo from 'cairo';

import {subsolarPoint} from './sun.js';

const DEG = Math.PI / 180;
const TAU = Math.PI * 2;

// Order of the motions in the "all" sequence.
const ALL_SEQUENCE = ['zoom', 'sway', 'spin'];

// 0..1 → 0..1 with zero speed at both ends.
function easeInOut(u) {
    return u - Math.sin(TAU * u) / TAU;
}

const DEFAULT_OPTIONS = {
    backgroundColor: '#070b14',
    lineColor: '#8fd0ff',
    accentColor: '#ffb04a',
    globeScale: 0.62,
    lineSpacing: 1.5,
    shadowStrength: 0.5,
    showGraticule: true,
    showLandLines: false,
    showStars: true,
    showMarker: true,
    infoPosition: 'below',
    motionStyle: 'zoom',
    cycleSeconds: 120,
    swayDegrees: 8,
};

// Renderer options from the extension's GSettings.
export function optionsFromSettings(s) {
    return {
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
    };
}

function vec(lon, lat) {
    const cl = Math.cos(lat * DEG);
    return [cl * Math.cos(lon * DEG), cl * Math.sin(lon * DEG), Math.sin(lat * DEG)];
}

function parseHex(hex, fallback = [1, 1, 1]) {
    const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})/i.exec(hex ?? '');
    if (!m)
        return fallback;
    return [parseInt(m[1], 16) / 255, parseInt(m[2], 16) / 255, parseInt(m[3], 16) / 255];
}

function smoothstep(u) {
    u = Math.min(1, Math.max(0, u));
    return u * u * (3 - 2 * u);
}

// Fill a gradient with many stops sampled from f(u) -> [r, g, b, a].
function smoothStops(gradient, f, n = 48) {
    for (let i = 0; i <= n; i++) {
        const u = i / n;
        const [r, g, b, a] = f(u);
        gradient.addColorStopRGBA(u, r, g, b, a);
    }
}

function mix(a, b, t) {
    return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
}

// Push points between (lon1,lat1) and (lon2,lat2), excluding the start point.
function densify(out, lon1, lat1, lon2, lat2, step) {
    const n = Math.max(1, Math.ceil(Math.max(Math.abs(lon2 - lon1), Math.abs(lat2 - lat1)) / step));
    for (let s = 1; s <= n; s++) {
        const f = s / n;
        out.push(...vec(lon1 + (lon2 - lon1) * f, lat1 + (lat2 - lat1) * f));
    }
}

function buildCoast(rings) {
    const lines = [];
    const flush = cur => {
        if (cur.length >= 6)
            lines.push(Float64Array.from(cur));
    };
    for (const ring of rings) {
        let cur = [];
        const n = ring.length / 2;
        for (let i = 0; i < n; i++) {
            const lon = ring[2 * i], lat = ring[2 * i + 1];
            if (i === 0) {
                cur.push(...vec(lon, lat));
                continue;
            }
            const plon = ring[2 * i - 2], plat = ring[2 * i - 1];
            // Edges along the antimeridian or the south pole are polygon
            // bookkeeping, not real coastline.
            const artificial =
                (Math.abs(plon) >= 179.99 && Math.abs(lon) >= 179.99) ||
                (plat <= -89.99 && lat <= -89.99) ||
                Math.abs(lon - plon) > 180;
            if (artificial) {
                flush(cur);
                cur = [...vec(lon, lat)];
            } else {
                densify(cur, plon, plat, lon, lat, 1.0);
            }
        }
        flush(cur);
    }
    return lines;
}

// Land drawn as horizontal latitude lines (scanline fill of the land polygons).
function buildHatch(rings, spacing) {
    const lines = [];
    for (let lat = -90 + spacing / 2; lat < 90; lat += spacing) {
        const xs = [];
        for (const ring of rings) {
            const n = ring.length / 2;
            for (let i = 0; i < n - 1; i++) {
                const lon1 = ring[2 * i], lat1 = ring[2 * i + 1];
                const lon2 = ring[2 * i + 2], lat2 = ring[2 * i + 3];
                if ((lat1 <= lat && lat2 > lat) || (lat2 <= lat && lat1 > lat))
                    xs.push(lon1 + (lat - lat1) / (lat2 - lat1) * (lon2 - lon1));
            }
        }
        xs.sort((p, q) => p - q);
        for (let k = 0; k + 1 < xs.length; k += 2) {
            const l1 = xs[k], l2 = xs[k + 1];
            if (l2 - l1 < 0.05)
                continue;
            const steps = Math.max(1, Math.ceil((l2 - l1) / 1.5));
            const pts = new Float64Array((steps + 1) * 3);
            for (let s = 0; s <= steps; s++)
                pts.set(vec(l1 + (l2 - l1) * s / steps, lat), s * 3);
            lines.push(pts);
        }
    }
    return lines;
}

function buildGraticule() {
    const lines = [];
    for (let lon = -180; lon < 180; lon += 15) {
        const pts = [];
        for (let lat = -80; lat <= 80; lat += 2)
            pts.push(...vec(lon, lat));
        lines.push(Float64Array.from(pts));
    }
    for (let lat = -75; lat <= 75; lat += 15) {
        const pts = [];
        for (let lon = -180; lon <= 180; lon += 2)
            pts.push(...vec(lon, lat));
        lines.push(Float64Array.from(pts));
    }
    return lines;
}

// Small deterministic PRNG so the starfield is stable between frames.
function mulberry32(seed) {
    return () => {
        seed |= 0;
        seed = (seed + 0x6D2B79F5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

export class WorldRenderer {
    constructor(landRings) {
        this._rings = landRings;
        this._coast = buildCoast(landRings);
        this._graticule = buildGraticule();
        this._hatch = null;
        this._hatchSpacing = null;
        this._stars = new Map();
        this.options = {...DEFAULT_OPTIONS};
        this.location = {lat: 0, lon: 0};
        this.timeSeconds = 0;   // animation clock, seconds
        this.date = new Date(); // wall clock, used for the sun
    }

    setOptions(opts) {
        this.options = {...this.options, ...opts};
    }

    setLocation(lat, lon) {
        this.location = {lat, lon};
    }

    setTime(seconds, date) {
        this.timeSeconds = seconds;
        this.date = date;
    }

    _getHatch() {
        const spacing = Math.min(10, Math.max(0.5, this.options.lineSpacing));
        if (this._hatchSpacing !== spacing) {
            this._hatch = buildHatch(this._rings, spacing);
            this._hatchSpacing = spacing;
        }
        return this._hatch;
    }

    // The motion in effect at time t, and the time into its cycle. "all"
    // runs zoom, sway and spin for one cycle each, in turn.
    styleAt(t = this.timeSeconds) {
        const o = this.options;
        const period = Math.max(5, o.cycleSeconds);
        if (o.motionStyle !== 'all')
            return {style: o.motionStyle, tau: t, period, seq: false};
        const n = Math.floor(t / period);
        return {
            style: ALL_SEQUENCE[((n % 3) + 3) % 3],
            tau: t - n * period,
            period,
            seq: true,
        };
    }

    // Zoom motion: the largest magnification, from the sway distance
    // (0° = none, 8° ≈ 1.5×, 45° = 4×).
    zoomMax() {
        const o = this.options;
        if (o.motionStyle !== 'zoom' && o.motionStyle !== 'all')
            return 1;
        return 1 + Math.max(0, Math.min(45, o.swayDegrees)) / 15;
    }

    // Magnification at time t: eases from the whole globe in to zoomMax and
    // back out once per cycle (at rest at both ends).
    zoom(t = this.timeSeconds) {
        const {style, tau, period} = this.styleAt(t);
        const zmax = this.zoomMax();
        if (style !== 'zoom' || zmax <= 1)
            return 1;
        return 1 + (zmax - 1) * (1 - Math.cos(TAU * tau / period)) / 2;
    }

    // The point on the globe facing the viewer, including the idle motion.
    viewCenter(t = this.timeSeconds) {
        const o = this.options;
        const {lat, lon} = this.location;
        const {style, tau, period, seq} = this.styleAt(t);
        if (style === 'spin') {
            if (!seq)
                return {lat: lat * 0.6, lon: lon + 360 * ((t / period) % 1)};
            // In the sequence: ease up to speed and back down, tilting to
            // the spin's view and back, so it starts and ends at rest on
            // the location.
            const u = tau / period, s = Math.sin(Math.PI * u);
            return {lat: lat * (1 - 0.4 * s * s), lon: lon + 360 * easeInOut(u)};
        }
        if (style === 'still' || style === 'zoom')
            return {lat, lon};
        const a = o.swayDegrees;
        if (seq) {
            // In the sequence: a figure of eight that eases out of and back
            // to rest on the location.
            const e = TAU * easeInOut(tau / period);
            return {lat: lat + a * 0.35 * Math.sin(2 * e), lon: lon + a * Math.sin(e)};
        }
        return {
            lat: lat + a * 0.35 * Math.sin(TAU * t / (period * 1.618)),
            lon: lon + a * Math.sin(TAU * t / period),
        };
    }

    colors() {
        const o = this.options;
        return {
            bg: parseHex(o.backgroundColor, [0.03, 0.04, 0.08]),
            line: parseHex(o.lineColor, [0.56, 0.82, 1]),
            accent: parseHex(o.accentColor, [1, 0.69, 0.29]),
        };
    }

    // Globe placement for a screen of w x h (logical pixels).
    layout(w, h) {
        const scale = Math.min(0.98, Math.max(0.2, this.options.globeScale));
        const R = Math.min(w, h) * scale / 2;
        return {cx: w / 2, cy: h / 2, R, lw: Math.max(0.6, Math.min(2.2, R / 380))};
    }

    _view(cx, cy, R, t = this.timeSeconds) {
        const vc = this.viewCenter(t);
        const phi = Math.max(-89.9, Math.min(89.9, vc.lat)) * DEG;
        const lam = vc.lon * DEG;
        const sp = Math.sin(phi), cp = Math.cos(phi), sl = Math.sin(lam), cl = Math.cos(lam);
        return {
            ex: -sl, ey: cl, ez: 0,
            nx: -sp * cl, ny: -sp * sl, nz: cp,
            ux: cp * cl, uy: cp * sl, uz: sp,
            cx, cy, R,
        };
    }

    _toView(V, p) {
        return [
            p[0] * V.ex + p[1] * V.ey + p[2] * V.ez,
            p[0] * V.nx + p[1] * V.ny + p[2] * V.nz,
            p[0] * V.ux + p[1] * V.uy + p[2] * V.uz,
        ];
    }

    // The backdrop drawn with Cairo, for the preferences preview: deep
    // space, stars, atmosphere halo and the globe body. The wallpaper uses
    // backdropPixels() instead, which avoids Cairo's gradient banding but
    // produces raw bytes that GJS cannot wrap in a Cairo surface.
    drawBackdrop(cr, w, h) {
        const {bg, line} = this.colors();
        const {cx, cy, R} = this.layout(w, h);

        const far = Math.hypot(w, h) / 2;
        const lift = mix(bg, line, 0.06);
        const backdrop = new Cairo.RadialGradient(cx, cy, R * 0.3, cx, cy, far);
        // Smooth (eased) falloff: a plain two-stop gradient has a visible
        // kink where it starts.
        smoothStops(backdrop, u => {
            const f = 1 - smoothstep(u);
            return [...mix(bg, lift, f), 1];
        });
        cr.setSource(backdrop);
        cr.paint();

        if (this.options.showStars) {
            for (const s of this.stars(w, h)) {
                if (s.twinkle)
                    continue;
                cr.setSourceRGBA(line[0], line[1], line[2], s.a);
                cr.arc(s.x, s.y, s.r, 0, TAU);
                cr.fill();
            }
        }

        // Atmosphere glow: a smooth curve (bright at the rim, long soft tail)
        // sampled into many stops, so there are no corners between segments.
        const reach = 1.22;
        const halo = new Cairo.RadialGradient(cx, cy, R * 0.98, cx, cy, R * reach);
        smoothStops(halo, u => {
            const tail = Math.pow(1 - u, 2.4);
            const a = 0.17 * tail * (1 - smoothstep(u));
            return [line[0], line[1], line[2], a];
        });
        cr.setSource(halo);
        cr.arc(cx, cy, R * reach, 0, TAU);
        cr.fill();

        const body = mix(bg, line, 0.05);
        cr.setSourceRGBA(body[0], body[1], body[2], 1);
        cr.arc(cx, cy, R, 0, TAU);
        cr.fill();

        this._paintNoise(cr);
    }

    // Dark, low-contrast gradients only have a handful of 8-bit levels to
    // work with and show as rings. A faint per-channel noise (0–3 levels)
    // breaks the steps up so the eye sees a continuous fade.
    _paintNoise(cr) {
        if (!this._noise) {
            const n = 128;
            const tile = new Cairo.ImageSurface(Cairo.Format.ARGB32, n, n);
            const tc = new Cairo.Context(tile);
            const rnd = mulberry32(0xd17e);
            for (let y = 0; y < n; y++) {
                for (let x = 0; x < n; x++) {
                    tc.setSourceRGBA(rnd(), rnd(), rnd(), 1);
                    tc.rectangle(x, y, 1, 1);
                    tc.fill();
                }
            }
            tc.$dispose();
            this._noise = new Cairo.SurfacePattern(tile);
            this._noise.setExtend(Cairo.Extend.REPEAT);
        }
        cr.setSource(this._noise);
        cr.paintWithAlpha(3 / 255);
    }

    // The static backdrop as raw RGBA bytes, computed in floating point and
    // dithered *before* rounding to 8 bits. (Cairo rounds its gradients
    // first, so dark, wide fades keep visible rings no matter what noise is
    // added afterwards.) `scale` maps logical layout to device pixels.
    // `globe`: true draws the full backdrop; false just the sky (background
    // and all stars, no glow or disc) for monitors without a globe; 'zoom'
    // the sky with the soft centre lift, the disc and glow being a separate
    // layer (discPixels) that the compositor scales.
    backdropPixels(w, h, scale = 1, globe = true) {
        const withGlobe = globe === true, lifted = globe !== false;
        const {bg, line} = this.colors();
        const L = this.layout(w, h);
        const cx = L.cx * scale, cy = L.cy * scale, R = L.R * scale;
        const W = Math.round(w * scale), H = Math.round(h * scale);
        const lift = mix(bg, line, 0.06);
        const body = mix(bg, line, 0.05);
        const far = Math.hypot(W, H) / 2;
        const g0 = R * 0.3, gSpan = far - g0;
        const h0 = R * 0.98, reach = 1.22, hSpan = R * reach - h0;

        // Linear float RGB image (3 floats per pixel).
        const img = new Float32Array(W * H * 3);
        for (let y = 0; y < H; y++) {
            const dy = y + 0.5 - cy;
            let o = y * W * 3;
            for (let x = 0; x < W; x++, o += 3) {
                const dx = x + 0.5 - cx;
                const d = Math.sqrt(dx * dx + dy * dy);
                // background fade
                const f = lifted ? 1 - smoothstep((d - g0) / gSpan) : 0;
                let r = bg[0] + (lift[0] - bg[0]) * f;
                let g = bg[1] + (lift[1] - bg[1]) * f;
                let b = bg[2] + (lift[2] - bg[2]) * f;
                // atmosphere glow
                if (withGlobe && d > h0 && d < R * reach) {
                    const u = (d - h0) / hSpan;
                    const a = 0.17 * Math.pow(1 - u, 2.4) * (1 - smoothstep(u));
                    r += (line[0] - r) * a;
                    g += (line[1] - g) * a;
                    b += (line[2] - b) * a;
                }
                // globe body, anti-aliased edge
                const cov = withGlobe ? Math.min(1, Math.max(0, R - d + 0.5)) : 0;
                if (cov > 0) {
                    r += (body[0] - r) * cov;
                    g += (body[1] - g) * cov;
                    b += (body[2] - b) * cov;
                }
                img[o] = r;
                img[o + 1] = g;
                img[o + 2] = b;
            }
        }

        if (this.options.showStars) {
            for (const st of this.stars(w, h)) {
                // Twinkling stars are separate actors (still ones without a globe).
                if (st.twinkle && withGlobe)
                    continue;
                const sx = st.x * scale, sy = st.y * scale, sr = st.r * scale;
                // Stars are behind the Earth: none on the disc or its rim.
                if (withGlobe && Math.hypot(sx - cx, sy - cy) < R * 1.02 + sr)
                    continue;
                const x0 = Math.max(0, Math.floor(sx - sr - 1)), x1 = Math.min(W - 1, Math.ceil(sx + sr + 1));
                const y0 = Math.max(0, Math.floor(sy - sr - 1)), y1 = Math.min(H - 1, Math.ceil(sy + sr + 1));
                for (let y = y0; y <= y1; y++) {
                    for (let x = x0; x <= x1; x++) {
                        const dd = Math.hypot(x + 0.5 - sx, y + 0.5 - sy);
                        const a = Math.min(1, Math.max(0, sr + 0.5 - dd)) * st.a;
                        if (a <= 0)
                            continue;
                        const o = (y * W + x) * 3;
                        img[o] += (line[0] - img[o]) * a;
                        img[o + 1] += (line[1] - img[o + 1]) * a;
                        img[o + 2] += (line[2] - img[o + 2]) * a;
                    }
                }
            }
        }

        // Quantise with triangular dither noise (±1 level), per channel.
        const noise = this._ditherTable();
        const out = new Uint8Array(W * H * 4);
        for (let y = 0, i = 0, o = 0; y < H; y++) {
            const row = (y & 255) << 8;
            for (let x = 0; x < W; x++, i += 3, o += 4) {
                const n = row | (x & 255);
                for (let c = 0; c < 3; c++) {
                    const v = img[i + c] * 255 + noise[(n * 3 + c) % noise.length];
                    out[o + c] = v <= 0 ? 0 : v >= 255 ? 255 : Math.round(v);
                }
                out[o + 3] = 255;
            }
        }
        return {data: out, width: W, height: H, stride: W * 4};
    }

    // 256x256 tile of triangular-distributed noise in (-1, 1), per channel.
    _ditherTable() {
        if (!this._ditherNoise) {
            const rnd = mulberry32(0xd17e);
            const n = new Float32Array(256 * 256 * 3);
            for (let i = 0; i < n.length; i++)
                n[i] = rnd() + rnd() - 1;
            this._ditherNoise = n;
        }
        return this._ditherNoise;
    }

    // The globe's disc and atmosphere glow on a transparent square, for the
    // zoom motion: drawn once at radius R*scale pixels and scaled by the
    // compositor. Dithered like the backdrop (colour and alpha) so the glow
    // stays smooth. Returns RGBA bytes plus the square's logical size.
    discPixels(R, scale = 1) {
        const {line, bg} = this.colors();
        const body = mix(bg, line, 0.05);
        const reach = 1.22;
        const S = Math.ceil(2 * R * reach * scale) + 4;
        const c = S / 2, Rs = R * scale;
        const h0 = Rs * 0.98, hSpan = Rs * reach - h0;
        const noise = this._ditherTable();
        const out = new Uint8Array(S * S * 4);
        for (let y = 0, o = 0; y < S; y++) {
            const dy = y + 0.5 - c;
            const row = (y & 255) << 8;
            for (let x = 0; x < S; x++, o += 4) {
                const dx = x + 0.5 - c;
                const d = Math.sqrt(dx * dx + dy * dy);
                let ga = 0;
                if (d > h0 && d < Rs * reach) {
                    const u = (d - h0) / hSpan;
                    ga = 0.17 * Math.pow(1 - u, 2.4) * (1 - smoothstep(u));
                }
                const cov = Math.min(1, Math.max(0, Rs - d + 0.5));
                const A = cov + (1 - cov) * ga;
                if (A <= 0)
                    continue;
                const n = row | (x & 255);
                for (let k = 0; k < 3; k++) {
                    const v = (body[k] * cov + line[k] * ga * (1 - cov)) / A * 255 +
                        noise[(n * 3 + k) % noise.length];
                    out[o + k] = v <= 0 ? 0 : v >= 255 ? 255 : Math.round(v);
                }
                const va = A * 255 + noise[(n * 3 + 1) % noise.length];
                out[o + 3] = va <= 0 ? 0 : va >= 255 ? 255 : Math.round(va);
            }
        }
        return {data: out, width: S, height: S, stride: S * 4, size: S / scale};
    }

    // Stars for a screen size; `twinkle` ones are animated by the caller.
    stars(w, h) {
        const key = `${Math.round(w)}x${Math.round(h)}`;
        let stars = this._stars.get(key);
        if (!stars) {
            const rnd = mulberry32(0x5eed);
            const count = Math.round((w * h) / 7000);
            stars = [];
            for (let i = 0; i < count; i++) {
                stars.push({
                    x: rnd() * w,
                    y: rnd() * h,
                    r: 0.35 + rnd() * rnd() * 1.1,
                    a: 0.12 + rnd() * 0.4,
                    twinkle: false,
                    phase: rnd() * TAU,
                    speed: 0.3 + rnd() * 0.9,
                });
            }
            // A handful of brighter stars twinkle, away from the globe.
            const {cx, cy, R} = this.layout(w, h);
            let n = 0;
            for (const s of stars) {
                if (n >= 14)
                    break;
                if (Math.hypot(s.x - cx, s.y - cy) > R * 1.25 && rnd() < 0.2) {
                    s.twinkle = true;
                    s.r = 0.9 + rnd() * 0.6;
                    s.a = 0.55;
                    n++;
                }
            }
            if (this._stars.size > 8)
                this._stars.clear();
            this._stars.set(key, stars);
        }
        return stars;
    }

    // Animated layer: the rotating line globe plus sunlight, drawn into a
    // square surface of `side` with the globe (radius R) centred in it.
    drawGlobe(cr, side, R, lw) {
        this.drawGlobeLines(cr, side, R, lw);
        this.drawGlobeLight(cr, side, R, lw, false);
    }

    // The line work: graticule, land lines and coastlines. Transparent
    // elsewhere, so the compositor can slide it between redraws.
    drawGlobeLines(cr, side, R, lw, t = this.timeSeconds) {
        for (const _ of this.globeLinesSteps(cr, side, R, lw, t))
            ; // run to completion
    }

    // The same drawing as a generator that yields every few hundred
    // microseconds of work, so callers can spread it over idle time between
    // compositor frames instead of stalling one.
    // `side` is the surface size: a number (square) or [width, height]; the
    // globe is centred in it and may be larger than it (zoom).
    *globeLinesSteps(cr, side, R, lw, t = this.timeSeconds) {
        const o = this.options;
        const {line} = this.colors();
        const [sw, sh] = Array.isArray(side) ? side : [side, side];
        const V = this._view(sw / 2, sh / 2, R, t);

        cr.setOperator(Cairo.Operator.CLEAR);
        cr.paint();
        cr.setOperator(Cairo.Operator.OVER);
        cr.setLineCap(Cairo.LineCap.ROUND);
        cr.setLineJoin(Cairo.LineJoin.ROUND);

        // Lines are cut at the horizon geometrically, so no (slow) clip is
        // needed; stroking polylines one by one is ~2x faster in Cairo than
        // one huge multi-subpath stroke.
        const layers = [[lw * 1.15, 0.95, this._coast, 12]];
        if (o.showLandLines)
            layers.push([lw * 0.75, 0.5, this._getHatch(), 40]);
        if (o.showGraticule)
            layers.push([lw * 0.55, 0.14, this._graticule, 12]);
        // Graticule first, coastlines on top.
        for (const [width, alpha, lines, batch] of layers.reverse()) {
            cr.setLineWidth(width);
            cr.setSourceRGBA(line[0], line[1], line[2], alpha);
            for (let i = 0; i < lines.length; i++) {
                if (this._path(cr, lines[i], V))
                    cr.stroke();
                else
                    cr.newPath();
                if (i % batch === batch - 1)
                    yield;
            }
            yield;
        }
    }

    // Sunlight, limb shading and the crisp rim, drawn over the lines.
    drawGlobeLight(cr, side, R, lw, clear = true, t = this.timeSeconds) {
        for (const _ of this.globeLightSteps(cr, side, R, lw, clear, t))
            ; // run to completion
    }

    *globeLightSteps(cr, side, R, lw, clear = true, t = this.timeSeconds) {
        const {bg, line} = this.colors();
        const [sw, sh] = Array.isArray(side) ? side : [side, side];
        const cx = sw / 2, cy = sh / 2;
        const V = this._view(cx, cy, R, t);
        const date = new Date(this.date.getTime() + (t - this.timeSeconds) * 1000);
        if (clear) {
            cr.setOperator(Cairo.Operator.CLEAR);
            cr.paint();
            cr.setOperator(Cairo.Operator.OVER);
        }

        // Sunlight is soft, so it is rendered at quarter resolution and
        // scaled up into a crisp disc.
        const q = 4;
        const lowW = Math.ceil(sw / q), lowH = Math.ceil(sh / q);
        if (!this._low || this._lowW !== lowW || this._lowH !== lowH) {
            this._low = new Cairo.ImageSurface(Cairo.Format.ARGB32, lowW, lowH);
            this._lowW = lowW;
            this._lowH = lowH;
        }
        const lc = new Cairo.Context(this._low);
        yield* this._lightingSteps(lc, cx / q, cy / q, R / q, V, bg, line, date);
        lc.$dispose();
        yield;
        cr.save();
        cr.arc(cx, cy, R, 0, TAU);
        cr.scale(q, q);
        cr.setSourceSurface(this._low, 0, 0);
        cr.fill();
        cr.restore();

        cr.setLineWidth(lw * 1.1);
        cr.setSourceRGBA(line[0], line[1], line[2], 0.55);
        cr.arc(cx, cy, R, 0, TAU);
        cr.stroke();
    }

    *_lightingSteps(cr, cx, cy, R, V, bg, line, date = this.date) {
        cr.setOperator(Cairo.Operator.CLEAR);
        cr.paint();
        cr.setOperator(Cairo.Operator.OVER);

        const sun = subsolarPoint(date);
        const s = this._toView(V, vec(sun.lon, sun.lat));

        if (s[2] > -0.4) {
            const gx = cx + R * s[0], gy = cy - R * s[1];
            const glare = new Cairo.RadialGradient(gx, gy, 0, gx, gy, R * 1.2);
            glare.addColorStopRGBA(0, line[0], line[1], line[2], 0.10);
            glare.addColorStopRGBA(1, line[0], line[1], line[2], 0);
            cr.setSource(glare);
            cr.paint();
        }

        // limb darkening gives the disc some volume
        const rim = new Cairo.RadialGradient(cx, cy, R * 0.6, cx, cy, R);
        rim.addColorStopRGBA(0, bg[0], bg[1], bg[2], 0);
        rim.addColorStopRGBA(1, bg[0], bg[1], bg[2], 0.4);
        cr.setSource(rim);
        cr.paint();
        yield;

        // Night side: stacked translucent caps make a smooth terminator.
        const strength = Math.min(0.95, Math.max(0, this.options.shadowStrength));
        if (strength <= 0)
            return;
        const layers = 16;
        const a = 1 - Math.pow(1 - strength, 1 / layers);
        const night = mix(bg, [0, 0, 0], 0.4);
        const LV = {cx, cy, R};
        for (let i = 0; i < layers; i++) {
            const k = 0.10 - i * (0.40 / (layers - 1));
            cr.setSourceRGBA(night[0], night[1], night[2], a);
            if (this._capPath(cr, s, k, LV))
                cr.fill();
            cr.newPath();
            cr.setFillRule(Cairo.FillRule.WINDING);
            if (i % 4 === 3)
                yield;
        }
    }

    // Where the home marker sits, relative to the globe centre (pixels), or
    // null when it is on the far side.
    markerOffset(R, t = this.timeSeconds) {
        const V = this._view(0, 0, R, t);
        const p = this._toView(V, vec(this.location.lon, this.location.lat));
        if (p[2] <= 0.05)
            return null;
        return {x: R * p[0], y: -R * p[1], fade: Math.min(1, (p[2] - 0.05) * 5)};
    }

    // How far (screen pixels) the point facing the viewer at time t0 has
    // moved by time t1. For small rotations this shift is what the whole
    // line layer does, so the compositor can glide it between redraws.
    centerShift(R, t0, t1) {
        const c0 = this.viewCenter(t0);
        const V1 = this._view(0, 0, R, t1);
        const p = this._toView(V1, vec(c0.lon, c0.lat));
        return {x: R * p[0], y: -R * p[1]};
    }

    // Marker graphics, drawn once into small surfaces and animated by the
    // compositor. `kind` is 'core' (dot + crosshair) or 'ring'.
    drawMarker(cr, size, lw, kind) {
        const {accent} = this.colors();
        const c = size / 2;
        cr.setOperator(Cairo.Operator.CLEAR);
        cr.paint();
        cr.setOperator(Cairo.Operator.OVER);
        cr.setLineCap(Cairo.LineCap.ROUND);
        if (kind === 'ring') {
            cr.setLineWidth(lw * 1.1);
            cr.setSourceRGBA(accent[0], accent[1], accent[2], 0.9);
            cr.arc(c, c, c - lw * 1.2, 0, TAU);
            cr.stroke();
            return;
        }
        cr.setLineWidth(lw);
        cr.setSourceRGBA(accent[0], accent[1], accent[2], 0.75);
        const r1 = lw * 7, r2 = lw * 12;
        cr.moveTo(c - r2, c); cr.lineTo(c - r1, c);
        cr.moveTo(c + r1, c); cr.lineTo(c + r2, c);
        cr.moveTo(c, c - r2); cr.lineTo(c, c - r1);
        cr.moveTo(c, c + r1); cr.lineTo(c, c + r2);
        cr.stroke();
        cr.setSourceRGBA(accent[0], accent[1], accent[2], 1);
        cr.arc(c, c, lw * 3, 0, TAU);
        cr.fill();
        cr.setSourceRGBA(1, 1, 1, 0.9);
        cr.arc(c, c, lw * 1.2, 0, TAU);
        cr.fill();
    }

    // Append a polyline (unit vectors) to the current path, clipped at the
    // horizon. Crossing points are snapped onto the limb.
    _path(cr, pts, V) {
        const {ex, ey, ez, nx, ny, nz, ux, uy, uz, cx, cy, R} = V;
        let prevVis = false, px = 0, py = 0, pd = 0, any = false;
        for (let i = 0; i < pts.length; i += 3) {
            const x = pts[i], y = pts[i + 1], z = pts[i + 2];
            const d = x * ux + y * uy + z * uz;
            const sx = cx + R * (x * ex + y * ey + z * ez);
            const sy = cy - R * (x * nx + y * ny + z * nz);
            const vis = d >= 0;
            if (i === 0) {
                if (vis)
                    cr.moveTo(sx, sy);
            } else if (vis && prevVis) {
                cr.lineTo(sx, sy);
            } else if (vis !== prevVis) {
                const f = pd / (pd - d);
                let hx = px + (sx - px) * f - cx, hy = py + (sy - py) * f - cy;
                const L = Math.hypot(hx, hy) || 1;
                hx = cx + hx / L * R;
                hy = cy + hy / L * R;
                if (vis) {
                    cr.moveTo(hx, hy);
                    cr.lineTo(sx, sy);
                } else {
                    cr.lineTo(hx, hy);
                }
            }
            any ||= vis;
            prevVis = vis;
            px = sx;
            py = sy;
            pd = d;
        }
        return any;
    }

    // Build the visible part of the spherical cap {p : p·s <= k} (s in view
    // space) as a closed path. Returns false when nothing of it is visible.
    _capPath(cr, s, k, V) {
        const {cx, cy, R} = V;
        const [sx, sy, sz] = s;
        const r = Math.sqrt(Math.max(0, 1 - k * k));
        const h = Math.abs(sz) < 0.9 ? [0, 0, 1] : [1, 0, 0];
        let ax = sy * h[2] - sz * h[1], ay = sz * h[0] - sx * h[2], az = sx * h[1] - sy * h[0];
        const al = Math.hypot(ax, ay, az);
        ax /= al; ay /= al; az /= al;
        const bx = sy * az - sz * ay, by = sz * ax - sx * az, bz = sx * ay - sy * ax;

        const N = 128;
        const P = new Array(N);
        let visCount = 0;
        for (let i = 0; i < N; i++) {
            const th = TAU * i / N, c = Math.cos(th), sn = Math.sin(th);
            const p = [
                k * sx + r * (c * ax + sn * bx),
                k * sy + r * (c * ay + sn * by),
                k * sz + r * (c * az + sn * bz),
            ];
            P[i] = p;
            if (p[2] >= 0)
                visCount++;
        }

        if (visCount === 0) {
            // Visible hemisphere is either entirely inside or outside the cap.
            if (sz <= k) {
                cr.arc(cx, cy, R, 0, TAU);
                return true;
            }
            return false;
        }

        if (visCount === N) {
            cr.moveTo(cx + R * P[0][0], cy - R * P[0][1]);
            for (let i = 1; i < N; i++)
                cr.lineTo(cx + R * P[i][0], cy - R * P[i][1]);
            cr.closePath();
            // Limb is entirely inside or outside the cap; test one point.
            if (sx <= k) {
                cr.newSubPath();
                cr.arc(cx, cy, R, 0, TAU);
                cr.setFillRule(Cairo.FillRule.EVEN_ODD);
            }
            return true;
        }

        const onLimb = (p, q) => {
            const f = p[2] / (p[2] - q[2]);
            const x = p[0] + (q[0] - p[0]) * f, y = p[1] + (q[1] - p[1]) * f;
            const L = Math.hypot(x, y) || 1;
            return [x / L, y / L];
        };

        let i0 = 0;
        for (let i = 0; i < N; i++) {
            if (P[i][2] >= 0 && P[(i - 1 + N) % N][2] < 0) {
                i0 = i;
                break;
            }
        }
        const A = onLimb(P[(i0 - 1 + N) % N], P[i0]);
        cr.moveTo(cx + R * A[0], cy - R * A[1]);
        let i = i0, last = i0;
        for (let n = 0; n < N && P[i][2] >= 0; n++) {
            cr.lineTo(cx + R * P[i][0], cy - R * P[i][1]);
            last = i;
            i = (i + 1) % N;
        }
        const B = onLimb(P[last], P[i]);
        cr.lineTo(cx + R * B[0], cy - R * B[1]);

        const betaA = Math.atan2(-A[1], A[0]);
        const betaB = Math.atan2(-B[1], B[0]);
        let span = betaA - betaB;
        while (span < 0)
            span += TAU;
        const mid = betaB + span / 2;
        if (Math.cos(mid) * sx - Math.sin(mid) * sy <= k)
            cr.arc(cx, cy, R, betaB, betaB + span);
        else
            cr.arcNegative(cx, cy, R, betaB, betaB + span - TAU);
        cr.closePath();
        return true;
    }
}
