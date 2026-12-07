# Side by side

Send one task to several seats at once, read the answers next to each other, and pick the best one.

## Open it

- In the room, the Agents block on the left has a **Side by side** link (under ACP agents).
- Or go straight to `http://127.0.0.1:4310/side-by-side` (use your room's port).

## Use it

1. Type the task. Tick 2 to 8 seats. The page remembers the last seats you used.
2. Press **Send to N seats** or Ctrl+Enter. Every seat is asked at the same moment.
3. Each seat gets a column: its status (Waiting, Answering, Done, Failed, Stopped), a live clock, and its answer as it streams in.
4. Under the columns, a comparison worked out on the page from the text alone (no model call):
   - what every answer talks about, and what only one answer brings up;
   - numbers that differ between answers, code that only some answers have, a big gap in length;
   - which answer is closest to all the others (with three or more);
   - a **Time to answer** chart and a **How much each pair overlaps** chart.
   With **Mark agree and differ** on, words every answer uses are marked green in each column, and words only that answer uses are marked gold.
5. Press **Pick this one** on the best column, or press its number key (1 to 8). Press it again, or **Unpick**, to clear the pick.
6. **Stop** ends the seats still answering. Answers already in stay.
7. **Earlier runs** reopens a past run. A run keeps going on the server if you close the page; reopen it to see the answers land.

## What a pick does

A pick is a mark in the room's own files on this Mac. It never approves, spends, posts or contacts anyone, and it grants no gate (SPEC.md §8).

Each seat answers in a chat of its own, so hub asks and Dot's queue work exactly as in a normal chat. Those chats start archived, so the sidebar stays quiet. Picking a column restores that seat's chat to the chat list (project "Side by side: ..."), with the task and the answer in it, so you can carry on there. Moving the pick archives the old one again. A reply that arrives after the run ended (a late hub answer) still shows in the run when you reopen it.

## API

All routes are loopback only and refuse a foreign Origin, reads included.

| Route | Body | Answer |
| --- | --- | --- |
| `POST /api/side-by-side` | `{ text, seats: [id, ...] }` | SSE: `open` (the run), `seat.start`, `token`, `seat.done` or `seat.error` per seat, then `done` with the summary. Every event carries `runId`. |
| `GET /api/side-by-side` | | `{ runs, limits }`, newest first. |
| `GET /api/side-by-side?id=<run>` | | `{ run, running }` with each lane's current answer and the summary. |
| `POST /api/side-by-side/pick` | `{ run, seat }` (`seat: null` clears) | `{ run }`. Only a finished answer can be picked. |
| `POST /api/side-by-side/stop` | `{ run }` | `{ ok: true }`, or 409 when the run is not answering. |

Limits: 2 to 8 seats, task up to 8000 characters, 3 runs going at once, the newest 40 runs kept in `data/side-by-side.json`.

## Files

- `src/api/extra/side-by-side.js`: the routes (an extra lane route, see [architecture](architecture.md#adding-a-lane)).
- `src/house/side-by-side.js`: the run record.
- `src/ui/side-by-side-core.js`: the comparison, the stream reducer and the SSE parser, shared by page and server.
- `src/ui/side-by-side.html`, `side-by-side.js`, `side-by-side.css`: the page.
- Tests: `test/side-by-side.test.js` (API, record, comparison), `test/side-by-side-ui.test.js` (page rendering).
