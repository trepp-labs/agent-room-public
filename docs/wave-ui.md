# Wave UI contract

Put your lane in `src/ui/wave/<dir>/`. The allowlist is `theme`, `settings`, `scene`, `banners`, `crossing`, `figures`, `help`, `icon`, `labs`, `layout`, `nav`, `retro`, `rooms`, `seat`, `stage`, and `work`. Put the optional JavaScript entry at `index.js` and the optional stylesheet at `index.css`. Keep assets flat with lowercase names ending in `.js`, `.css`, `.svg`, `.png`, `.json`, `.woff2`, `.webp`, `.mp3`, `.m4a`, or `.ogg`. Use one period before the extension or single periods inside the name. Audio files may be up to 200 KB (200,000 bytes). Keep shared routes and the HTML entry point out of lane changes.

Export a default function that takes `{ bus, mode, settings, regions }`. See [the example](../src/ui/wave/_example/index.js). The generated `/ui/wave/boot.js` starts with `theme`, `settings`, and `scene` in that order, followed by the other mounted lanes alphabetically. The loader appends every stylesheet link in that order before starting the independent module imports. A lane can return a promise and must tolerate another lane loading later. `GET /api/wave/manifest` lists present allowlisted directories alphabetically with nullable `js` and `css` URLs. Inspect `window.__agentRoomWave` for the live context (it is frozen; a lane shares its own API as an ES module, e.g. `import { figure, portrait, seats } from '/ui/wave/figures/figures.js'`). Work mode covers the thread, ACP and room inbox views (`#view-thread`, `#view-acp`, `#view-room-inbox`), any surface marked `data-room-view="work"`, and focus inside Steer; everything else is place mode.

## Events

`bus.on(type, fn)` calls `fn(detail)` and returns an unsubscribe function. `bus.emit(type, detail)` dispatches synchronously and has no replay.

| Event | Detail |
| --- | --- |
| `mode:change` | `{ from, to, reason }` |
| `settings:change` | `{ key, value, previous }` |
| `room:navigate` | `{ from, to }` with room hashes such as `#/` and `#/acp`. Core emits it on hash changes. |
| `help:open` | No payload |
| `tour:start` | No payload |
| `agent:focus` | `{ seat }` with the seat ID |
| `scene:update` | `{ snapshot, seq }` with the scene data and its sequence number |
| `scene:refresh` | No payload. The scene lane handles requests and publishes its next snapshot as `scene:update`. |

## Mode

`mode.getMode()` reads `place` or `work`. `mode.setMode(mode, { reason })` updates `html[data-room-mode]` and emits when the mode changes. Use `place` for the entrance and room, and `work` for threads, ACP, and working surfaces. A Circle thread counts as work while it overlays the house. Core watches existing view visibility and focus within the embedded Steer desk. Mark a standalone work or terminal surface with `data-room-view="work"` and toggle its `hidden` attribute. The open tableau takes precedence during automatic detection. An explicit mode lasts until the detected tableau or working surface changes. The crossing lane owns the keyboard shortcut.

## Settings and regions

`settings.get(key)`, `set(key, value)`, `all()`, and `subscribe(fn)` read, update, snapshot, and subscribe to settings. `set` rejects invalid keys and values. A subscription receives the same detail as `settings:change` and returns an unsubscribe function. Settings persist under `agentRoom.settings.v1` and follow changes made in other room tabs when storage is available.

| Keys | Default and values |
| --- | --- |
| `sound`, `music`, `tourDone`, `skipEntrance` | `false`, booleans |
| `transitions` | `true`, boolean |
| `motion` | `system`, accepts `system`, `full`, `reduced` |
| `tourDismissedAt` | `null` or a nonnegative integer timestamp in epoch milliseconds |

Use `settings.reducedMotion()` before starting each animation, or observe `html[data-motion]` for live CSS and JavaScript updates. An OS preference change updates effective motion directly. `settings:change` tracks stored settings. Start audio only when the setting is enabled and `userHasInteracted()` confirms a trusted pointer or key press. Audio playback belongs to the lane.

`regions.list` provides stable `{ id, name, description, selector }` records. `regions.regionOf(el)` returns the nearest known region or `null`. Add `data-region="<id>"` to a new surface that represents an existing region, or use the selectors in [the region list](../src/ui/wave/core/regions.js).

Lane settings: core keys are fixed. A lane that needs its own persisted preference registers it once with `settings.define(key, fallback, check)` (camelCase name, a validator that accepts the fallback); it returns the saved value or the fallback, and afterwards `get`, `set`, `subscribe` and cross-tab sync work as for core keys. Examples: rooms defines `roomTime`, `liveWeather`, `weatherLat`, `weatherLon`; banners defines `osNotices`.

## Labs

The `labs` lane holds prototypes of new areas behind the `labs` setting (default `false`). `?labs=1` turns it on for one page without saving. Put a prototype in `src/ui/wave/labs/<id>.js` with its `<id>.css`, and add the id to `LAB_IDS` in `labs/index.js`. The file is imported only while labs is on, and calls `registerLab({ id, name, mount })` from `/ui/wave/labs/index.js`. `mount(ctx)` gets the wave context and may return a teardown function, which runs when labs turns off. The lane links the lab's stylesheet only while the lab is mounted. `labsOn()` reads the flag.
