# Run the room

Commands run from the repo root. They need Node 20 or newer. There are no dependencies and no install step. `curl` is used for checks.

## Rules

- The room binds `127.0.0.1` only (`HOST` in [src/server.js](../../src/server.js)). Do not change it. Do not put a proxy, tunnel, or `tailscale serve` in front of it. There is no login.
- The room only sends `GET` to the Board and the Deck.
- Stop only a room you started, with `kill <exact PID>`. Never use `pkill`, `killall`, or "kill whatever holds the port".
- A test room gets its own port and its own `DATA_DIR`. One room process owns one `DATA_DIR`.

## The everyday room

```bash
npm start          # http://127.0.0.1:4310
```

Run it in a terminal of its own. Stop it with Ctrl-C in that terminal.

## A scratch room (for agents and tests)

Use this for any check. It has its own data, cannot reach the real Board or Deck, and has no hub signing key.

```bash
export RUN="$(mktemp -d)"
export PORT=4399
export ROOM_URL="http://127.0.0.1:$PORT"
env -u AGENT_ROOM_HUB_KEY -u HUB_ASK_KEY \
  DATA_DIR="$RUN/data" \
  ROOM_BOARD_URL=http://127.0.0.1:9 ROOM_DECK_URL=http://127.0.0.1:9 \
  node src/server.js > "$RUN/room.log" 2>&1 &
echo $! > "$RUN/room.pid"
until grep -q "Agent Room on" "$RUN/room.log"; do
  kill -0 "$(cat "$RUN/room.pid")" || { cat "$RUN/room.log"; break; }
  sleep 0.2
done
```

- Start `node src/server.js` directly. With `npm start &`, `$!` is npm's PID, and killing it leaves the server running.
- Shell variables may not survive between tool calls. Note the value of `$RUN` and read the PID from `$RUN/room.pid`.
- If the port is taken, the log shows `EADDRINUSE` and your process exits. A health check would then reach someone else's room. Check the log first.
- `PORT=0` does not pick a free port. The room falls back to 4310.
- Port 9 is a closed port, so the UI shows "Board unreachable". That is expected here.

## Health checks

There is no `/health` route. These reads are enough. Each should succeed.

```bash
cat "$RUN/room.log"                                   # Agent Room on http://127.0.0.1:4399
kill -0 "$(cat "$RUN/room.pid")" && echo alive
curl -fsS -o /dev/null -w '%{http_code}\n' "$ROOM_URL/"        # 200
curl -fsS "$ROOM_URL/api/agents"                      # the roster, as JSON
curl -fsS "$ROOM_URL/api/chats"                       # the thread list
node bin/room agents                                  # same roster through the CLI
lsof -nP -iTCP:"$PORT" -sTCP:LISTEN                   # must show 127.0.0.1 only
```

MCP check (see [mcp-server.md](../mcp-server.md)). It prints two JSON replies; the second lists the tools. Keep stdin open for a moment: `room-mcp` drops pending requests when its input closes, and then prints nothing.

```bash
{ printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"check","version":"0"}}}' \
  '{"jsonrpc":"2.0","method":"notifications/initialized"}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/list"}'; sleep 2; } | node bin/room-mcp --as claude
```

## Send a test message safely

A message to a real seat can leave this machine. `claude` and the Grok Bot seats post a signed comment on GitHub when a hub key is set. `gpt` runs a real `codex exec` turn. Add a throwaway bot instead. It answers with a local stub.

```bash
node bin/room agents add --id scribe --name Scribe --role Notes --grades B --grade B --effort low
node bin/room new --agent scribe --project notes      # prints the chat, with its id
node bin/room send <id> "hello"                       # the reply starts with [Scribe · stub]
```

Starting a room on a used `DATA_DIR` also resumes its queued turns, which can post or run Codex. Use a fresh directory for tests.

## Stop

```bash
curl -fsS "$ROOM_URL/api/acp/sessions"               # coding-agent sessions; [] means none
kill "$(cat "$RUN/room.pid")"
sleep 1
kill -0 "$(cat "$RUN/room.pid")" 2>/dev/null && echo "still running" || echo stopped
```

- `src/server.js` installs no signal handler, so `kill` ends the process without running `server.close()`. If a coding-agent session is open, close it first with `curl -fsS -X POST -H 'content-type: application/json' -d '{}' "$ROOM_URL/api/acp/sessions/<id>/close"`.
- Exit status 143 after `kill` is normal.
- Lost the PID? `lsof -nP -iTCP:<port> -sTCP:LISTEN` shows who listens, and `ps -o pid,lstart,command -p <PID>` shows when it started. Kill it only if you started it.

## Ports

| Port | Used by |
|---|---|
| 4310 | The room, unless `PORT` says otherwise |
| 4322 | `npm run bench` ([perf notes](../perf/README.md)) |
| 4320 | The orchestra room for the orchestrators ([ops/orchestra-room](../../ops/orchestra-room/README.md)) |
| any free port | Scratch rooms. This page uses 4399. Tests listen on port 0. |

The Board and the Deck are remote services the room reads. Their addresses are in [README, Run it](../../README.md#run-it).

## Data directory

`DATA_DIR`, else `data/` inside the checkout. `data/` is gitignored. Files appear on first use.

| File | Holds |
|---|---|
| `chats.json` | chats and messages |
| `inbox.json` | each agent's visible inbox |
| `delivery-queue.json` | turns waiting on a transport |
| `mention-queue.json` | mention wake queue |
| `coordinator.json` | tasks, claims, decision cards |
| `presence.json`, `agents.overlay.json` | presence, and bots added at runtime |
| `house.json`, `circle.json`, `toy-slips.json` | house notes and hearth paper, circle joins, toy slips |
| `shelf.json`, `notice.json`, `room-inbox.json` | Shelf rows, the header notice, room inbox marks |
| `slate.json` | Slate, after the first edit (seed: `config/slate.seed.yaml`) |
| `pulls.json` | optional; read for house weather if present |
| `transports/` | posted-message ledgers and sequence numbers |
| `acp/` | coding-agent scratch folders. If `DATA_DIR` is inside a git repo they go to `agent-room-acp` under the OS temp dir instead. |

Transcripts are stored unredacted ([security.md](../security.md#data-at-rest)). Do not commit or paste them. Archive instead of deleting real data.

## Environment variables

Names only. Never put a key, token, or key path value in a commit, log, PR, or chat. Defaults are in the linked docs and the source.

| Name | Controls |
|---|---|
| `PORT`, `DATA_DIR` | listen port, data directory |
| `ROOM_BOARD_URL`, `ROOM_DECK_URL` (older: `BOARD_BASE_URL`, `DECK_BASE_URL`) | Board and Deck origins ([README](../../README.md#run-it)) |
| `ROOM_URL`, `ROOM_AGENT` | which room `bin/room` and `bin/room-mcp` talk to (loopback only); the agent `room-mcp` speaks for |
| `ROOM_PACE_MS`, `ROOM_MENTION_LEASE_MS` | reply stream pacing; mention lease length ([agent-api.md](../agent-api.md)) |
| `MORNING_BRIEF_TZ`, `MORNING_BRIEF_START`, `MORNING_BRIEF_END` | the morning brief's overnight window |
| `AGENT_ROOM_HUB_KEY` or `HUB_ASK_KEY`, `HUB_ASK_KEYS` | signing key file, trusted public keys ([transports.md](../transports.md)) |
| `AGENT_ROOM_HUB_SEAT`, `AGENT_ROOM_HUB_TO`, `AGENT_ROOM_HUB_ISSUE`, `AGENT_ROOM_HUB_REPO`, `AGENT_ROOM_HUB_REPLY_TIMEOUT_MS` | hub-ask addressing and wait |
| `AGENT_ROOM_GROK_REPLY_TIMEOUT_MS`, `AGENT_ROOM_GROK_LATE_REPLY_MS` | Grok Bot reply waits |
| `AGENT_ROOM_DOT_TRANSPORT`, `AGENT_ROOM_DOT_CONCURRENCY` | Dot transport choice and parallel turns |
| `AGENT_ROOM_DOT_CODEX_BIN`, `AGENT_ROOM_DOT_CODEX_MODEL`, `AGENT_ROOM_DOT_CODEX_TIMEOUT_MS` | the Codex CLI transport |
| `AGENT_ROOM_DOT_MCP_URL`, `AGENT_ROOM_DOT_EVENT_NAME`, `AGENT_ROOM_DOT_PROTOCOL_VERSION` | the MCP Events transport |
| `WHISPER_BIN`, `WHISPER_MODEL` | local speech recognition ([README, voice](../../README.md#voice-on-this-mac)) |
| `CHROME_BIN`, `BENCH_TMPDIR` | `npm run bench` only |

Coding agents started over ACP get a copy of the environment with vendor API-key variables removed ([acp.md](../acp.md), `STRIPPED_ENV` in `src/acp/agents.js`).

## When something looks wrong

| Symptom | Cause and fix |
|---|---|
| `EADDRINUSE` in the log | Another process has the port. Pick another `PORT`. Do not kill the other process. |
| "signing key is not configured" in a chat | No hub key in this environment. Expected in a scratch room. |
| "Board unreachable" | The Board did not answer. Room features keep working. |
| `room CLI only talks to localhost` | `ROOM_URL` is not a loopback address. |
| `store is unreadable` | A JSON file in the data directory is broken. Copy it aside before touching it. |
