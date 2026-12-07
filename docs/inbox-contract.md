# One inbox: item contract

Asked by Warren (Dec 4, 2026). One voice-friendly queue where Warren approves, edits or skips.
Five lanes build on this contract at once, so each lane owns its own files and only fills them in.

## Item

Every source returns plain objects of this shape. `inboxItem()` in `src/inbox/item.js` checks and normalizes them.

| Field | Type | Meaning |
| --- | --- | --- |
| `id` | string | `<kind>:<sourceId>`. Stable across reads, so skip/undo and the waiting cap can track it. |
| `kind` | one of `KINDS` | `message`, `delivery`, `decision`, `board-ask`, `blocked`, `stuck`, `mismatch`. |
| `agent` | string or null | Registry id of the seat the item is about. |
| `text` | string | One plain sentence Warren can hear read aloud. Redacted, no markdown, at most 280 characters. |
| `at` | ISO string | When the item started. The inbox sorts newest first. |
| `waiting` | boolean | True when a seat cannot go on until Warren acts. Only these count against the waiting cap. |
| `actions` | `ACTIONS[]` | What the inbox may offer, in display order. |
| `threadId` | string or null | Room thread to open. |
| `link` | string or null | GET-only link out (Deck or Board). |
| `detail` | object or null | Small kind-specific extras (for example a decision card's `options`). |

For a `blocked` item, `detail` is `{ step, reason, unblock }` when the slip includes either optional line. `reason` is a string, and `step` and `unblock` are each a string or `null` if omitted. The object keeps the full redacted lines even when the spoken `text` is truncated. If both optional lines are absent, `detail` is `null`.

## Actions

| Action | Body | What happens |
| --- | --- | --- |
| `approve` | `{ choice? }` | Warren's pick on a room-local item. A decision card needs `choice` from its options. |
| `edit` | `{ text }` | Warren answers with his own words instead of the offered pick. |
| `skip` | none | Leaves the inbox; undo stays available until the next action. |
| `nudge` | none | The room posts a check-in mention to the seat, with `from: 'room'` (the mention queue defaults to `warren`, so always pass it). |
| `release` | none | Frees a stale claim so the task goes back to ready. |
| `open` | none | Follows `threadId` or `link`. No request is sent. |

## Hard floors

- Gates stay outside the room. An item about a spend, contact, share, merge or rules change, any card with a non-empty `gateFlags` array, and every Board ask carries a `link` to the Deck and no `approve` or `edit`.
- The Board stays GET-only. Board asks are read through `boardClient`; acting on one means opening the Deck.
- The room never sends or acts as Warren. Nudges are signed by the room.
- `collect()` reads. It does not write, arm a timer, or wake a seat.

## Source module

Each file in `src/inbox/sources/` exports:

```js
export const kind = 'stuck';
// Read-only. May return a Promise (Board asks do).
export function collect(ctx) { return [/* InboxItem */]; }
// Optional. Throw an Error with statusCode 400/404/409 on bad input.
export function act(ctx, sourceId, action, body) { return { ok: true }; }
```

`ctx` is `{ coord, registry, store, dataDir, mentions, boardClient, now }`, where `now()` returns epoch milliseconds.
`src/inbox/sources/index.js` lists every source. Lanes edit only their own source file, never the index.

## Hub API (lane 1)

- `GET /api/inbox` returns `{ items, queued, cap, line, waitingCount, undoToken, sources }`. `line` is `capLine({ active, queued, cap })` from `src/inbox/waiting-cap.js`. `sources` maps each kind to `ok` or `error`, so one broken source never empties the inbox.
- `POST /api/inbox/act` takes `{ id, action, choice?, text? }`. It passes the room's loopback check and refuses an action the item does not offer (409).
- `GET` and `POST /api/inbox/settings` read and set `{ waitingCap }`.
- `/api/room-inbox` keeps working for current callers.

## Waiting cap (lane 5)

`applyCap(items, cap)` in `src/inbox/waiting-cap.js` returns `{ active, queued }`. Waiting items are taken oldest first. The first `cap` stay active, and the rest queue in arrival order. Items that are not waiting always stay active. The default cap is 2, and `readCap(dataDir)` and `writeCap(dataDir, cap)` keep it in `dataDir/inbox-settings.json`.

## File ownership

| Lane | Owns |
| --- | --- |
| 1 One inbox | `src/inbox/hub.js`, `src/inbox/lane9-room-inbox.js`, `src/inbox/sources/board-ask.js`, inbox routes in `src/server.js`, `src/ui/lane9-inbox.js` |
| 2 Stuck detector | `src/inbox/sources/stuck.js`, `src/house/stuck.js`, a `releaseStale()` method placed right after `release()` in `src/coordinator/coordinator.js` |
| 3 Blocked slip | `src/inbox/sources/blocked.js`, `slip()` and `clearSlip()` placed right after `block()` in `src/coordinator/coordinator.js`, the `slip` action in `src/coordinator/http.js`, one line in `ROOM_RULES_BLOCK` |
| 4 Mismatch flag | `src/inbox/sources/mismatch.js` |
| 5 Waiting cap | `src/inbox/waiting-cap.js` |

Each lane writes its own `test/<lane>.test.js`.
