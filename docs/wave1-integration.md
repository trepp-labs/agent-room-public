# Wave 1 integration

This page records how the wave 1 lanes behave together as one room, which problems appear only when they meet, and who owns each fix. The integration lane (`lane/w1-integration`) builds a local preview by merging every `origin/lane/w1-*` branch onto main in a scratch worktree. That merge is never pushed. This page and the glue in this branch are the only things that ship from it.

## How the preview was checked

- Three local merges, each clean with no conflicts. The findings table says which preview showed each problem.
  - **M14** `05fc17a`: 14 lanes at their PR heads of 17:50 PT.
  - **M16** `5bcbe37`: 16 lanes, after help and retro appeared.
  - **M18** `983860f`: this branch's first commit plus 18 lanes: banners `041daaf`, crossing `93ec0cb`, figures `24aa977`, help `d9a60e4`, icon `2dd8593`, layout `f25d406`, polish `a5531fd`, qa `7b30cfc`, retro `743a956`, rooms `cc8dfe6`, scene `55650c4`, seat `c84ea21`, settings `da56c11`, stage `2b7e7aa`, voice `570767b`, voice-followup `9dfe32e`, w0-followup `64da82a`, work `100cc57`. Later checks ran on M18 with this branch's current `index.html` and tests copied in.
- Node 24.23.0 runs the full suite with `CHROME` set to the Playwright Chromium headless shell 1148. Main was run the same way for the baseline.
- hp-spare ran at a load average of 25 to 105 on 8 cores throughout, because other lanes were shooting in parallel. Every failure in a merged run was therefore rerun alone and serially, then on the single lane's own branch. A failure that passes on every single lane is an integration bug. One that also fails on its own lane belongs to that lane.
- A probe outside the repo drives headless Chrome over DevTools on 127.0.0.1, with `--use-mock-keychain --password-store=basic`, and stops it by exact PID. It pins the Pacific clock and wraps `addEventListener`, media `play()`, `AudioBufferSourceNode.start()` and the wave bus. That records every global key listener, every sound start, every mode flip and every navigation request.
- It also measures sideways scroll, duplicate element ids, fixed layers and their `z-index`, header overlap, focus moves, and the old entrance's visibility frame by frame.
- Scenarios:
  - cold entrance
  - keys 1 to 9 at the entrance
  - Enter
  - backtick into work and back
  - thread, composer and Esc
  - Inbox
  - Steer focus
  - Settings, then Esc
  - Help
  - Cmd/Ctrl+K
  - a real Shelf add (banner)
  - artifact and circle doors
  - rapid backtick, then an artifact, then Back
  - phones at 390x844 and 360x740
  - reduced motion

## Findings

Severity: P1 breaks an existing test or shows the old UI the wave replaced. P2 is a wrong or dead control, a sound in work, or a visible overlap. P3 is minor, environment-only or a contract gap.

| # | Sev | Bug | Repro | Owner (lane, file) | Seen on | Status |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | P1 | The old entrance ("The room is sitting." and the seven chairs) shows for 1.4 to 5.7 s on every cold load before the stage paints. Core mounts lanes concurrently, but stage arrives at the end of its own serial import chain: app.js, then wave/core/mount.js, then boot.js, then stage/index.js, then stage/*.js, then figures/*.js. | Load `/#/` cold and poll `#tableau-title` and `html.ws-on`. On M14, 4 of 4 runs showed the old room for 1.4, 1.4, 2.9 and 4.0 s; on M16 under load, 2.5 to 5.7 s. | Integration: `src/ui/index.html` | M14, M16 | Fixed here. A boot guard hides the old room and title until the stage has rendered its world (`#tableau .ws-world`) and its stylesheet has loaded. Guard details: it arms on every load, so an early return to the entrance is covered too; it lifts at once when the manifest lists no stage; and if the stage never finishes (absent, slow, or a partial mount that sets `ws-on` and throws), a CSS animation delay brings the old room back after 8 s. The first screen runs no timer, which `test/morning-screen.test.js` requires. Browser regression: `test/wave-integration.test.js`. Stage (#264) could also set `ws-on` only after it renders. |
| 2 | P1 | Header overflow. Ten controls from five lanes share one `nowrap` row: brand, nav Room, crossing Work, house light, rooms sky, search, count, asks/health, settings gear and banners Today. It is 1 px wide at 1280 and 203 px wide at 1024 on a thread. This breaks `test/agent-cards.test.js:445` and `test/stay-layout.test.js:140`, which pass on every single lane. | `?entry=room#/` at 1280x900, `#/threads/x` at 1024x768, then `scrollWidth - innerWidth`. | Theme (polish #252), `src/ui/wave/theme/index.css` | M14 | Fixed by polish `e6ab86c`: one row from 1280, a 240 px search floor, and wrapping between 761 and 1279. This branch's interim header CSS is withdrawn, because it overrode that floor. On M18 the search is 362 px wide (231 px needed) at 1280, the header is one row at 1280 and 1600, and both tests pass. Browser regression in this branch. Main alone cuts the placeholder to 55 px at 1024; theme fixes that too. |
| 3 | P1 | `test/motion-audit.test.js:102` (an existing test) fails: the legacy flash, pop, mark and scene are `display:none` once banners is ready. | Run that test with CHROME on `lane/w1-banners` alone: `[true,false,false,false,false,true]`. | Banners #259, `src/ui/wave/banners/index.css:1` | M14, M16, M18 | Open. Keep the legacy nodes measurable, or ask Warren before changing the test. |
| 4 | P1 | `test/wave-nav.test.js:222` (polish's own test) fails once work is merged. The palette refuses to open while `html.tableau-open`, so Cmd/Ctrl+K over the entrance does nothing. Main had no such gate, and nav already layers Esc for a palette over the entrance. | Load the entrance and press Ctrl+K: no `dialog.palette[open]`. | Work #257, `src/ui/lane4-palette.js` `open()`, against polish #252 | M14, M16, M18 | Open: a decision between the two lanes. Recommend that work drops the `tableau-open` gate. |
| 5 | P1 | The Help corner is a 32 px target, not 44 px, at 1280 in place mode. Theme's global `:root :is(button, a.ghost, .pill, …, [role="button"], input:not(…)) { min-height: 32px }` outranks help's `.wave-help-btn { min-height: 44px }`. This breaks `test/wave-help.test.js:500` ("1280: 44px target"), which passes on `lane/w1-help` alone. | `?entry=room#/` at 1280x900: `.wave-help-btn` is 90.7 x 32 px. DevTools matched styles show theme's rule winning `min-height`. | Theme (polish #252), `src/ui/wave/theme/index.css`: wrap the global target rule in `:where()` so lane rules win | M16, M18 | Open |
| 6 | P2 | Help's first-visit tour is a modal that opens after the first interaction in place mode. It stays open when a hash move lands in work (Back, a link or a deep link), so the tour sits over a thread in work mode and holds the backtick key and Steer focus. | Fresh profile: enter the room, click once, wait for the tour, then go to `#/threads/x`. `dialog.wave-tour` is still open in work mode. | Help (`lane/w1-help`), `src/ui/wave/help/index.js` and `tour.js` | M16, M18 | Open |
| 7 | P2 | `test/wave-retro.test.js:375` ("focus moves into the receipt") fails 3 of 3 on M18 and passes on `lane/w1-retro` alone. When the piggy receipt opens cold on M18, focus does land in `dialog.wr-receipt`. So the cause is in the test's earlier steps under the merge (mode flips, the scene feed, the prop action). | Run that test serially on M18. | Retro (`lane/w1-retro`) to bisect against the merged lanes; integration can help | M18 | Open: cause not yet isolated (hp-spare's load stalled the traced run) |
| 8 | P2 | Two different "Today"s. Stage's clock and key 9 "Today" focus `morning-brief` on Home. Banners adds its own Today entry on the entrance (`.wave-today-entrance`). At 360x740 that entry overlapped the stage title by about 3 px (M14). | Entrance at 360x740, plus key 9 versus the Today entry. | Stage #264 (`areas.js`: area `today` should emit `today:open`) and banners #259 (drop the entrance entry when the stage has a Today door) | M14, M16; on M18 both still exist in code, overlap not re-measured | Open |
| 9 | P2 | Rooms' weather layers do not show at the entrance once the stage mounts. Rooms hosts its atmosphere, window glass and beams in the old tableau (`.tableau-room`, `.tableau-window`), which stage CSS hides. Only the sky chip is visible, so the entrance shows no rain. | `node scripts/wave-contrast.mjs` on M18: the "Weather layers visible" column lists only `room-sky` for the entrance at every hour. | Rooms (`src/ui/wave/rooms/weather-fx.js` `buildFx`, the `[data-room-atmosphere]` and `[data-room-window]` hosts) with stage #264 providing those hosts in the stage world | M18 | Open |
| 10 | P2 | `test/card-steer.test.js` "the uncertainty warning … fits its line box at 299 and 390" fails serially on M18 at 299 px. Main passes it. | Run that test serially on M18. | Not yet bisected; most likely theme (fonts or line height) | M18 | Open |
| 11 | P2 | `test/wave-crossing.test.js` "crossing frame callbacks while work is visible" counts 1 (wants 0) on M16 and M18. | Run that test serially on the merge. | Crossing #255, with whichever lane schedules a frame in work | M16, M18 | Open |
| 12 | P3 | Legacy `doorway.js` still runs. On each artifact or circle move it adds `#doorway` leaves and posts "The door is shut." Crossing removes both in a MutationObserver before paint: no frame shows them and no line stays in the transcript. | Click an artifact or circle row on Home and watch the mutations. | Integration, `src/ui/app.js` | M14 | Left as is. Retiring it at the source needs app.js edits that five existing tests pin (`bindDoorway(` order in circle-*, artifact-room). Follow-up. |
| 13 | P3 | The banners and scene contract: the scene snapshot has no `shelf` or `paper`, so banners' scene-derived "Shelf landed" and "Fight stopped" paths never fire. The shelf banner works through the legacy DOM node instead: one wave toast, the legacy flash suppressed, one chime. | Add a shelf page through the form; one `.wave-banner-title` appears. | Scene #253 and banners #259 | M14 | Open (works today by the legacy path) |
| 14 | P3 | `test/wave-work.test.js:114` cannot start Chrome on non-root Linux: `scripts/work-perf.mjs` adds `--no-sandbox` only for root, and Ubuntu 24's AppArmor needs it. It fails on `lane/w1-work` alone with both local Chrome builds. CI has no Chrome, and the Mac is unaffected. | Run the test on hp-spare with CHROME. | Work #257, `scripts/work-perf.mjs:320` | M14, M18 | Open (environment only) |
| 15 | P3 | `test/wave-settings.test.js` "the Settings dialog traps focus…" and "a real tap on the gear…" fail on M18. They also fail on `lane/w1-settings` alone at `da56c11` on hp-spare. | Run that file serially on the settings lane. | Settings (`lane/w1-settings`) | M18 and the lane alone | Open: not an integration bug (lane or hp-spare environment) |
| 16 | P3 | Cmd/Ctrl+K in app.js matched `event.key`, against the wave key rule. | Code read. | Integration, `src/ui/app.js` | main | Fixed here: `event.code === 'KeyK'`. The browser regression fails on the old line and passes on the new one. |
| 17 | P2 | Placeholder text sits under 4.5:1 on painted pixels: `#q` "Search projects and threads", `#target` "e.g. agent-room" and `#local-notice-line`. This is pre-existing: main paints them at 3.22 to 3.26:1, and M18 at 3.86 to 3.93:1 on theme's darker field. Main also paints Board status messages at 4.25 to 4.43:1 and "+ New chat" and Send at 4.4 to 4.45:1. M18 clears those. | `node scripts/wave-contrast.mjs` on main and on M18. | Theme (polish #252): set `::placeholder` to `#c8c6d0` (checklist item 1) | main, M18 | Open (pre-existing) |
| 18 | P3 | The shelf banner "Shelf landed." wears the Architect's "AR" avatar and an unrelated figure image, so it credits a seat with an event no seat made (checklist item 8). | Add a shelf page through the form at 1600x1000; see `1600x1000-0900-banner.jpg`. | Banners #259 | M18 | Open |

Resolved by lane updates and no longer seen on M18:

- Crossing treated `#/inbox` as place and played the arrival sound while the mode flipped to work (M14). Crossing `93ec0cb` counts Inbox as work (`isWorkHash`), and the probe records no sound start.
- Two sound starts per crossing home, about 28 ms apart (M14). On M18 the probe records no sound start in either crossing with Sound on. That covers this probe only, and crossing's own tests own the cue.
- The stage world scrolled the entrance 33 px sideways at 1280 (M14). On M18 it scrolls 0 px.
- Header order depended on mount order, with the settings gear and Today button swapping (M14). On M18 Today has left the header.
- The Architect mini avatar "AR" painted at 3.5:1 in Home, threads and ACP (M16). `inkFor()` in `src/agents/registry.js` picks black or white at no less than 4.5:1 against the seat color, and main does not show it. On M18 the contrast run finds no avatar under 4.5.
- No Help existed before the help lane, so "8 Help", "Open help" and "Take the tour" had no listener (M14). M16 and M18 open the Help panel.

Fixed here after the integration preview (Dec 5, round 2): while the stage loaded, the entrance painted the legacy lamp and hearth glows (maroon `rgba(120, 48, 28)` from `tableau.css:13`, and again from the theme's `#tableau` rule), which the mounted stage then replaced with its flat `#101216`. The boot guard now paints that backdrop until the stage mounts, at every house hour (a `[data-tableau-phase]` twin outranks the per-phase rules). Regression: `test/wave-integration.test.js`, with `boot.js` held at 09:00, 14:00, 17:30 and 22:00.

A regression this branch caused and fixed before pushing: the first boot guard used an 8 s `setTimeout`, and `test/morning-screen.test.js` (two tests) forbids any timer on the first screen. The guard now hands that fallback to CSS.

Checked and clean:

- Element ids are unique across lanes: every id a lane creates is lane-prefixed, and the DOM after boot has no duplicates.
- Enter's accessible name is "Enter the room".
- Opening an artifact or circle raises no wave toast on top of the crossing veil.
- Settings Esc closes only the dialog and returns focus to the gear.
- A rapid backtick, then an artifact, then Back ends in a consistent mode for the hash, with no sound.
- Phones at 390x844 and 360x740: every name shows in full, nothing scrolls sideways, and the composer and Send stay clear.
- The shelf banner shows once, with one chime and no legacy duplicate.

## Contrast on M18

`node scripts/wave-contrast.mjs` on M18 at 1280x900, with rain pinned. Every line under 4.5:1 is a pre-existing placeholder (finding 17). The entrance clears 7.8:1 at every hour. Only the sky chip of Rooms' weather layers shows at the entrance (finding 9).

Painted-pixel text contrast, 1280x900, sky rain pinned, minimum 4.5:1.
Self-check line (#202020 on #252525): 1.06, caught.

| Hour | View | Sky attribute | Weather layers visible | Lines | Lowest | Under | Not painted | Worst lines |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 09:00 | entrance | rain | room-sky | 50 | 7.85 | 0 | 0 | none |
| 09:00 | home | rain | room-sky | 121 | 3.87 | 3 | 0 | #local-notice-line::placeholder "One line. It stays on th" 3.87 (#756e68 on #0c0d10); #q::placeholder "Search projects and thre" 3.89 (#717158 on #0c0d10); #target::placeholder "e.g. agent-room" 3.91 (#6b7171 on #0c0d10) |
| 09:00 | thread | rain (work) | n/a (work) | 95 | 3.87 | 2 | 0 | #local-notice-line::placeholder "One line. It stays on th" 3.87 (#756e68 on #0c0d10); #target::placeholder "e.g. agent-room" 3.91 (#6b7171 on #0c0d10) |
| 09:00 | acp | rain (work) | n/a (work) | 111 | 3.87 | 2 | 0 | #local-notice-line::placeholder "One line. It stays on th" 3.87 (#756e68 on #0c0d10); #target::placeholder "e.g. agent-room" 3.91 (#6b7171 on #0c0d10) |
| 14:00 | entrance | rain | room-sky | 50 | 8.16 | 0 | 0 | none |
| 14:00 | home | rain | room-sky | 122 | 3.86 | 3 | 0 | #q::placeholder "Search projects and thre" 3.86 (#677171 on #0c0d10); #local-notice-line::placeholder "One line. It stays on th" 3.87 (#756e68 on #0c0d10); #target::placeholder "e.g. agent-room" 3.91 (#6b7171 on #0c0d10) |
| 14:00 | thread | rain (work) | n/a (work) | 96 | 3.87 | 2 | 0 | #local-notice-line::placeholder "One line. It stays on th" 3.87 (#756e68 on #0c0d10); #target::placeholder "e.g. agent-room" 3.91 (#6b7171 on #0c0d10) |
| 14:00 | acp | rain (work) | n/a (work) | 111 | 3.87 | 2 | 0 | #local-notice-line::placeholder "One line. It stays on th" 3.87 (#756e68 on #0c0d10); #target::placeholder "e.g. agent-room" 3.91 (#6b7171 on #0c0d10) |
| 17:30 | entrance | rain | room-sky | 50 | 8.39 | 0 | 0 | none |
| 17:30 | home | rain | room-sky | 122 | 3.87 | 3 | 0 | #local-notice-line::placeholder "One line. It stays on th" 3.87 (#756e68 on #0c0d10); #target::placeholder "e.g. agent-room" 3.91 (#6b7171 on #0c0d10); #q::placeholder "Search projects and thre" 3.92 (#6e716b on #0c0d10) |
| 17:30 | thread | rain (work) | n/a (work) | 96 | 3.87 | 2 | 0 | #local-notice-line::placeholder "One line. It stays on th" 3.87 (#756e68 on #0c0d10); #target::placeholder "e.g. agent-room" 3.91 (#6b7171 on #0c0d10) |
| 17:30 | acp | rain (work) | n/a (work) | 111 | 3.87 | 2 | 0 | #local-notice-line::placeholder "One line. It stays on th" 3.87 (#756e68 on #0c0d10); #target::placeholder "e.g. agent-room" 3.91 (#6b7171 on #0c0d10) |
| 22:00 | entrance | rain | room-sky | 50 | 8.39 | 0 | 0 | none |
| 22:00 | home | rain | room-sky | 121 | 3.89 | 3 | 0 | #local-notice-line::placeholder "One line. It stays on th" 3.89 (#756e68 on #0b0c0f); #q::placeholder "Search projects and thre" 3.91 (#717158 on #0b0c0f); #target::placeholder "e.g. agent-room" 3.93 (#6b7171 on #0b0c0f) |
| 22:00 | thread | rain (work) | n/a (work) | 95 | 3.87 | 2 | 0 | #local-notice-line::placeholder "One line. It stays on th" 3.87 (#756e68 on #0c0d10); #target::placeholder "e.g. agent-room" 3.91 (#6b7171 on #0c0d10) |
| 22:00 | acp | rain (work) | n/a (work) | 110 | 3.87 | 2 | 0 | #local-notice-line::placeholder "One line. It stays on th" 3.87 (#756e68 on #0c0d10); #target::placeholder "e.g. agent-room" 3.91 (#6b7171 on #0c0d10) |

## Contract asks (W0 core, `lane/w1-w0-followup`)

Lanes asked for these in their PR bodies. All of them are W0 core files, which no other lane may edit:

- `core/settings.js` keys:
  - `crossingKey` (crossing, WCAG 2.1.4)
  - `osNotices` (banners)
  - `roomTime`, `liveWeather`, `weatherLat` and `weatherLon` (rooms)
  - `theme`, `density`, `fontUi`, `fontMono`, `fontSize`, `voices` and `names` (settings)
  - `layoutSections` (layout; W0 keys match `/^[a-z][A-Za-z0-9]*$/`)
  - `tourOfferedAt` (help)
- `ctx.scene` (or `scene.latest()` on `window.__agentRoomWave`), asked for by stage, rooms and banners.
- The `figures:ready` typedef in `core/bus.js`.

## Follow-ups that need someone else

- `src/ui/cockpit-tokens.css` is left alone while #250's tokens settle. Theme (polish) owns `--wave-z-*` in `src/ui/wave/theme/index.css`. Crossing's fallback `var(--wave-z-crossing, 60)` disagrees with the token (50) and with help (60). Align the fallback, or move the layer tokens to cockpit-tokens once adopted.
- Retiring the old tableau markup in index.html (the `.tableau-room` chairs, `#tableau-described`) needs Warren's yes: `test/tableau.test.js` pins the seven chairs and "The room is sitting.". The boot guard hides them in the meantime.
- An early `<link>` to `/ui/wave/theme/index.css` in index.html (polish's ask) waits until theme is on main, so the link never 404s.
- Icon first paint (a static favicon link in index.html) needs Warren's yes: `test/logo-mark.test.js` pins `/favicon.svg`.
- `server.js` and `routes.js`: banners asks for the morning brief cache in the extra-route context. Those files are outside this lane's grant.

## Tools in this branch

- `test/wave-integration.test.js` checks:
  - boot.js mounts every lane folder in contract order
  - every file a lane ships is served with its media type
  - element ids created by lanes never collide with each other or with index.html
  - with `CHROME` set: each lane in turn throws on mount, and every other lane still mounts, with no duplicate ids after a healthy boot
- `test/wave-integration.test.js` also holds browser regressions for this branch's fixes:
  - the boot guard: no frame paints the old entrance before the stage, and the old room returns after a partial stage mount or without a stage
  - the header: no sideways scroll at 1024, 1280 and 1600, plus one row and a whole search placeholder from 1280
  - Cmd/Ctrl+K by key position on a non-Latin layout
- `scripts/wave-contrast.mjs` measures text contrast on painted pixels at 9:00, 14:00, 17:30 and 22:00 PT, with the room's metaphor sky pinned (rain by default) through DevTools: it answers `/api/room-weather` and rewrites the weather inside `/api/room-scene`, the two places Rooms reads it from. There is no outside network and no Board call. Each line is measured by comparing a capture with its glyphs against the same frame without them, pixel by pixel. A third capture masks motion. A line with almost no glyph pixels is scored from its declared color unless it is covered. A self-check line must fail first. It writes `contrast.md`, `contrast.json` and one screenshot per view and hour, and `--strict` also fails on missing coverage or a sky that never painted.
