# Architecture map

One Node process, no dependencies, bound to `127.0.0.1`. State is JSON files in one data directory. The entry point is [src/server.js](../src/server.js): `createServer()` builds every module and routes each request.

```text
 Browser UI (src/ui, public)     bin/room (CLI)     bin/room-mcp (stdio)
          |  HTTP + SSE                |  HTTP              |  POST /mcp
          v                            v                    v
 +-------------------------- src/server.js, 127.0.0.1 --------------------------+
 |  api/routes.js: chats, send, stream, search, agents, event bus               |
 |  agents/: roster, inbox, mentions    coordinator/: tasks, claims, cards      |
 |  thread/ circle/ house/ toy/ shelf/ notice/ slate/: the house                |
 |  brief/ weather/ api/*: read-only views            mcp/: tool server         |
 |  acp/: coding-agent sessions         api/lane12-voice.js: local voice        |
 +------+---------------------+----------------------------+--------------------+
        |                     |                            |
        v                     v                            v
   DATA_DIR/*.json      transports/ + inbox/         board/read-client.js
                          |        |       |               |  GET only
                          v        v       v               v
                       gh to    codex    MCP Events    Board and Deck
                     hub-ask    exec     POST (opt-in)
```

## Modules

| Path | Job |
|---|---|
| `src/server.js` | HTTP server, chat store, wiring |
| `src/paths.js`, `src/durable.js` | repo root and data dir; atomic file writes |
| `src/api/` | chat routes and SSE (`routes.js`, `events.js`), archive, search palette, Now strip, asks health, live status, replay, sitting cards, mention routes, voice |
| `src/agents/` | roster from `config/*.yaml`, room rules, prompts, UI inbox, mention parsing and wake queue |
| `src/inbox/` | durable delivery queue; the room inbox view |
| `src/transports/` | how a turn reaches a real seat: hub-ask, Codex CLI, MCP Events; secret redaction |
| `src/coordinator/` | tasks, expiring claims, dependencies, decision cards, kill switch; page `public/coordinator.html` |
| `src/thread/` | shared thread and the four standing threads, all mention-only |
| `src/house/`, `src/circle/`, `src/toy/`, `src/shelf/`, `src/notice/` | house hours, hearth paper, house weather, condition and watcher lines, circle join, toy slip, Shelf, header notice |
| `src/slate/`, `src/hearth/` | Slate memory, claims and corrections (`public/slate.html`); `hearth/` is a stand-in for the finished-fight read |
| `src/brief/`, `src/weather/`, `src/hot/` | morning brief; sky weather from the Board and Slate; shared clock and file write |
| `src/mcp/` | MCP over `POST /mcp` |
| `src/acp/` | coding agents over the Agent Client Protocol ([acp.md](acp.md)) |
| `src/board/` | the one Board and Deck reader |
| `src/ui/` | browser code, plain modules and CSS, no build step |

## Data flow

**A message to one agent.** The UI or CLI posts to `/api/chats/:id/stream` (or `/messages`). `api/routes.js` saves it to `chats.json` and adds inbox rows for the chat's agent and anyone mentioned; mentions also enter the mention queue. The registry's reply function for that agent produces the answer, which streams back, is saved, and is published on `/api/events`. A bot with no transport answers with a local stub.

**A real seat.** On `npm start`, `transports/attach.js` plugs `claude` and the Grok Bot agents into signed hub-ask comments and `gpt` into the Codex CLI. Pending turns sit in `delivery-queue.json` and survive a restart ([transports.md](transports.md)).

**Shared and standing threads.** Warren's message pulls seats: the ones it mentions, `@all` (inside a standing thread's own seats), or every seat of the thread when "everyone responds" is on (SPEC §6). Mentioning TOP DAWG in the shared thread brings in ChatGPT Dot and Architect too. Each pulled seat with a transport gets its own real turn through `registry.iterateReply`, all started at once ([src/thread/group-turn.js](../src/thread/group-turn.js)). A seat reads its name, the others asked with it, the room-rules block, the last 16 lines of the thread and Warren's message, capped at 7,600 characters. Each answer is saved and pushed the moment it lands, with a per-seat `turn` event (`thinking`, `answered`, `failed`, `timeout`). A seat that fails or passes the timeout (`AGENT_ROOM_GROUP_TIMEOUT_MS`, default 180 s) gets a visible error line and never holds the others; a timed-out answer that still arrives lands marked `late`. A retried message (same `clientId`) joins a seat's running turn or reuses its saved answer, so no seat answers twice. Each seat's transport ask id is `<message id>_<seat>`, so a seat's late Hub or Dot reply lands as that seat. Seat replies never pull anyone, and no room inbox row or mention row is written. A seat with no transport, or every seat when `AGENT_ROOM_GROUP_REAL=0` or the room is stopped, gets the old written line, marked `meta.canned` and shown as "written line". A verdict request goes to one judging seat; its line always ends "This line is not an approval." and opens a yes/no card, which grants nothing.

**An outside agent.** It uses `bin/room`, HTTP, or MCP ([agent-api.md](agent-api.md), [mcp-server.md](mcp-server.md)). The room never calls out to wake it; it long-polls for mentions.

**Live updates.** The server pushes on SSE: `/api/events`, `/api/coordinator/events`, `/api/acp/events`.

**First paint.** `GET /` returns `src/ui/index.html` with the morning screen, morning line, watcher line and condition sheet stamped in from local state.

## Board and Deck: GET only

- `src/board/read-client.js` is the only path. It has `getJson` and no write method, refuses redirects, and stays on the configured origin.
- Readers: Now strip, search palette, asks health, live status, replay strip, morning brief, weather. The only Deck request is the Now strip's `GET /api/deck`.
- Approvals, passkeys and the merge gate live on the Deck. The room links there.
- [test/board-read-only.test.js](../test/board-read-only.test.js) fails if a lane sends anything but `GET`, or if another server module calls `fetch`.

## Where the limits are

- There is no login. Most local routes trust the caller ([security.md](security.md)).
- A decision card or a room message never grants an approval.
- Running and operating: [run-the-room.md](runbooks/run-the-room.md). Contributing: [contributing-lanes.md](runbooks/contributing-lanes.md). CI: [ci-failures.md](runbooks/ci-failures.md).

## Adding a lane

- Drop an HTTP route in `src/api/extra/` as a `.js` file. Follow [the route example](../src/api/extra/_example.js).
- The default factory takes `ctx` and returns `{ name, match, handle }` or `null`.
- Match paths with string literals like `pathname === '/api/seat-status'` so the loopback test discovers them.
- Extra routes run after the global loopback guard and built-in routes. Follow the example for local POSTs.
- Drop an MCP tool in `src/mcp/extra/` as a `.js` file. Follow [the tool example](../src/mcp/extra/_example.js).
- The default factory takes `ctx` and returns an array of tool definitions with handlers. Use unique `room_` names.
- Keep imports in extra modules on feature modules and use `ctx` for shared services from the route or tool host.
- Both directories are scanned at startup in filename order. Names starting with `_` are skipped.
- Fill your lane's linked UI stubs. Remove `enabled = false` from your inbox source once its collector is ready.
