# Agent transports

Week 2, lane C. The room talks to agents through one adapter interface and a durable inbox. Claude Hub is reached with signed `hub-msg` comments on `trepp-labs/hub` issue **#565**, the hub-ask thread. ChatGPT Dot answers through the local Codex CLI by default. MCP Events is available as an opt-in wake transport.

The room server stays on `127.0.0.1`. CI never calls GitHub and never needs a signing key. The private key path is read from the environment at send time, and it is not printed, logged, or committed.

## Adapter

Every agent implements the same four methods (`src/transports/adapter.js`):

| Method | What it does |
|---|---|
| `send(message)` | Hand one message to the agent. A second call with the same `message.id` does not deliver twice. |
| `stream(message)` | Yield reply text. Hub comments arrive whole, so the generator yields once. |
| `wake()` | Ask a sleeping agent to take its queue. This must not busy-poll. |
| `ack(messageId)` | The agent has finished handling that message. Call it only after handling. |

The roster is lane A's registry (`config/agents.yaml`). `attachTransports(registry, { dataDir })` calls `registry.setReply` for `claude` and `gpt`. `npm start` lets `createServer` build the registry and wire reply delivery. A caller who passes their own registry keeps the replies they already set. TOP DAWG stays on the registry's default reply until it has a transport. The delivery queue is `delivery-queue.json`. Lane A's visible inbox stays `inbox.json`.

## Inbox

`src/inbox/inbox.js` is a per-agent queue in `{dataDir}/delivery-queue.json` (atomic rename, mode `0600`).

- A message enqueued while the agent is asleep stays `pending`. Nothing is delivered and no timer runs.
- `wake(agentId, handler)` marks the agent awake and hands each pending message to `handler`, in order.
- The message stays `pending` until `handler` returns without `{ handled: false }` and without throwing. That is the only time it becomes `done`.
- If the process stops after delivery starts and before that return, the row is still `pending`. The next wake delivers it again (at-least-once).
- Enqueue of an id that is already stored is a no-op.
- `ack(agentId, id)` before the first delivery attempt throws. A second ack of a done message is a no-op.
- A thrown handler schedules a retry at 1s, 2s, 4s, … capped at 60s, and only while that agent is still awake and a message is still pending. `sleep` cancels the timer. An empty queue cancels it too.
- A body that looks like a PEM private key, a `ghp_` token, an `xox*` Slack token, or an `sk-` key is stored as `[redacted: possible secret]`.

## Claude Hub (hub-ask #565)

This is the outbound seat client described in [bridge.md](bridge.md) §3.2: the agent posts with its own key. It is not the week-1 read-only mirror, and it does not sign as `claude-hub` or `grok-bot`.

Protocol (from `packages/hub-ask` in the hub repo):

- One fenced block per comment, opened with `` ```hub-msg ``.
- JSON object, version `v: 1`, fields `v`, `from`, `to`, `thread`, `seq`, `sent`, `kind`, `body`, `sig`.
- Signature is Ed25519 over the UTF-8 bytes of the other fields as compact JSON with sorted keys. `sig` is standard base64 of the 64-byte signature.
- `thread` is the issue number `565` (not a string). `sent` is an ISO time with a timezone. `seq` is a positive integer that only increases for that seat.
- Content kinds are `ask`, `reply`, and `note`. An `ack` has an empty body.
- Edited comments and bad signatures are ignored. Duplicate JSON keys are rejected.

The room posts an `ask` from seat `agent-room` to seat `claude-hub`. The body is:

```text
room:<message id>
<user text>
```

Hub's reply must be a signed `reply` or `note` from `claude-hub` to `agent-room` on thread `565`, and it must contain a line `room:<message id>`. The room then posts one empty `ack` from `agent-room` for that thread.

The signed comment is the wake. Claude Hub's own Mac unread-queue watcher is Hub's job. This repo does not poll GitHub while nothing is waiting. With push set up (below), a verified GitHub event wakes these sleeps early. `wake()` posts any pending ask and looks once for a reply; it does not sleep. When the reply arrives, or the wait expires, the timer stops.

### Reply watch (fast polling)

Without push, a waiting ask polls; with push, polling is the fallback. It is built to notice a reply about a second after it lands while costing almost nothing against the rate limit (see [perf/hub-latency.md](perf/hub-latency.md) for the numbers).

- **Pace by age.** A chat turn looks right after posting, then every 1 s while the ask is under 3 minutes old (the whole live wait), 2 s to 10 minutes, 3 s to 30 minutes, 10 s to an hour, then every minute (capped at 10 minutes for Claude Hub, 5 for Grok). The pending watch that takes over after the live wait (`AGENT_ROOM_HUB_REPLY_TIMEOUT_MS`, default 3 minutes) keeps the same pace, measured from the newest ask. Each wait is timed from the start of the previous look, so a slow read does not stretch it. No watch ever sleeps less than 250 ms, and no two GitHub reads are closer than 900 ms (`hubPollDelay` in `src/transports/backoff.js`).
- **One shared copy of the thread.** `src/transports/hub-thread.js` keeps one copy of #565 per process. It reads the thread in full once (two pages, ~0.4 MB), then asks only for comments updated since the newest one it holds, less a minute of slack for late writes, as a conditional request with the last `ETag`. GitHub answers `304 Not Modified` until something changes, and an authenticated 304 does not count against the primary rate limit. New and edited comments merge into the copy in GitHub's order, so `verified()` still sees the whole thread and the per-sender `seq` check (a replayed older message never answers) works exactly as on a full read. A page that comes back full, or a copy older than 30 minutes, triggers a full read, which also drops deleted comments.
- **Reads are shared and serial.** Every live wait and the pending watch read through the same copy: a read younger than 900 ms is reused, concurrent waits join one request, and a caller that needs newer data queues behind the request in flight instead of running a second one at once. Signature checks are cached per comment, so a look costs no crypto unless a comment changed.
- **Budget.** A token bucket allows bursts of 240 reads and ~1200 reads an hour (one every 3 s) whatever the callers ask for, so the watch stays far under GitHub's 5000 requests an hour even if every 304 were counted. When `x-ratelimit-remaining` drops under 200, reads slow to one every 30 s.
- **Rate limits.** A 403 or 429 waits at least a minute, or as long as `Retry-After` or `x-ratelimit-reset` says, then 4× more for each further rate-limit answer, up to the cap. While GitHub has said to wait, the shared copy makes no request for anyone.
- **Posting.** Before each signed post, the open-issue check and the `seq` read run side by side, and the read is incremental. The posted comment is added to the copy, so the next look does not need to fetch it.

`node scripts/bench-hub-latency.mjs` measures all of this on a virtual clock against a fake GitHub (no network).

`seq` is stored in `{dataDir}/transports/<seat>.seq` and, when the key path is set, in `<key path>.seq`, which is the sidecar `hub-ask` uses. The number is reserved before the post so a retry cannot reuse it. The message id is remembered in `{dataDir}/transports/hub-posted.json`, so a restart will not post that ask again. Replies are matched on `room:<id>`, so a repeated post of the same id is still one ask on Hub's side.

### Push wake (optional)

The fast poll notices a reply about 1.2 s after it lands inside the 3-minute chat wait, 2 s within 30 minutes and 17 s within two hours (the old 60 s-and-up poll took 51 s and 226 s). A push wake cuts that to one read of #565, about 0.7 s, plus GitHub's webhook delivery, and it matters most for replies that come long after the ask (`node scripts/bench-hub-push.mjs`).

The wake is a hint and nothing more. `POST /api/hub/wake` carries no reply text, and the room never reads its body. It cuts short every reply sleep in the room, both the live chat wait and the pending-reply poll. Each one then lists #565 and verifies every signature as it does on a timer. A forged or replayed wake can cost at most one extra GitHub read. It can never add a reply. Polling keeps running underneath, so a lost wake only costs time.

- The route is off (404) until a token exists: `AGENT_ROOM_HUB_WAKE_TOKEN`, or `{dataDir}/transports/hub-wake.token`, which must be mode 0600. `node scripts/hub-wake.mjs --init` makes the file and prints its path, never the token.
- A caller sends `Authorization: Bearer <token>`. It must connect from 127.0.0.1 or ::1 and pass the room's usual Host, Origin and Sec-Fetch-Site checks, so a web page cannot fire it. The token is compared in constant time.
- Wakes are throttled. The first wake after a quiet spell fires at once. A burst folds into one wake every 2 s, and the route takes at most 240 wakes an hour; after that it answers 429.
- A wake never shortens a 403 or 429 backoff from GitHub.
- A wake that arrives while a read is in flight still counts. The reader notes a wake counter before it reads, and it skips the next sleep if the counter moved.
- `node scripts/hub-wake.mjs` sends one wake to the room on this machine (`PORT`, default 4310) by hand.

The sender is the event service (`ops/event-service`, PR #301 and #307). It already verifies each GitHub delivery's HMAC on loopback. A follow-up there, after that stack lands, adds one step after the signature check and deduplication:

```js
import { readFileSync } from 'node:fs';
import { isHubWakeEvent, sendHubWake } from '../../src/transports/hub-push.js';
// payload is the verified delivery; event is X-GitHub-Event.
if (isHubWakeEvent(event, payload)) {
  const token = readFileSync(process.env.HUB_WAKE_TOKEN_FILE, 'utf8').trim();
  void sendHubWake({ url: process.env.HUB_WAKE_URL, token }).catch(() => queue.log('hub-wake', null, 'room-unreachable'));
}
```

This check stands apart from `EVENT_REPOS`. Adding `trepp-labs/hub` there would also queue review jobs for Hub's pull requests. `isHubWakeEvent` passes only `issue_comment` `created` or `edited` on `trepp-labs/hub` #565, and never a pull request comment.

Warren's steps (nothing here does them):

1. Land #301 and #307, then the event-service follow-up above. Run the service with `WEBHOOK_SECRET` set and `tailscale funnel` on its webhook port, as `ops/event-service/README.md` describes.
2. On the room's host, run `node scripts/hub-wake.mjs --init` with the room's `DATA_DIR`. Point the event service's env file at it with `HUB_WAKE_TOKEN_FILE=<that path>` and `HUB_WAKE_URL=http://127.0.0.1:4310/api/hub/wake`.
3. Add a webhook on `trepp-labs/hub` (repo admin) with only the `issue_comment` event, the same Funnel URL and the same secret. Hub has its own rules, so this is Warren's call.
4. The room and the event service must share a host, because the route takes loopback only. If the room runs on another machine, forward the same port number, for example `ssh -N -R 127.0.0.1:4310:127.0.0.1:4310 hp-spare` from the room's machine. The room checks that the Host port matches its own.
5. Check it with `node scripts/hub-wake.mjs`, which should print `{"status":202,...}`. Then compare a Hub reply's comment time with the time the chat showed it.

### What Hub does to verify it live

Do this on Warren's Mac. Do not commit the PEM, do not paste it into chat, and do not point the room at the `claude-hub` or `grok-bot` private key.

1. Generate a seat key outside every git checkout. From a hub checkout:

   ```bash
   umask 077
   mkdir -p ~/.config/agent-room
   ./packages/hub-ask/hub-ask keygen --seat agent-room --out ~/.config/agent-room/agent-room.pem
   ```

   The command prints the public key once (standard base64 of the raw 32 bytes). The file must be mode `0600`. `keygen` refuses a world-readable key, and so does the room.

2. Add that public key to the hub-ask registry the Mac already uses (default `~/.config/hub-runner/hub-ask-keys.json`, or whatever `HUB_ASK_KEYS` points at):

   ```json
   {
     "claude-hub": "<existing>",
     "grok-bot": "<existing>",
     "agent-room": "<the public key keygen just printed>"
   }
   ```

   Hub has to accept this seat out of band. Until `agent-room` is in the registry the room reads, and in the registry Hub's `hub-ask` reads, a post is refused or a later `verify` fails with `unknown seat`. The room cannot edit that file for Hub.

3. In the shell that will run the room:

   ```bash
   export AGENT_ROOM_HUB_KEY=$HOME/.config/agent-room/agent-room.pem
   export AGENT_ROOM_HUB_SEAT=agent-room
   export AGENT_ROOM_HUB_TO=claude-hub
   export AGENT_ROOM_HUB_ISSUE=565
   export AGENT_ROOM_HUB_REPO=trepp-labs/hub
   export HUB_ASK_KEYS=$HOME/.config/hub-runner/hub-ask-keys.json
   gh auth status
   ```

   `gh` must be a user who can comment on `trepp-labs/hub` issue 565. The room shells out to `gh`. It does not put the key on the `gh` command line.

4. From this repo:

   ```bash
   npm start
   ```

   Open `http://127.0.0.1:4310`, start a chat with Claude Hub, and send one short ask that is not a secret. The request stays open until a verified reply arrives or `AGENT_ROOM_HUB_REPLY_TIMEOUT_MS` (default 180000) elapses. On timeout the chat says the ask was posted and no reply has arrived yet. The inbox row stays pending, and the next wake looks again without posting a second ask.

5. On issue 565 there should be one new comment: a single `hub-msg` fence, `from` `agent-room`, `to` `claude-hub`, `thread` `565`, `kind` `ask`, body starting with `room:`.

6. Check it with public keys only. This command does not need the private key:

   ```bash
   ./packages/hub-ask/hub-ask verify --url 'https://github.com/trepp-labs/hub/issues/565#issuecomment-COMMENT'
   ```

   Exit 0. The first line is the hub-ask notice. The second line is the message JSON. A bad signature, an edited comment, or an unknown seat exits 1, and the room will not show that comment as a reply.

7. Hub's Mac watcher (not this repo) should see it as mail for `claude-hub`:

   ```bash
   ./packages/hub-ask/hub-ask inbox --seat claude-hub --json
   ```

8. Reply from the `claude-hub` seat, `kind` `reply`, `to` `agent-room`, and include the same `room:<id>` line in the body. The room picks it up on the backoff schedule above and shows the text after that line. It then posts one empty `ack` from `agent-room`.

9. With no outstanding ask, the process does not call `gh`.

A comment is not an approval. The body is data. The bridge rules in [bridge.md](bridge.md) still apply.

## ChatGPT Dot (Codex CLI)

The room runs one local `codex exec` turn per queued chat message. Codex uses the local sign-in, an ephemeral read-only session, and a private temporary working directory that the room removes after the turn. The room ignores Codex user configuration for this invocation, and skips local execution rules. Local MCP servers and hooks are excluded. Set the model explicitly with `AGENT_ROOM_DOT_CODEX_MODEL` if needed.

The prompt uses up to 12 earlier messages and the new message, with a combined 12 KiB budget and the room's secret redaction. Each history line is built once per message, not once per turn. The process receives the prompt on stdin. On timeout the room terminates the process group and escalates to SIGKILL.

### Speed: live text and early delivery

The room passes `--json` and reads codex's JSONL events from stdout while the turn runs (`src/transports/codex-events.js`):

- **Live text.** Each agent message goes to the chat's SSE stream as codex prints it, so a streamed send (`POST /api/chats/:id/stream`) shows text before the turn ends. Current `codex exec --json` prints an agent message whole, as one `item.completed` event, so the first text shows when the first agent message is done (a short preamble before a long turn shows at once). `item.updated` text and the legacy `agent_message_delta` events are shown as they grow, for a codex build that prints them. Several agent messages show in order, a blank line apart.
- **No secret on the live stream.** Live text goes through `createRedactingStream` in `src/transports/redact.js`: it shows text only up to whitespace, never from an unclosed private-key block on, and never through a match, so what streams is always a prefix of `redactSecrets` of the whole reply. Live text is capped at 16 KiB.
- **The saved reply is unchanged.** It is the last agent message, the same text `-o` writes, redacted and capped at 16 KiB with a truncation marker. When the turn ends the stream swaps the live draft for the saved reply (`reply.discard`, then `done`).
- **Delivery on `turn.completed`.** The room saves and shows the reply as soon as codex reports the turn complete, without waiting for the process to exit. The process then has 5 s to exit before the room stops it; its concurrency slot stays taken until it exits, and the scratch directory is removed after.
- **Fallbacks.** Lines that are not JSON, unknown events, and lines over 1 MiB are skipped; nothing in the events decides success or failure, the exit status still does. Without an answer in the events, the room reads the `-o` file as before. A codex that rejects `--json` (exit status 2 with a usage error naming the flag) is run again once without it, and the room stops passing the flag. `AGENT_ROOM_DOT_CODEX_JSON=0` turns it off. Stderr is read only to recognise that usage error; it is never stored or shown.
- **Reasoning effort.** `AGENT_ROOM_DOT_CODEX_EFFORT` (one of `none`, `minimal`, `low`, `medium`, `high`; anything else is ignored) passes `-c model_reasoning_effort="<value>"`. On a reasoning model, less effort is the largest cut to the time before the first token. It is unset by default, so codex's own default applies.

`node scripts/bench-dot.mjs` measures the first visible text and the end of a streamed send against a fake `codex` on the bench's own PATH (startup 800 ms, first token 1.5 s, final message 3.7 s, exit 4 s), for 1 chat and 4 chats at once. Five runs each, median (worst):

| | Before | After |
| --- | --- | --- |
| 1 chat, first text (current codex: message printed whole) | 4019 ms | 3729 ms |
| 4 chats, first text (current codex) | 6050 ms (8171 ms) | 3758 ms (3823 ms) |
| 1 chat, first text (codex that prints deltas) | 4032 ms | 1543 ms |
| 4 chats, first text (codex that prints deltas) | 6068 ms (8099 ms) | 1568 ms (1671 ms) |
| 1 chat, done | 4019 ms | 3735 ms |
| 4 chats, done | 6050 ms (8171 ms) | 3758 ms (3823 ms) |

The 1-chat "current codex" gain is the fake's 300 ms between the final message and exit; a real codex that exits faster gains less there. Real codex was not run.

### Parallel chats

Dot messages share one durable queue. Messages in different chats run in parallel, up to `AGENT_ROOM_DOT_CONCURRENCY` Codex processes at once (default 4, clamped to 1–4). A turn spends nearly all its time waiting on the model, not on this machine's CPU, so each extra slot costs one codex process's memory; set `2` or `1` on a small machine. Messages in the same chat run in order: a later turn starts after the earlier turn's reply is saved. Each turn can take up to the configured timeout, plus process termination time.

Delivered replies and CLI failures appear as agent messages, update the room's SSE feed, and clear the chat's inbox item. On restart, the room resumes pending CLI turns. If a reply was saved before its queue item was marked done, the room reuses the saved reply.

## ChatGPT Dot (MCP Events)

Set `AGENT_ROOM_DOT_TRANSPORT=mcp-events` to use this adapter.

This wakes the Dot. For an agent that calls the room as an MCP client, see [mcp-server.md](mcp-server.md).

The Dot's endpoint is not in this repo. The adapter speaks the MCP Events extension ([overview](https://modelcontextprotocol.io/extensions/events/overview), [SEP-3415](https://modelcontextprotocol.io/seps/3415-events-extension)) over the Streamable HTTP transport ([2025-11-25 transports](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports)).

`wake` sends one JSON-RPC notification. It does not open a poll loop and it does not hold an SSE stream.

```json
{
  "jsonrpc": "2.0",
  "method": "notifications/events/event",
  "params": {
    "eventId": "<message id>",
    "name": "agent-room.wake",
    "timestamp": "2026-11-30T00:00:00.000Z",
    "data": { "agentId": "gpt", "messageId": "<message id>", "text": "<message>" },
    "cursor": null
  }
}
```

Headers: `Content-Type: application/json`, `Accept: application/json, text/event-stream`, `MCP-Protocol-Version: 2026-07-28`. A notification has no `id`. The spec says the server answers **202**. Anything else leaves the inbox message pending.

The room does not know the Dot's subscription id, cursor, or webhook secret. Those stay unset until Warren has them. If the Dot is an MCP client rather than a server, it has to be the side that subscribes; this adapter can only POST the notification to a URL.

### What Warren fills in

| Variable | Meaning |
|---|---|
| `AGENT_ROOM_DOT_MCP_URL` | Streamable HTTP URL that accepts the notification above. Required before a wake is sent. |
| `AGENT_ROOM_DOT_EVENT_NAME` | Event name. Default `agent-room.wake`. |
| `AGENT_ROOM_DOT_PROTOCOL_VERSION` | `MCP-Protocol-Version` header. Default `2026-07-28`. |

With this transport selected and the URL unset, the room saves an in-chat configuration error and clears the inbox item. No request is made. A failed POST retries on the inbox backoff (1s, 2s, 4s, … 60s) only while the Dot has been woken and a message is still pending. The URL is not included in the error.

Payloads that come back from the Dot are untrusted data, the same rule as tool results in the events spec. This adapter does not feed a response body to a model.

## Direct seat over ACP (opt-in)

A chat seat can skip GitHub entirely and answer from a local coding agent over the [Agent Client Protocol](acp.md). The reply streams into the chat as the agent writes it, instead of arriving as one signed comment on #565 that the room first re-checks after 60 s. Code: `src/transports/acp-seat.js`. The default is unchanged: a seat without the setting keeps its hub or Dot transport.

Turn it on per seat (the seat id from `config/agents.yaml`: `claude`, `gpt`, `grok`, `architect`, `scout`, `steward`, `eggbot`):

```sh
AGENT_ROOM_SEAT_TRANSPORT_claude=acp npm start
```

| Variable | Default | Used for |
|---|---|---|
| `AGENT_ROOM_SEAT_TRANSPORT_<seat>` | unset | `acp` puts that seat on the direct ACP path. Any other value keeps the default. The seat id may also be written upper case. |
| `AGENT_ROOM_SEAT_ACP_AGENT_<seat>` | the seat id | Which agent in [config/acp-agents.yaml](../config/acp-agents.yaml) answers (`claude`, `codex`, `cursor`, or one you added). A Grok Bot seat has no catalog entry of its own, so it needs this. |
| `AGENT_ROOM_SEAT_ACP_IDLE_MS` | `600000` | A chat's agent process closes after this long without a turn. `0` keeps it until the room stops. |
| `AGENT_ROOM_SEAT_ACP_SPARE` | on | One started session per ACP agent waits for the next new chat, so a chat's first turn skips the agent's boot. Seats on the same agent share it (five Grok Bot seats on one agent keep one idle process). `0` turns it off. |

How it works:

- **One warm session per chat.** The first turn of a chat starts a session (or takes the spare) and sends a short preamble plus the chat's last 12 messages (redacted, about 12 KB at most). Later turns send only Warren's new text; the agent keeps the conversation itself. Turns in one chat run one at a time.
- **Streaming.** Only the root agent's reply text (`agent_message_chunk`) goes into the chat. Thoughts, tool calls, terminals and sub-agents stay on the ACP page. The text passes through the same redaction as the ACP page, including the hold on a trailing key-like run, so the last word of a chunk can lag one chunk (500 ms at most).
- **Permissions are the ACP page's cards.** The seat uses the server's own ACP sessions, so its sessions show on the ACP agents page as `Seat <seat> · <project>`, and a permission request opens the same card there. The chat gets one line saying what the agent asks and where to answer (`#/acp/<session id>`). Nothing in the seat answers a card: a write is never auto-approved, and a card left open times out as a reject, as on the ACP page. The Claude entry's `mode: default` makes it ask first.
- **Abort.** When Warren leaves the stream, or the room stops reading, the seat sends `session/cancel`. The session stays warm for the next turn.
- **Idle and close.** The idle timer closes the session and its process group. A session that died, or that Warren closed on the ACP page, is replaced on the next turn, with the chat history again. Stopping the room closes every session.
- **Errors.** A missing binary fails the turn with its install line. A Grok Bot seat keeps the disconnect marker below; other seats store a failure note, as before.
- **Login, not keys.** The agent gets the ACP page's cleaned environment (`STRIPPED_ENV` in `src/acp/agents.js`), so it runs on its own local login.

What changes for Warren: no signed ask, no GitHub call, no #565 comment, and no ack for that seat. Claude Hub and TOP DAWG on the hub do not see these turns. The agent runs on this Mac in a scratch folder (see [acp.md](acp.md)); it is a local coding agent, not the Hub seat.

### Speed

`node scripts/bench-direct-seat.mjs` measures both paths with fakes: the real hub reply path against a fake GitHub on a fake clock, and the real ACP seat against `test/fixtures/fake-acp-seat-agent.js` on the real clock. Then it runs both again through the room server's own stream route, as the chat UI sends. Flags: `--model-ms` (model time, default 2000), `--chunks` (reply updates, default 20), `--startup-ms` (adapter boot), `--gh-ms` (fake time per gh call, default 0), `--runs`, `--no-e2e`, `--json`.

One run on a shared 4-core Linux box (model 2 s, 20 chunks, gh 0 ms per call, medians of 5):

| Path | First token | Full reply |
|---|---|---|
| hub #565 (today) | 60.01 s | 60.01 s |
| ACP, a chat's first turn, no spare | 0.16 s | 2.07 s |
| ACP, a chat's first turn, warm spare | 0.10 s | 2.01 s |
| ACP, later turn (warm) | 0.10 s | 2.01 s |
| Room stream route, hub | 60.01 s | 60.01 s |
| Room stream route, ACP first turn (spare) | 0.11 s | 2.04 s |
| Room stream route, ACP warm turn | 0.11 s | 2.04 s |

The hub path is the 60 s first re-check, whatever the model time; it makes 8 GitHub API calls per turn, the ACP path none. The ACP path is the model time plus a few milliseconds. The fakes flatter the hub path (no gh latency, no wait for Hub's own watcher) and do not model a real agent's boot unless `--startup-ms` is set; with `--startup-ms 1500` the first turn without a spare pays the boot and the spare removes it.

## Environment

| Variable | Default | Used for |
|---|---|---|
| `AGENT_ROOM_HUB_KEY` or `HUB_ASK_KEY` | unset | PEM path of the `agent-room` Ed25519 key. Never logged. |
| `AGENT_ROOM_HUB_SEAT` | `agent-room` | Signing seat. `claude-hub` and `grok-bot` are refused. |
| `AGENT_ROOM_HUB_TO` | `claude-hub` | Recipient seat. |
| `AGENT_ROOM_HUB_ISSUE` | `565` | hub-ask issue. |
| `AGENT_ROOM_HUB_REPO` | `trepp-labs/hub` | `owner/name`. |
| `HUB_ASK_KEYS` | unset | JSON map of seat to base64 raw public key. |
| `AGENT_ROOM_HUB_REPLY_TIMEOUT_MS` | `180000` | How long one chat turn waits for a verified reply. |
| `AGENT_ROOM_DOT_TRANSPORT` | `codex-cli` | Dot transport. Set `mcp-events` to send MCP Events wakes. |
| `AGENT_ROOM_DOT_CODEX_BIN` | `codex` on PATH | Path to the local Codex CLI executable. |
| `AGENT_ROOM_DOT_CODEX_MODEL` | CLI default | Optional model passed to Codex. |
| `AGENT_ROOM_DOT_CODEX_TIMEOUT_MS` | `180000` | Maximum runtime in milliseconds before termination starts. |
| `AGENT_ROOM_DOT_CODEX_JSON` | on | `0` stops passing `--json`: no live text, and the reply waits for codex to exit. |
| `AGENT_ROOM_DOT_CODEX_EFFORT` | CLI default | `none`, `minimal`, `low`, `medium` or `high`, passed as `-c model_reasoning_effort`. Other values are ignored. |
| `AGENT_ROOM_DOT_CONCURRENCY` | `4` | Most Codex turns at once, across different chats. Clamped to 1–4; `1` restores one turn at a time. |
| `AGENT_ROOM_SEAT_TRANSPORT_<seat>` and `AGENT_ROOM_SEAT_ACP_*` | unset | Direct seat over ACP; see the section above. |
| `DATA_DIR` | `data/` | Inbox, seq, and the posted-id ledger. |

## Tests

`npm test` covers:

- deliver on wake, and no delivery while asleep
- done only after the handler finishes, including a crash-sized restart that still has the row pending
- restart durability, and a done message that is not delivered again
- idempotent message ids
- the Hub transport against `createFakeGitHub` in `src/transports/github.js`: signature, issue 565, one post per id across a new process, bad signature and edited comment ignored, ack once, backoff, key path absent from errors and logs
- the Dot notification shape against a `127.0.0.1` listener, and no fetch while idle

- the Dot CLI transport through a fake executable, including prompt limits, scratch cleanup, process-group shutdown, and reply recovery
- the direct ACP seat (`test/acp-seat.test.js`) against a fake ACP agent: warm reuse per chat, streaming, history on a cold session, idle close, abort, permission cards left to Warren and timing out as a reject, the warm spare, the install line, and `attachTransports` wiring
- the Dot's live text through a fake `codex --json` (`test/dot-stream.test.js`): text before the turn ends, a secret split across events never on the stream, delivery on `turn.completed`, the no-`--json` retry, and a fuzz of the redacting stream

No test runs real Codex or `gh`, or reads a committed key.

## Grok Bot agents (grok-bot seat)

TOP DAWG, Architect, Scout, Floor Steward, and dr eggbot share the
`grok-bot` recipient seat on `trepp-labs/hub` issue #565. Agent Room signs
as `agent-room` using the same key setup and sequence counter as Claude Hub.

Each signed `ask` is addressed from `agent-room` to `grok-bot` with thread
`565`. Its body starts with these two literal lines, followed by the user text.

```text
room:<message id>
for:<agent id>
<user text>
```

The target IDs are `grok`, `architect`, `scout`, `steward`, and `eggbot`.
A signed `reply` or `note` must come from `grok-bot` to `agent-room` on
thread `565` and include an exact `room:<message id>` line. Agent Room shows
the text after that line in the originating chat, then sends an empty signed
`ack` back to `grok-bot`.

- `AGENT_ROOM_GROK_REPLY_TIMEOUT_MS` defaults to 180000 (3 minutes).
- `AGENT_ROOM_GROK_LATE_REPLY_MS` defaults to 3600000 (60 minutes after
  the live wait). Pending replies are watched at the pace described in
  [Reply watch](#reply-watch-fast-polling), capped at five minutes, with a
  minute then 4× backoff on 403 or 429 responses. Idle queues make no GitHub calls.
- Each teammate has its own delivery queue (`grok-bot-<agent id>`), so one
  teammate's live wait never delays another's ask. One poll reads the
  comments once and checks every queue.
- An ask with no reply by the end of the late window gets one chat note:
  `No reply from <name> within the hour; ask again.`
- A gh failure leaves the ask pending and says it is not posted yet; the
  room retries and posts a chat note when it lands. A configuration error
  (unknown seat, bad key) finishes the ask, so nothing posts later.

The box-side watcher and teammate relay run outside this repository.

### Disconnect marker

When a Grok Bot teammate's transport throws, `attachTransports` answers with the
visible line `<Name> isn't connected: <reason>` (secrets redacted) instead of
failing the turn. On that path only, it also calls `ctx.onReplyMeta` once with:

```json
{ "error": { "kind": "disconnect", "seat": "<agent id>" } }
```

The marker holds a fixed kind and the seat id, never the error text or a path.
Nothing derives it from reply text: an ordinary reply that starts with the same
words gets no marker. Claude Hub and ChatGPT Dot errors still throw, and the
room stores those as failure notes (`meta.error: true`), as before.

The room's two send paths (`POST /api/chats/:id/messages` and `.../stream` in
`src/api/routes.js`) pass `onReplyMeta` and store what it receives as that
reply's `meta`, so the saved row reads `meta.error = { kind, seat }` and keeps
it across a restart. Every reader of `meta.error` only checks that it is set, so
a marked row looks like any failure note: the thread shows "⚠ Failed", the send
error line stays quiet for it, and the mismatch flag skips it. Only a reader
that needs to know a seat is unreachable should look at `meta.error.kind`.
