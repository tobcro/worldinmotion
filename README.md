<p align="center"><img src="worldinmotion@croby.se/icons/worldinmotion.svg" width="128" alt=""></p>

# World in Motion

**An animated GNOME wallpaper: a line-drawn Earth, turned toward where you are.**

World in Motion is a GNOME Shell extension that replaces your wallpaper with a
quiet, vector-style globe. It faces your city, the night side follows the real
sun, a small marker pulses where you are, and the whole thing drifts slowly
enough that you notice it now and then rather than all the time.

> [!NOTE]
> **Made with AI.** World in Motion was built in collaboration with
> [Claude Code](https://claude.com/claude-code), Anthropic's AI coding
> assistant. I came up with the ideas, tried every change on my own desktop and
> sent it back when it wasn't right; Claude wrote most of the code. If you'd
> rather keep your desktop free of AI-written code, no hard feelings, this is
> your exit sign. 👋

![World in Motion on a GNOME desktop at dusk, with the clock above the globe](preview.png)

## Why World in Motion?

Animated wallpapers usually mean a looping video, a busy scene or a fan that
spins up. This is the opposite: thin lines on a dark sky, a sun shadow that
moves as slowly as the real one, and a globe that redraws a few times a second
while your graphics card smooths out the rest. It looks at home next to
libadwaita, and it gets out of the way the moment a window is maximized.

## What you get

| You'd expect | In World in Motion |
|---|---|
| The Earth, facing you | ✔ Centred on the city you picked in GNOME Weather, or on your time zone. Or type in coordinates |
| Day and night | ✔ The night shadow and the glare follow the actual position of the sun |
| Something moving | ✔ Zoom in on your location, sway around it, spin the whole Earth, all three in turn, or stand still |
| A clock | ✔ In your interface font, with the place, the current weather and the next sunrise or sunset |
| Your colours | ✔ Background, lines and marker, plus globe size, grid, stars and land lines |
| Everywhere the wallpaper shows | ✔ The desktop, the overview, the app grid and the lock screen |
| More than one monitor | ✔ The globe on the primary one and a still starfield on the rest, or the globe on all of them |
| Not eating your battery | ✔ It pauses behind maximized and fullscreen windows and while the screens are off |
| A 4K video of a rotating planet | Not here. It's lines, and that's the point. |

### Movements

- **Zoom in on my location** (the default): the Earth stays still and the view
  slowly zooms in toward you and back out.
- **Sway around my location**: a gentle drift around your city that never quite repeats.
- **Spin the whole Earth**: one turn per cycle.
- **All of the above**: zoom, sway and spin for one cycle each, in turn, with
  smooth hand-overs.
- **Still**: no motion; it only redraws every 30 seconds to keep up with the sun.

*Cycle length* sets how long one round takes, and *Distance* how far it sways or
zooms (8 is about 1.5×, 45 is 4×).

### The clock

Above or below the globe, sized to match it (with a size setting if you want it
bigger). Each line can be switched off:

- the place: GNOME Weather's city, or your time zone's city;
- the weather: temperature and conditions, shown only when GNOME Weather is
  installed and has a location;
- the next sunrise or sunset, calculated on your computer for your location.

### Preferences

Tabs for **Appearance**, **Motion**, **Clock**, **Location** and **About**, with a
live preview of the globe and GNOME's settings search.

## Privacy, briefly

The extension doesn't phone home. Your location comes from GNOME Weather's
settings or your time zone and stays on your computer. The only network traffic
is the weather: the same request GNOME Weather makes, to the same providers,
through libgweather. Switch the weather line off and there is none.

## Install

World in Motion is tested on GNOME 51 and declares support for GNOME 47–51.

### From a release

Download `worldinmotion@croby.se.shell-extension.zip` from the
[Releases](https://github.com/tobcro/worldinmotion/releases) page, then:

```bash
gnome-extensions install --force worldinmotion@croby.se.shell-extension.zip
```

On Wayland, GNOME Shell only picks up new extensions when you log in, so log out
and back in once, then:

```bash
gnome-extensions enable worldinmotion@croby.se
```

Settings live in the Extensions app, or:

```bash
gnome-extensions prefs worldinmotion@croby.se
```

### From source

```bash
git clone https://github.com/tobcro/worldinmotion.git
cd worldinmotion
glib-compile-schemas worldinmotion@croby.se/schemas/
ln -s "$PWD/worldinmotion@croby.se" ~/.local/share/gnome-shell/extensions/
```

Then log out and in, and enable it as above.

## Develop

| Path | What |
|---|---|
| `extension.js` | Hooks GNOME's background manager. The desktop background gets a drawing layer; the overview, app grid, workspace switch and lock screen get GPU copies of it, so they cost nothing extra. Also the clock widget and the monitor handling |
| `globe.js` | The renderer: orthographic projection, coastlines, grid, sunlight, the dithered backdrop and the zoom disc |
| `sun.js` | Where the sun is (a low-precision solar ephemeris), and the next sunrise or sunset |
| `location.js` | GNOME Weather's city, or the time zone looked up in the tz database |
| `prefs.js` | The preferences window |
| `land.json` | Natural Earth 1:110m land polygons |
| `icons/` | The logo |

**How it stays light.** The globe is drawn with Cairo a few times a second (6 by
default), in small slices between compositor frames so it never holds one up.
Between redraws the graphics card slides or scales the last drawing and glides
the marker, its pulse and the twinkling stars at your display's refresh rate.
The backdrop is computed once, in floating point and dithered, so the dark
fades show no bands.

After changing the code, log out and in again: Wayland keeps loaded extension
code until then. The preferences window opens fresh each time, so changes to it
(and to how the globe looks) show up there right away.

Logs, if something goes wrong:

```bash
journalctl --user -b -o cat /usr/bin/gnome-shell | grep -i "world in motion"
```

Packaging a release:

```bash
gnome-extensions pack worldinmotion@croby.se --extra-source=globe.js --extra-source=sun.js --extra-source=location.js --extra-source=land.json --extra-source=icons --force
```

## Credits and license

Coastlines: [Natural Earth](https://www.naturalearthdata.com/) 1:110m land
(public domain).

World in Motion is free software, licensed under the GNU General Public License,
version 2 or (at your option) any later version. See [LICENSE](LICENSE).
