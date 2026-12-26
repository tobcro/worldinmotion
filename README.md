# World in Motion

A GNOME Shell extension (GNOME 47–51) that replaces the wallpaper with an animated,
line-drawn Earth:

- **Line art.** Coastlines and a faint lat/long grid, drawn with Cairo in an
  orthographic projection. You can optionally fill the land with fine latitude lines
  ("Land lines" in the preferences).
- **Faces you.** The globe is centred on your location: the city chosen in
  GNOME Weather (following changes live), or the system time zone
  (`/usr/share/zoneinfo/zone1970.tab`) if no city is set. You can also set it by hand.
- **Real sun.** The night shadow and day-side glare follow the actual position of
  the sun, computed from the clock.
- **Clock and info.** A clock in the interface font below (or above) the globe,
  the place name (GNOME Weather's city, else your time zone's city),
  with the current weather from GNOME Weather (when it is installed) and the next
  sunrise or sunset, calculated locally for your location.
- **Multiple monitors.** The globe is drawn on the primary monitor; the others get a
  still starfield in the same colours, which costs nothing while the desktop runs.
  You can choose to animate it on every monitor instead.
- **Motion.** The globe zooms slowly in on your location and back out (the default),
  sways gently around it, spins, runs all three in turn, or stays still. A marker pulses at your location
  and a few stars twinkle.

![preview](preview.png)

## Install (development)

Clone the repository, compile the settings schema and link the extension folder
into GNOME Shell's extension directory:

```bash
git clone https://github.com/tobcro/worldinmotion.git
cd worldinmotion
glib-compile-schemas worldinmotion@croby.se/schemas/
ln -s "$PWD/worldinmotion@croby.se" ~/.local/share/gnome-shell/extensions/
```

On Wayland, GNOME Shell only finds new extensions at login, so log out and back in once,
then:

```bash
gnome-extensions enable worldinmotion@croby.se
```

Settings:

```bash
gnome-extensions prefs worldinmotion@croby.se
```

Disable:

```bash
gnome-extensions disable worldinmotion@croby.se
```

Logs (useful if something goes wrong):

```bash
journalctl --user -b -o cat /usr/bin/gnome-shell | grep -i "world in motion"
```

After editing code you need another log out/in (Wayland caches loaded modules).
Changes to `globe.js` can be previewed without that, in the preferences window.

To package it for sharing:

```bash
gnome-extensions pack worldinmotion@croby.se --extra-source=globe.js --extra-source=sun.js --extra-source=location.js --extra-source=land.json --force
```

## How it works

| File | Role |
|---|---|
| `extension.js` | Hooks `BackgroundManager._createBackgroundActor`. Each monitor's desktop background gets a drawing `WorldLayer`; every other background (overview workspaces, the workspace-switch animation) gets a `Clutter.Clone` of it, a GPU copy with no drawing cost. One clock drives the layers at the configured frame rate, and globe redraws pause while the overview animates. |
| `globe.js` | Renderer. Geometry is precomputed as unit vectors; each frame only rotates and strokes them. Layers: static backdrop (computed once per pixel in floating point and dithered before rounding to 8 bits, so the dark fades show no bands), globe lines (each frame), and sunlight rendered at ¼ resolution and scaled up. |
| `sun.js` | Subsolar point from the date (low-precision solar ephemeris). |
| `location.js` | Location: first city in the GNOME Weather / shell weather `locations` setting, else time zone → coordinates via the tz database. |
| `land.json` | Natural Earth 110m land polygons (public domain), trimmed. |

Performance: the expensive part, drawing the line globe with Cairo, runs only
at the "redraws per second" setting (default 6). Between redraws the GPU glides
the line layer, the marker, its pulse and the twinkling stars at the display's
refresh rate, so sway looks smooth at a low redraw rate. A small sway rotation
is almost exactly a sideways shift of the drawing. Spin moves too fast for that
trick and simply redraws at the set rate. "Still" mode redraws only every 30 s,
for the sun. Animation pauses while a maximized or fullscreen window covers the
monitor, or while the screens are off.

## Credits and license

Coastlines: [Natural Earth](https://www.naturalearthdata.com/) 1:110m land (public domain).

World in Motion is free software, licensed under the GNU General Public License,
version 2 or (at your option) any later version. See [LICENSE](LICENSE).
