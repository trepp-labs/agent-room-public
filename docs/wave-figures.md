# Wave figures

The seat figures and mini portraits every wave lane draws with. Source: `src/ui/wave/figures/`.

## Import the API

```js
import { figure, portrait, seats } from '/ui/wave/figures/figures.js';
```

`figures.js` is the API. It works whenever your lane loads, before or after the figures lane mounts. The browser caches the module, and the first call puts the shared sprite into the page. The figures mount also emits `figures:ready` `{ figure, portrait, seats, presence, setActive }` on `ctx.bus`. The bus has no replay, so only lanes that were already listening receive it. `window.__agentRoomWave` is frozen and carries no figures API.

## Draw

- `figure(seatId, { pose, size, label, active, still, seat })` returns an `<svg>`.
  - `pose`: one of `standing`, `working-at-desk`, `walking`, `leaning-in`, `seated-circle`, `pointing`, `dozing`. Any other value draws `standing`.
  - `size`: the rendered height in px. The width is half the height.
  - `still`: turns off idle motion for this figure only.
  - `active`: paints the seat's presence signature. You can also toggle it later with `setActive(svg, on)`.
- `portrait(seatId, { size, label, seat })` returns a round icon.
  - `size`: 16, 20, 24, 32 or 48. Sizes 16 and 20 use a simpler drawing.
  - A 1 px dark keyline sits outside the ring. The ring holds 3:1 against the keyline in every hour, and against the cockpit, the study and the morning panels.
- `seats` lists the seven seats as `{ id, name, initials, color }`, in `config/agents.yaml` order.
- An unknown `seatId` draws a grey figure with the seat's initials.
  - A seat added to the registry can pass `seat: { color, initials, name }`.
  - `color` must be a `#rrggbb` hex value.
  - If that colour would fail 3:1 contrast, the kit lightens the ring until it passes.

## Names and labels

Put the seat's name in HTML next to the art and keep the default `label: false`; the art is then hidden from assistive tech. Use `label: true` (the seat name) or a label string only when the art stands alone. When a portrait opens something, the button or link around it carries the accessible name.

## Motion

- The figure plays idle sway and blink in place mode only.
- Animate your outer wrappers with `transform` and `opacity`. To face a circle's centre, flip the wrapper with `scaleX(-1)`.
- Motion stops under any of these:
  - `html[data-motion="reduced"]`
  - work mode, `html[data-room-mode="work"]`
  - a figure built with `still`
- An explicit **Full** in Settings keeps motion running even when the OS asks for reduced motion.

## Presence

The signatures live as data in `PRESENCE` (and `presenceOf(seatId)`). A signature appears only on an active figure. All presence motion is opacity or transform, so reduced motion and work mode keep a static glow.

| Seat | Voice | Presence |
| --- | --- | --- |
| Architect | Rishi | Purple lamp glow that breathes |
| Scout | Moira | Rose, coral and orchid glow layers that cross-fade |
| Floor Steward | Karen | Completely still while active |
| dr eggbot | Tessa | Slow cyan glow pulse |
| ChatGPT Dot | Samantha | Drawn small and low; floats |
| Claude Hub | none listed | Steady glow |
| TOP DAWG | none listed | Steady glow; drawn larger, with a tall chair |

`nameWeight` is the font weight the stage uses for the seat's HTML nameplate while that seat is active.
