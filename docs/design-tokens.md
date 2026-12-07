# Design tokens: type scale and motion

The room's lane stylesheets each picked their own font sizes, line heights, durations and easings. The tokens below are the one vocabulary for new work. They live at the end of [src/ui/cockpit-tokens.css](../src/ui/cockpit-tokens.css), next to the color tokens.

## Rules for new CSS

1. Pick a size from the scale. Do not write a new pixel value. If nothing fits, the design is wrong or the scale needs a step; raise it, do not invent a number.
2. Write tokens with the old value as fallback: `font-size: var(--fs-xs, 12px)`. The fallback keeps a page that does not load `cockpit-tokens.css` looking the same.
3. Text Warren reads is never below `--fs-xs` (12px). `--fs-deco` (11px) is for glyphs and ornaments only (an arrow, a tick), never for words.
4. Use the line height that pairs with the size (`--fs-md` with `--lh-md`).
5. Use `--dur-*` and `--ease-*` for transitions and one-shot animations. Never put a `--dur-*` token on an `infinite` animation (see reduced motion below).
6. Do not redefine any `--fs-*`, `--lh-*`, `--dur-*` or `--ease-*` token outside `cockpit-tokens.css`. A test enforces this.

## Type scale

Sizes are in rem. The room root is pinned at 13.5px (`font: 13.5px/1.45` on `:root` in app.css), so 1rem is 13.5px here, not 16px. Each step is written as `calc(<px>rem / 13.5)`, which is exactly the old pixel size today. Page zoom scales it like any size. The browser's text-size setting does not reach the room yet, because the root itself is in px. When a later change moves that root to a percentage (84.375% is 13.5px at the default 16px), every token follows with no other edit. A test checks that the root is still 13.5px, so a root change fails that test, and the root and this scale get updated together.

| Token | Value | Line height | Use |
|---|---|---|---|
| `--fs-deco` | calc(11rem / 13.5) = 11px | none | Decoration only: glyphs, arrows, ornaments |
| `--fs-xs` | calc(12rem / 13.5) = 12px | `--lh-xs` 1.45 | Labels, meta, chips, timestamps, monospace logs |
| `--fs-sm` | calc(13rem / 13.5) = 13px | `--lh-sm` 1.5 | Secondary text, names, buttons, code blocks |
| `--fs-md` | calc(15rem / 13.5) = 15px | `--lh-md` 1.65 | Reading text: messages, bodies |
| `--fs-lg` | calc(17rem / 13.5) = 17px | `--lh-lg` 1.3 | View headings |
| `--fs-xl` | calc(18rem / 13.5) = 18px | `--lh-xl` 1.3 | Page and panel titles |

The steps come from the sizes already in use: 12, 13, 15, 17 and 18px cover most text the room shows. No spacing tokens yet: the lane files do not share a spacing rhythm clear enough to name.

## Motion

| Token | Value | Use |
|---|---|---|
| `--dur-fast` | 180ms | Hover, press, small state flips (the tableau's hover lift) |
| `--dur-base` | 480ms | A seat settling, a panel easing in (seat-rest) |
| `--dur-slow` | 780ms | Doors and room-to-room moves (doorway, transition frames) |
| `--ease-out` | `ease-out` | Things arriving |
| `--ease-in-out` | `ease-in-out` | Things that move and stop, pulses |
| `--motion-play` | `running` | Helper for loops, see below |

The easings are the CSS keywords the room already uses, so adoption changes nothing. Retuning them later is one edit.

## Reduced motion

**Status (2026-12-05): defined ahead of adoption.** No shipped selector reads `--dur-*` or `--motion-play` yet. The per-file `prefers-reduced-motion` rules are still what happens in the room today, and this change leaves every one of them as it was. The root rule below takes effect only for a selector that adopts the tokens.

The rule, in `cockpit-tokens.css`:

```css
@media (prefers-reduced-motion: reduce) {
  :root { --dur-fast: 0.01ms; --dur-base: 0.01ms; --dur-slow: 0.01ms; --motion-play: paused; }
}
```

How it is meant to be used once a selector adopts the tokens:

- A transition or one-shot animation on `--dur-*` will finish at once under reduced motion and still fire `transitionend` and `animationend`, so code waiting on them keeps working. A file that moves to the tokens can then drop its own media query.
- A loop (`infinite`, or any repeating pulse) must not use `--dur-*`: a 0.01ms infinite loop would strobe. Give the loop the helper instead: `animation-play-state: var(--motion-play, running);`. Under reduced motion the loop holds still on its first frame.
- Until a file adopts the tokens, its own `prefers-reduced-motion` block stays and is the live behavior.

### Why nothing reads it yet

Every motion in the adopted files is one of two kinds:

- **A loop**: the acp running pulse and the lane9 skeleton shimmer, both 1.4s. A loop must not take a `--dur-*` token.
- **A one-shot whose duration matches no step**: seat-presence 0.7s.

Each one stops under reduced motion through its own per-file rule. Outside the adopted files, seat-rest (480ms), the tableau hover (180ms) and the doors (780ms) also carry their own `transition: none` or `animation: none`.

What was checked in Chrome, with `prefers-reduced-motion: reduce` emulated on the shipped room page:

- An element injected by the test, transitioning on `--dur-fast`, drops from 0.18s to 1e-05s and still fires `transitionend`.
- An injected one-shot on `--dur-base` still fires `animationend`. `aria-pressed` set by the end handler lands, and focus stays on the probe.
- An injected loop on `--motion-play` reads `paused`.
- No shipped selector was involved in that probe. With the branch stylesheets swapped in, every shipped view keeps identical computed styles under reduce, which is expected, since none reads the tokens.

### Follow-up: adoption

Adopting the motion tokens is left to wave INTEGRATION and later lanes. seat-rest.css is the closest fit: its `transition: translate var(--seat-rest, 480ms) ease-out` equals `--dur-base` and `--ease-out`. Moving it onto the tokens means dropping its own reduced-motion block in the same change, and checking the visible result.

## Adoption (lane C3-D13, 2026-12-05)

Adopted with no visual change, proven by computed styles and a pixel diff (see the PR): `now-strip.css`, `conversation-space.css`, `lane9-inbox.css`, `mcp-flow.css`, `lane7-replay-strip.css`, `acp.css`, `seat-presence.css`.

`office-strip.css` was in scope but has no value on the scale, so it is unchanged.

### Off-scale values left as they are

Each needs a visual decision, which is outside a no-visual-change lane.

| File | Value | Where | Why it stays |
|---|---|---|---|
| conversation-space.css | 15px / 1.65, 13px | message text (`.msg p:not(.tell)`), sender name (`.msg header b`) | On the scale (`--fs-md`/`--lh-md`, `--fs-sm`), but `test/conversation-space.test.js` pins the literal text, and existing tests are not changed in this lane. Adopt when Warren okays a change to that test |
| conversation-space.css | 11px | message header time, quiet badge, voice control | Read text below the 12px floor (and pinned by the same test); a visual lane should lift it to `--fs-xs` |
| conversation-space.css | 0.875em | code snippet and literal | Relative to the message size on purpose |
| lane9-inbox.css | line-height 1.4 | 12px list text | `--lh-xs` is 1.45; moving it shifts rows by a fraction of a pixel |
| lane9-inbox.css | 1.4s | skeleton shimmer, 3 passes | A loop period, not a transition; already only runs with no-preference |
| mcp-flow.css | 10px, 11px | flow labels, via, read-only, state, banner | Read text below the floor; needs lifting to `--fs-xs` |
| acp.css | 14px | run state line | Between `--fs-sm` and `--fs-md` |
| acp.css | 12.5px | run time, who, thought, links, nest label | Between `--fs-xs` and `--fs-sm` |
| acp.css | 10.5px, 11px | uppercase kind, priority, who, sub labels | Read text below the floor |
| acp.css | 1.4s | running pulse (infinite) | A loop; it keeps its own reduced-motion stop |
| office-strip.css | 9px, 10px, 11px, 14px; line heights 1, 1.2, 1.25, 14px | the office strip and flow avatars | No value on the scale; the 9 to 11px words are below the floor |
| seat-presence.css | 11px | seat voice name (`[data-voice]::after`) | Read text below the 12px floor; a visual lane should lift it to `--fs-xs` |
| seat-presence.css | 8px | initials in a small seat disc (`.mini`) | Sized to the 16px disc, not the scale |
| seat-presence.css | 0.7s | one-shot seat lean, drift, stamp | Between `--dur-base` and `--dur-slow`; the file keeps its own reduced-motion stop |

## Audit

`node scripts/token-audit.mjs` counts the distinct font-size, line-height, duration, delay and easing literals across `src/ui/*.css` (in a `transition`/`animation` shorthand layer the first time is the duration, the second the delay), and how many outer `var()` references there are (a `var()` nested inside a fallback is not counted). `--json` prints every value with its count. `--dir <path>` audits another checkout, for a before and after.
