# App icon

Three hand-authored options for the Agent Room app icon, one chosen as the default. Each is a single SVG on Apple's macOS grid: a 1024 px canvas, an 824 px continuous-corner squircle inset 100 px, a soft drop shadow beneath it, a gunmetal body (the W1-POLISH surface tokens `#101216` to `#2e323a`), a faint top light and one warm accent. `test/wave-icon.test.js` enforces the accent rule: every paint is lowercase 6-digit hex, `none` or `url(#id)` (no colour in CSS), and every colour outside a listed set of gunmetal greys and one cream must fall within a 30 degree arc of hue. No text, no fonts, no raster inside, no external reference.

Compare the 128 px renders for [doorway](../assets/icons/doorway/png/icon-128.png), [table](../assets/icons/table/png/icon-128.png), and [mark](../assets/icons/mark/png/icon-128.png). The full rebuild below generates a contact sheet across sizes.

## The options

| Option | What it shows | At 16 px | At 1024 px |
| --- | --- | --- | --- |
| **doorway** (default) | The study's arched doorway at dusk: warm lamplight inside, a jamb with depth, light spilling across the threshold onto a dark floor. | One amber arch on graphite. Reads at once. | A real room through a real door: frame, jamb shadow, back-wall line, floor spill. |
| **table** | The round table from above, five chairs drawn in with warm-lit seats, a lamp's pool on the table top. | Five amber points round a grey disc. It holds up, but it is the weakest of the three when small. | Calm and architectural; the chairs carry the "circle" idea without glowing dots. |
| **mark** | The existing logo mark (`src/ui/logo-mark.svg`): its arch, three seat dots and base bar, kept in the brand red as the one accent, with neutral cream seats, a shallow bevel and a faint red glow inside the arch. | A red arch. The small drawing spaces the dots apart, so they stay separate at 32 px; at 16 px they become specks. | Faithful to the mark's geometry, with depth. The logo's gold and green seat colours are dropped to keep one accent. |

**Recommended default: doorway.** It is the strongest silhouette at 16 px, it is the room itself rather than a symbol for it, and its single amber accent sits naturally beside the gunmetal theme. The mark is the safe alternative if continuity with the flat logo's shape matters more than atmosphere.

## How small sizes stay legible

Each SVG hints itself. A `<style>` block inside the SVG uses media queries on the icon's own viewport:

- at 64 px and below, everything with `class="fine"` (thin rims, soft glows, the drop shadow) is hidden;
- at 32 px and below, the `class="large"` geometry is swapped for a bolder `class="small"` drawing (for the doorway: a wider arch, no frame, a simpler floor; for the mark: the dots spaced further apart).

The small group also carries `display="none"`, so a renderer that ignores CSS draws the large art only. Browsers apply the same queries when an SVG is used as an image.

## Files

| Path | What it is |
| --- | --- |
| `assets/icons/<option>/icon.svg` | The source. Edit this. |
| `assets/icons/<option>/png/icon-<n>.png` | 16, 32, 64, 128, 256, 512 and 1024 px renders on the macOS grid. |
| `assets/icons/<option>/png/icon-<n>@2x.png` | 16, 32, 128, 256 and 512 pt at 2x (the iconset sizes). |
| `assets/icons/<option>/icon.icns` | The macOS icon container. |
| `assets/icons/<option>/rendered-from.sha256` | The SHA-256 of the SVG the PNGs were last rendered from. |
| `assets/icons/<option>/web/` | `favicon-16/32/64.png` (cropped to the squircle, transparent corners, no shadow) and `apple-touch-icon.png` (180 px, full bleed; iOS applies its own mask). |
| `assets/icons/default/` | Byte copies of the recommended option, with `OPTION` naming it. |
| `src/ui/wave/icon/` | The default's web files, served at `/ui/wave/icon/<file>`, and `index.js`, which points the page's tab icon and home-screen icon at them. |

The `.icns` holds a table of contents, then `ic04` and `ic05` (16 and 32 px as `ARGB` with RLE planes, the format iconutil writes for those slots) and PNG data in `ic11`, `ic12`, `ic07`, `ic13`, `ic08`, `ic14`, `ic09` and `ic10` (32 to 1024 px). Every length is big-endian and includes its own 8-byte header.

## Rebuilding

```sh
node scripts/build-icons.mjs          # full rebuild: render, pack, copy the default, redraw the contact sheet
node scripts/build-icons.mjs --check  # artifact consistency, no browser
```

A full rebuild needs Node 22 or later (for the built-in WebSocket) and Chrome or Chromium, found through `$CHROME`, the usual install paths, or the Playwright cache. Chrome runs on 127.0.0.1 with a throwaway profile and `--use-mock-keychain --password-store=basic`, and is stopped by its exact PID.

`--check` confirms that every PNG is present at its size, that every `.icns` re-packs byte for byte from its PNGs, and that each option's PNGs were rendered from its current `icon.svg` (`rendered-from.sha256`). It also confirms that `assets/icons/default` and `src/ui/wave/icon` match the recommended option. It does not re-render, so it cannot judge the pixels; the contact sheet is for that.

On a Mac without Chrome, `--sips` renders the macOS PNGs and `.icns` with `sips`. It draws the large art at every size, makes no web tiles or contact sheet, and leaves `--check` failing until a Chrome rebuild. It has not been run in CI.

To change the default, set `DEFAULT_OPTION` in `scripts/build-icons.mjs` and rebuild. `test/wave-icon.test.js` checks the result.

## Integration asks

- **macOS app bundle.** This repo has no native app config. Whoever owns the macOS wrapper should copy `assets/icons/default/icon.icns` into the bundle as `Contents/Resources/AppIcon.icns` and set `CFBundleIconFile` to `AppIcon` in its `Info.plist`. Then check it in Finder list view, Get Info and the Dock at 1x and 2x.
- **First paint in the browser.** `src/ui/wave/icon/index.js` retargets the page's one `rel=icon` link after the wave boot, so a cold load can show the old `/favicon.svg` for a moment, and the sign-in page has no wave mount. If the icon must be right from the first byte, the owner of `src/ui/index.html` and `src/ui/sign-in.html` can point the existing link at `/ui/wave/icon/favicon-32.png` and add `<link rel="apple-touch-icon" sizes="180x180" href="/ui/wave/icon/apple-touch-icon.png">`. `test/logo-mark.test.js` currently pins that link to `/favicon.svg`, so the same change needs Warren's yes on that test.
