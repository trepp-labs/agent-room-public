# Room scene contract

`GET /api/room-scene` is the loopback-only, read-only snapshot for stage, seat and help. The server assigns `seq` when it assembles the snapshot. `generatedAt` and evidence timestamps are ISO 8601 UTC. `ageMs` and freshness values are milliseconds. A missing observation uses `unknown`, `null` or an empty array as specified below.

## Snapshot JSON Schema

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "type": "object",
  "required": ["seq", "generatedAt", "seats", "groups", "discussions", "nextMoves", "events", "weather", "sources"],
  "properties": {
    "seq": { "type": "integer", "minimum": 1 },
    "generatedAt": { "type": "string", "format": "date-time" },
    "seats": { "type": "array", "items": { "$ref": "#/$defs/seat" } },
    "groups": { "type": "array", "items": { "$ref": "#/$defs/group" } },
    "discussions": { "type": "array", "items": { "$ref": "#/$defs/discussion" } },
    "nextMoves": { "type": "array", "minItems": 1, "items": { "$ref": "#/$defs/move" } },
    "events": { "type": "array", "items": { "$ref": "#/$defs/event" } },
    "weather": { "$ref": "#/$defs/weather" },
    "sources": {
      "type": "object", "required": ["board"],
      "properties": {
        "board": {
          "type": "object", "required": ["state", "ageMs"],
          "properties": {
            "state": { "enum": ["ok", "stale", "down", "unconfigured"] },
            "ageMs": { "type": ["integer", "null"], "minimum": 0 }
          }
        }
      }
    }
  },
  "$defs": {
    "seat": {
      "type": "object",
      "required": ["id", "name", "color", "activity", "group", "discussing", "evidence", "freshness", "actions", "lastRun"],
      "properties": {
        "id": { "type": "string" },
        "name": { "type": "string" },
        "color": { "type": ["string", "null"] },
        "activity": { "enum": ["working", "waiting", "discussing", "blocked", "failed", "idle", "unknown"] },
        "group": { "anyOf": [{ "$ref": "#/$defs/groupRef" }, { "type": "null" }] },
        "discussing": { "anyOf": [{ "$ref": "#/$defs/discussion" }, { "type": "null" }] },
        "evidence": { "type": "array", "maxItems": 3, "items": { "$ref": "#/$defs/evidence" } },
        "freshness": { "type": "object", "additionalProperties": { "type": "integer", "minimum": 0 } },
        "actions": { "type": "array", "items": { "$ref": "#/$defs/action" } },
        "lastRun": { "type": "null" }
      }
    },
    "groupRef": {
      "type": "object", "required": ["key", "kind", "label"],
      "properties": {
        "key": { "type": "string" }, "kind": { "enum": ["task", "pr", "thread"] }, "label": { "type": "string" }
      }
    },
    "group": {
      "allOf": [
        { "$ref": "#/$defs/groupRef" },
        { "type": "object", "required": ["seats"], "properties": {
          "seats": { "type": "array", "minItems": 2, "items": { "type": "string" } }
        } }
      ]
    },
    "discussion": {
      "type": "object", "required": ["threadId", "seats"],
      "properties": {
        "threadId": { "type": "string" },
        "seats": { "type": "array", "minItems": 2, "items": { "type": "string" } }
      }
    },
    "evidence": {
      "type": "object", "required": ["source", "text", "at", "href"],
      "properties": {
        "source": { "type": "string" }, "text": { "type": "string" },
        "at": { "type": "string", "format": "date-time" }, "href": { "type": ["string", "null"] }
      }
    },
    "target": {
      "type": "object", "required": ["region"],
      "oneOf": [{ "required": ["href"] }, { "required": ["action"] }],
      "properties": {
        "region": { "type": "string" }, "href": { "type": "string" }, "action": { "type": "string" }
      }
    },
    "action": {
      "type": "object", "required": ["id", "target"],
      "properties": {
        "id": { "enum": ["steer", "open-thread", "inbox-ask", "proof", "last-run"] },
        "target": { "$ref": "#/$defs/target" },
        "seatId": { "type": "string" }, "threadId": { "type": "string" },
        "itemId": { "type": "string" }, "taskId": { "type": "string" },
        "text": { "type": "string" }
      }
    },
    "move": {
      "type": "object", "required": ["id", "title", "why", "target", "source"],
      "properties": {
        "id": { "type": "string" }, "title": { "type": "string", "maxLength": 60 },
        "why": { "type": "string" }, "target": { "$ref": "#/$defs/target" }, "source": { "type": "string" }
      }
    },
    "event": {
      "type": "object",
      "required": ["id", "at", "kind", "seat", "status", "source", "link"],
      "properties": {
        "id": { "type": "string" },
        "at": { "type": ["string", "null"], "format": "date-time" },
        "day": { "type": "string", "format": "date" },
        "kind": { "enum": ["merge", "check_failed", "pr_stalled", "correction", "slip_receipt", "hearth_pass", "dot_stopped", "ask_opened", "ask_answered", "run_failed"] },
        "seat": { "type": ["string", "null"] },
        "status": { "type": "string" },
        "source": { "type": "string" },
        "link": { "type": ["string", "null"] }
      },
      "if": { "properties": { "at": { "type": "null" } } },
      "then": { "required": ["day"] }
    },
    "weather": {
      "type": "object", "required": ["sky", "word", "flood", "openPulls", "reasons"],
      "properties": {
        "sky": { "enum": ["sun", "rain", "fog", "clearing", "gray", null] },
        "word": { "type": ["string", "null"] },
        "flood": { "type": ["string", "null"] },
        "openPulls": { "type": ["integer", "null"], "minimum": 0 },
        "reasons": {
          "type": "array",
          "items": {
            "type": "object", "required": ["kind", "text"],
            "properties": {
              "kind": { "type": "string" }, "text": { "type": "string" },
              "eventId": { "type": "string" }
            }
          }
        }
      }
    }
  }
}
```

## Reading the snapshot

- `seats` follows registry order and excludes guests. `group.key` is namespaced by kind. PR keys include the repository. A seat has one primary group, and `groups` lists keys shared by at least two seats. The newest active discussion gets the group first. Otherwise the newest exact coordinator task, seat word or fresh Board signal determines activity and group. A current blocked or failed signal takes priority over the discussion activity label.
- `discussing` refers to a seat's newest active discussion. Two distinct registered seats must have posted in the same shared or room thread in the preceding 10 minutes. Archived threads, scripted lines and room-generated error replies are excluded.
- A Board timeout can return historical evidence with the age of its original publication. Current activity falls back to local evidence or Unknown. The Board's exact seat ID is required for attribution. `unconfigured` covers an invalid Board URL or an explicit HTTP 401/403.
- Render evidence and titles as text. An `href` navigates to a room or service surface. `open-steer` focuses the existing Steer desk for `seatId`. `show-proof` reveals the action's proof `text` for `taskId`. A next move with `action: "none"` needs no control.
- `nextMoves` is ordered. Use the item ID to preserve selection across updates and the current array length for “#1 of N” and cycling. The order is Warren's oldest open ask, an evidenced blocker or failure, a stale word or claim, an unread room thread with a seat reply, a Board connection problem, then the quiet state when there are no candidates.
- The 40,000-byte response keeps every seat, each seat's referenced discussion, the first move, and weather. The remaining space goes to newest events, then additional ranked moves and discussions. A weather reason's optional `eventId` is present only when the referenced event fits. If required fields alone exceed the limit, the endpoint responds with HTTP 503.

## Timeline and weather

Banners, Today, Rooms and Retro use `events` and `weather` from the same scene update. The timeline uses the Pacific calendar day and lists timed events newest first. Events use stable source keys. A receipt with only a stored Pacific date has `at: null` and `day`, and sorts after timed events. A banner that needs a recent timestamp uses only timed events. `seat: null` marks an event with no attributable room seat.

- Today's Board ledger provides merges and failed runs. Board health supplies check failures from its CI incidents and stalled pulls from its findings. A stall without its own timestamp contributes a weather reason.
- Local records provide slate corrections, toy receipts, the recorded end of a hearth paper and Dot's recorded proof-line or coordinator stop. A hearth pass with a source timestamp appears at the stop. The current paper stores its individual passes without timestamps.
- Open asks include the unified Inbox's current and queued waiting items and its open Board asks. Board asks appear on the timeline and link to the Deck. The waiting flag still governs next-move ranking. Answered Warren cards use the coordinator's recorded answer time.
- ACP failures use error events from the live sessions API, including recently closed sessions. The store reads details for up to eight error or closed sessions and retains only failure fields in memory. ACP pruning or a room restart can remove these events. ACP failure events have `seat: null` because the current API carries catalog agent IDs.
- The latest timed condition determines the sky. A merge means sun, a failing check rain, a stalled pull fog, one landed correction clearing, and repeated corrections gray. Undated stalls yield fog when there is no timed condition and appear in the weather reasons either way. Flash flood is independent of the sky and begins at 10 open pulls in a fresh Board count. A missing Board count is `null`. Board timeout or a partial ledger adds an explanatory reason. Current local corrections can still determine the sky when the Board times out.

The scene waits up to 500 ms for Board reads and for the unified Inbox and ACP loopback GETs. The unified Inbox can finish its own source collection after the scene stops waiting. The room inbox and its existing local sources supply fallback asks during that timeout.

## Subscribing

Read `window.__agentRoomWave.scene.latest()` on mount and subscribe to `scene:update`. The event is `{ snapshot, seq, error? }`. Its `seq` is the client's request sequence, separate from the server sequence in `snapshot.seq`. A failed request carries a short error and the last accepted snapshot (initially `null`).

Emit `scene:refresh` for an on-demand read, or emit it with `{ acp: true }` to also read the ACP session list. `help:open` requests a read. The store polls every 15 seconds in visible place mode, backs off on failure and stops requesting when hidden. Work mode refreshes on demand. Superseded reads cannot publish.

The optional client enrichment replaces `lastRun: null` with `{ id, state, createdAt }` and adds a `last-run` action at `#/acp/<id>` for the newest session with an explicit `seatId`. The current ACP list exposes catalog agent IDs, so its sessions produce Unknown until it supplies that seat attribution.
