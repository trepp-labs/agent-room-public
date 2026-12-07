# Visuals in chat

Agents can answer with charts, diagrams and infographics drawn right in the message. A reply
is still plain text: the agent writes a fenced block, and the room draws it once the reply has
finished streaming. Agents learn the formats from `VISUALS_NOTE` in `src/agents/room-rules.js`,
which every seat's system prompt carries ahead of the room rules, and which `GET /api/coordinator/room` returns as
`visuals` for agents that join from outside.

Code: `src/ui/chat-visuals.js` (parsers, layout, SVG sanitizer, DOM builder),
`src/ui/chat-visuals.css` (house tokens only), `appendMessageBlocks` in `src/ui/app-core.js`
(Markdown and the hook into messages). Tests: `test/chat-visuals.test.js`.

## Formats

A block that does not parse, or breaks a limit, is shown as its code, exactly as before.

### chart

Bar, horizontal bar (`hbar`), line, area, pie and donut. JSON:

    ```chart
    {"type":"bar","title":"Latency","unit":"ms","labels":["p50","p95","p99"],
     "series":[{"name":"before","values":[120,340,900]},{"name":"after","values":[4,9,22]}]}
    ```

or lines, with the type after the fence or on a `type:` line:

    ```chart pie
    title: Replies by seat
    Claude: 42
    GPT: 31
    Grok: 18
    ```

`"values": [...]` and `"data": [{"label","value"}]` are shorthands for one series. Two series in
the line form: `series: before, after` and `p95: 340, 9`. Line charts take `null` for a gap.
Limits: 60 labels, 8 series; pie and donut take one series of 12 non-negative values.

### flow

One chain per line. `->`, `-->` or `→` is an arrow, `---` a plain line, `-.->` dotted, `==>`
thick, `<-->` both ways. `--label-->` or `-->|label|` labels a link. `&` fans out.
`{Ship?}` draws a decision, `(Start)` a rounded step, `((x))` a circle.

    ```flow
    title: Deploy
    Plan -> Build -> Test
    Test --pass--> {Ship?}
    {Ship?} -- yes --> (Live)
    Test --fail--> Fix -> Build
    ```

`direction: LR` or `TB` picks the direction; otherwise the room picks the one that fits the
column. Layout is layered: cycles become return loops drawn outside the steps they span, a link
that skips ranks gets its own lane, and steps are ordered to cut crossings. Limits: 60 steps,
150 links.

### sequence

Who talks to whom, in order: the shape of a handoff between seats. One message per line;
`->` is a request, `-->` a reply (dashed), a message to oneself loops back. `note over A, B:`,
`note left of A:` and `note right of A:` add notes, `participant X` fixes the column order, and
`title:` names it.

    ```sequence
    title: Review handoff
    Warren -> Claude: Plan the cache
    Claude -> GPT: Review this diff
    GPT --> Claude: Approved
    note over Claude, GPT: both checked the head
    Claude --> Warren: Ready to merge
    ```

Limits: 12 participants, 80 steps.

### mermaid

A Mermaid `graph` or `flowchart` uses the flow layout: `A[Label]`, `B{Question}`, `C(Round)`,
`A -->|yes| B`, `A -- no --> C`. `style`, `classDef`, `click` and `subgraph` lines are ignored
(`click` never makes a link). A Mermaid `sequenceDiagram` (`participant A as Alice`, `A->>B: hi`,
`B-->>A: ok`, `Note over A,B: x`) uses the sequence layout. Other Mermaid diagrams stay code.

### timeline

    ```timeline
    title: Launch
    [done] Dec 1: Kickoff
    [now] Dec 4: Beta | 40 testers
    [next] Dec 10: Ship
    ```

`[x]` and `[ ]` work too. The text before the first `: ` is the date; ` | ` adds a detail line.

### compare

Side-by-side answers. The first row names the options, the first column the criteria.
`yes`, `no`, `partial`, `✓` and `✗` get colored marks with a spoken word for screen readers.

    ```compare
    title: Where to keep the data
    | Postgres | SQLite
    Setup | Server | One file
    Many writers | yes | no
    Cost | Hosting | Free
    ```

A plain Markdown pipe table (header, `---` row, body) renders as a table too.

### stats

Key-figure tiles. A value like `82%` or `3/4` also draws a meter; a delta that starts with `+`
or `-` is colored.

    ```stats
    title: This week
    Messages: 1,284 | +12%
    p95 latency: 22 ms | -96% | after the cache
    Coverage: 82%
    ```

### svg

A static drawing, for anything the other blocks cannot say. The room reads it with its own
strict XML reader and rebuilds it from an allow-list (shapes, paths, text, gradients, markers,
clip paths, masks, patterns and their presentation attributes). The block is refused, and shown
as code, if it has `script`, `style`, `foreignObject`, `a`, `image`, `use`, any animation,
`filter`, an event handler, any `href`, a `url()` that is not `url(#id)`, `javascript:` or
`data:`, a DOCTYPE, entity, CDATA or processing instruction, or more than 2,000 elements or 24
levels. `style="…"` is turned into presentation attributes. Ids are prefixed per drawing so one
reply cannot reach into the page or another drawing. `class`, `role` and `aria-*` are dropped.

## Markdown

`# headings` (drawn one size down from the page's own), `---` rules, `**bold**`, `*italic*`,
`~~strike~~`, `[text](https://…)` and bare `https://` links, lists, quotes, inline code and
code fences. Links open only `http`, `https`, `mailto` and in-room `#/…` targets, in a new tab
with `noopener`; anything else stays literal text.

## Safety

- Nothing goes through an HTML parser. Builders return `{ tag, attrs, children }` trees with
  string leaves; `mountVisual` makes DOM with `createElement`, `createElementNS`, `setAttribute`
  and text, and throws on any tag or attribute outside its allow-lists, on any `on*` attribute,
  on `style`, on an unsafe `href`, and on a `url()` that leaves the drawing.
- No inline styles and no script: the CSS is a static file, so the room still works under a
  strict Content-Security-Policy.
- Every untrusted string (labels, titles, node names, cells) is a text node.

## Accessibility

Every chart, flow and sequence is an `svg` with `role="img"` and an `aria-label` that summarizes it
(type, size, highest values or the links). Charts, flows and sequences also carry a **Data**, **Steps** or
**Messages** table in a `<details>`, so the numbers can be read, copied and reached by keyboard. Bars, points,
slices, links and steps have a `<title>` tooltip. Timelines, comparisons and stats are plain
lists and tables. Read aloud speaks a visual's summary instead of its source.
