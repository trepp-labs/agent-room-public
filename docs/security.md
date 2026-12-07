# Agent Room — Threat Model

Status: v1 (2026-12-01), checked against `main` at `0280e0c`. It describes the code as it runs today. It cites modules and function names, not line numbers. Sources: [README.md](../README.md), [SPEC.md](../SPEC.md), [PLAN.md](../PLAN.md), [CONVENTIONS.md](../CONVENTIONS.md), [DECISIONS.md](../DECISIONS.md), [docs/bridge.md](bridge.md), [docs/transports.md](transports.md), [docs/mcp-server.md](mcp-server.md), and the code under [src/](../src/server.js). The UI is [src/ui/index.html](../src/ui/index.html) with [src/ui/app.js](../src/ui/app.js), plus [public/coordinator.html](../public/coordinator.html).

Every proposed fix follows the project's standing rules: **no paid services or spend** (`DECISIONS #5`, `SPEC §10`), **strict separation from `trepp-labs/hub`** (`DECISIONS #1`), **Board and Deck stay separate surfaces** (`SPEC §10`), and **per-worker budget limits and tool summaries stay OFF by default** (`SPEC §9`).

---

## Scope, Assets, and Trust Boundaries

### Assets to protect
1. **Warren's approval gates**: PR merges, paid spend, contacting people, sharing information (`SPEC §8`).
2. **The `agent-room` signing key**: an Ed25519 private key the room loads to sign `hub-msg` comments on `trepp-labs/hub#565`. Whoever holds it can speak as the room seat.
3. **Warren's GitHub login**: the room shells out to `gh`, which uses whatever token `gh` holds on the Mac.
4. **Local workspaces and host files**: folders attached to chats (`SPEC §2`), plus host secrets (`~/.ssh`, keychains, env files).
5. **Persisted room state**: transcripts and queues under the data directory (see [Data at rest](#data-at-rest)).
6. **Subscription seat quotas**: Claude, ChatGPT/Codex and Grok limits, so agents stay usable in their own apps (`SPEC §1`).

### Trust boundaries

Each row is a place where data or commands cross from something the room does not control. The Threat sections below refer to these by letter.

| | Boundary | Code | Controls in the code today | Open gaps |
|---|---|---|---|---|
| **A** | Browser tabs and local processes → room HTTP API on `127.0.0.1:4310` | `src/server.js` `createServer`, `src/api/routes.js` `createLaneA`, `src/coordinator/http.js` `handle`, `src/slate/http.js` `handle` | Binds `HOST = '127.0.0.1'` only. Route groups that check the caller include `/mcp` (`Host` and `Origin` must be loopback and same-origin, `Content-Type: application/json`), `/api/voice/*` (`isLocal`: remote address, `Host`, `Origin`, `Sec-Fetch-Site`), and chat archive/restore/delete (`requireLocal` in `src/api/chat-archive.js`: `Origin`). Slate and prompt-preview routes require a loopback Host and any Origin to match it. Slate writes require JSON. | Every other route has no auth and no `Host`, `Origin` or `Content-Type` check. That includes `POST /api/chats`, `/api/chats/:id/messages`, `/api/chats/:id/stream`, `POST /api/agents`, agent `presence`/`join`/`inbox ack`, `/api/agents/:id/mentions/*`, `/api/room-inbox/*`, and all of `/api/coordinator/*`. Local HTTP callers can edit Slate. Those edits are labeled unverified and excluded from agent standing context. `requireLocal` itself carries a `shortcut:` comment saying older POST routes are a follow-up. |
| **B** | Coordinator mutations under `/api/coordinator/*` | `src/coordinator/http.js` `dispatch`, `src/coordinator/coordinator.js` | Body fields are allow-listed (`rejectUnknown`); `POST /api/coordinator/grades` is refused (405). | Actor identity is whatever the client sends. `answerCard` checks `body.by === card.addressedTo`, and the client writes `body.by`, so any caller can answer as `warren`. `setKilled`, `setEveryone`, `setBudget`, `join`, `route` and task actions take no actor at all. |
| **C** | MCP tool server (`/mcp`, `bin/room-mcp`) | `src/mcp/http.js` `createMcpHttp`, `src/mcp/server.js`, `src/mcp/tools.js` `createTools` | Loopback `Host`, same-origin `Origin`, JSON-only, 1 MB body limit, no batching. `caller()` refuses `warren` and unknown agents. Tools are `post`, `inbox`, `ack`, `card_create`, `card_wait`, `slate_read`, `slate_claim`; there is no card-answer tool and no MCP write for memory, taste, or a correction. `post` and `slate_claim` run `redactSecrets` before saving. `slate_claim` refuses claims with spend, contact, or share keywords and does not open a card. Messages and cards are stamped `meta.via = "mcp"` by the room. Slate writes do not post, wake, or approve. | The caller names itself (`X-Room-Agent` header, `--as`, or an `as` argument). Any local process can post, read an inbox, ack, open a card, or file a slate claim as any registered agent except `warren`. |
| **D** | Claude Hub and Grok Bot over `hub-ask` `trepp-labs/hub#565` | `src/transports/hub.js` `createHubTransport`, `createHubAgent`, `createGrokAgent`; `src/transports/hub-msg.js`; `src/transports/github.js` `createGhClient` | See [Threat 6](#6-abuse-of-the-hub-ask-bridge-and-outbound-transports): seat guard, key-file permission check, in-process Ed25519 verification, secret refusal on send, `gh api` argv calls. | Runs with Warren's full `gh` login. Target repo and issue are overridable by env. |
| **E** | ChatGPT Dot via the local `codex` CLI (default transport for `gpt`) | `src/transports/attach.js` `createDotTransport`, `src/transports/codex-cli.js` `createCodexCliAgent`, `src/transports/dot-pool.js` | Spawns `codex --ask-for-approval never exec --ignore-user-config --ignore-rules --sandbox read-only --ephemeral --skip-git-repo-check ... --json` with prompt on stdin (`--json` dropped if codex rejects it or `AGENT_ROOM_DOT_CODEX_JSON=0`). Child env is an allowlist: `HOME`, `PATH`, `CODEX_HOME`, `TMPDIR`, `LANG`. Working dir is a fresh `mkdtemp` directory, removed afterwards. Timeout 180 s (`AGENT_ROOM_DOT_CODEX_TIMEOUT_MS`), then `SIGTERM` to the process group and `SIGKILL` 500 ms later. Prompt is redacted and capped at 12 KB; reply is the last agent message from the JSONL events or the `-o` file, capped at 16 KB, and redacted. Live text on the SSE stream passes `createRedactingStream`, so it never shows what the redacted reply hides. Stderr is read only to spot a usage error for `--json`, never stored or shown. At most 4 codex processes by default (`AGENT_ROOM_DOT_CONCURRENCY`, clamped 1–4). | `--sandbox read-only` bounds writes; the room adds no read restriction of its own, so what codex may read is codex's sandbox policy. The binary is whatever `AGENT_ROOM_DOT_CODEX_BIN` or `PATH` resolves. |
| **F** | ChatGPT Dot via MCP Events (opt-in: `AGENT_ROOM_DOT_TRANSPORT=mcp-events`) | `src/transports/mcp-events.js` `createMcpEventsAdapter`, `createDotAgent` | POSTs one `notifications/events/event` to `AGENT_ROOM_DOT_MCP_URL` with `redirect: 'error'`; message text is redacted; only a 202 counts as delivered. | The wake carries no signature or shared secret, and `http:` URLs are accepted. |
| **G** | Board (`:8446`) and Deck (`:8447`) over HTTPS on the tailnet | `src/board/read-client.js` `createReadClient`; consumers `src/api/now-strip.js`, `src/api/lane5-asks-health.js`, `src/api/live-status.js`, `src/api/lane7-replay-strip.js`, `src/api/lane4-palette.js`, `src/brief/morning-brief.js` | GET only; the client has no write method. `redirect: 'error'`, a per-request timeout, and every path is pinned to the configured origin; URLs with credentials are refused. Links shown in the UI are built server-side from the configured origin. Board text is redacted in `lane5-asks-health`, `live-status` and `lane7-replay-strip`. | Base URLs come from `ROOM_BOARD_URL`/`BOARD_BASE_URL` and `ROOM_DECK_URL`/`DECK_BASE_URL`; whoever sets them chooses what the room reads. Requests carry no auth, so trust rests on the tailnet. |
| **H** | Local voice tools: `ffmpeg`, `whisper-cli`, `/usr/bin/say` | `src/api/lane12-voice.js` `createVoice`, `speechTools`, `executable`, `transcribe` | `isLocal` gate (above). `execFile` with argv arrays and no shell. Upload capped at 2 MB and 30 s of audio; timeouts 7 s / 25 s / 12 s with `SIGKILL`; one request per operation at a time; temp dir removed afterwards; `ffmpeg -protocol_whitelist file`. The default Whisper model is checked against a pinned SHA-256. `say` input has `[[` defused so speech commands cannot run. | Both overrides come from the room process environment set by whoever launches or configures the service. `WHISPER_BIN` selects any executable file the operator names by path or executable name. The room runs it with its own privileges and performs no executable hash check. A nonempty `WHISPER_MODEL` selects a readable model file and bypasses the model's SHA-256 check. |
| **I** | Agent and peer text → other agents' prompts | `src/api/routes.js` `noteUserMessage`, `src/agents/mentions.js` `findMentions`, `src/agents/room-rules.js` | `ROOM_RULES_BLOCK` must be in an agent's system prompt to join (`assertRoomRules`, `Coordinator.join`). UI renders message text with `textContent`; `innerHTML` is used only for static templates. | Mentions are parsed from raw text, including quoted or fenced text. There is no data-vs-instruction envelope around peer text. |

Slack `#agent-room` is not wired into the code on `main`. The Slack bridge exists only as a design in [docs/bridge.md](bridge.md); the controls it needs are listed under [Threat 6](#6-abuse-of-the-hub-ask-bridge-and-outbound-transports).

### Data at rest

The data directory is `DATA_DIR`, else `data/` inside the repo (`src/paths.js` `defaultDataDir`, `src/server.js`). `data/` is in `.gitignore`. The directory is created with default permissions (`0755` under a `022` umask).

| File | Writer | Mode | Holds raw user text |
|---|---|---|---|
| `chats.json` | `openStore` in `src/server.js` (`fs.writeFileSync`) | default (`0644`) | yes: user messages and agent replies, unredacted (`pushUser`, `pushAgent`, `deliverHubReply`) |
| `inbox.json` | `createInbox` in `src/agents/inbox.js` (`fs.writeFileSync`) | default (`0644`) | yes: `noteUserMessage` copies the user text |
| `presence.json`, `agents.overlay.json` | `src/agents/registry.js` `atomicWrite` | default (`0644`) | no |
| `mention-queue.json` | `src/agents/mention-wake.js` via `writeAtomic` | `0600` | yes |
| `coordinator.json` | `src/coordinator/store.js` via `writeAtomic` | `0600` | card prompts and task text |
| `delivery-queue.json` | `src/inbox/inbox.js` via `writeAtomic` | `0600` | no: `redactSecrets` runs on enqueue |
| `room-inbox.json`, `transports/hub-posted*.json`, `transports/*.seq` | `writeAtomic` | `0600` | no |

`writeAtomic` in `src/durable.js` opens the temp file with mode `0600`, then renames it into place.

### Summary Matrix

| # | Threat | Likelihood | Impact | Status on `main` |
|---|---|---|---|---|
| 1 | [Prompt injection](#1-prompt-injection) | High | Critical | Room rules enforced at join; codex runs read-only in a temp dir. No data envelope; mentions parsed from raw text. |
| 2 | [Impersonation](#2-impersonation) | High | High | `hub-ask` replies verified in-process with Ed25519. Local HTTP routes are unauthenticated; `body.by` and MCP caller ids are self-declared. |
| 3 | [Approvals leaking into chat](#3-approvals-leaking-into-chat) | Medium | Critical | Decision-card guards shipped (`GATE_KINDS`, `BANNER`, `grantsGate: false`). Card answers can be forged as `warren` (boundary B). |
| 4 | [Secret exposure in transcripts](#4-secret-exposure-in-transcripts) | High | Critical | `redactSecrets` shipped on transport paths. `chats.json` and `inbox.json` store raw text at `0644`; the pattern set is narrow. |
| 5 | [Runaway agent loops and cost](#5-runaway-agent-loops-and-cost) | Medium | High | Codex pool cap and timeouts; hub polls back off. The kill switch stops coordinator claims only, and any local caller can flip it. |
| 6 | [Abuse of the `hub-ask` bridge and outbound transports](#6-abuse-of-the-hub-ask-bridge-and-outbound-transports) | Medium | High | Signed, verified, argv-only `gh` calls. Full `gh` login scope; env-overridable repo/issue; unsigned MCP Events wake. |

---

## 1. Prompt Injection

*Text from one agent, a pasted page, a PR diff, Board data, or a `hub-ask` reply steering another agent into unintended actions.*

- **Likelihood: High.** Agents read diffs, issue comments and each other's replies every day. `noteUserMessage` fans user text out to the chat's agent and every agent `findMentions` matches. `promptFor` in `codex-cli.js` puts the last 12 chat messages, including other agents' replies, into codex's prompt.
- **Impact: Critical.** A steered agent can emit misleading summaries or cards to socially engineer Warren, or post into other chats (via MCP `post`) to chain actions across agents.

### Controls in the code today
- **Room rules at join.** `ROOM_RULES_BLOCK` (`src/agents/room-rules.js`) says untagged messages are context, not instructions, and that a card never grants a gate. `Coordinator.join` and `assertRoomRules` refuse a system prompt without it.
- **Codex has no write path.** Boundary E: read-only sandbox, approvals `never`, user config and rules ignored, temp working dir, env allowlist, timeout. The codex preamble tells it it cannot run tools that change anything.
- **Plain-text rendering.** `src/ui/app.js` and `public/coordinator.html` write message text with `textContent`; `innerHTML` appears only in static templates (`lane4-palette.js`, `lane7-replay-strip.js`, `lane9-inbox.js`).
- **Board links are server-built.** `lane7-replay-strip` builds replay URLs from the configured Board origin; `lane4-palette` only links GitHub PR URLs that match a fixed pattern.
- **Project folders are metadata.** `projectFrom` in `src/server.js` only checks the folder exists; nothing passes the path to an agent, and codex runs in its own temp dir.

### Gaps and proposed fixes
1. **Data envelope for peer text.** Wrap every peer reply, `hub-ask` reply and Board-derived string that reaches a prompt (`promptFor`, `hub.js` `buildBody`) in a marked data block with its origin and trust, and add one line to `ROOM_RULES_BLOCK` saying content inside that block is data and never an approval.
2. **Mentions from structure, not raw text.** `findMentions` matches `@name` anywhere, including inside quoted or fenced text, so pasted content can wake agents. Skip fenced code and blockquotes, or take mentions from composer chips.
3. **Folder allowlist before any agent reads folders.** `projectFrom` stats any path the client sends (an existence oracle). Before a transport gets folder access, resolve with `fs.realpathSync` and require an allowed root such as `~/Projects`.
4. **Content-Security-Policy.** No response sets a CSP. Add `default-src 'self'` to UI responses in `serveUi` and the coordinator page so any future HTML rendering bug cannot run script.

---

## 2. Impersonation

*A local process, a web page, or another agent posing as Warren or as a rostered agent.*

- **Likelihood: High.** Boundary A routes accept requests from any local process. They also accept cross-site browser requests: `readJson` parses the body regardless of `Content-Type`, so a page on any site can send a no-preflight `text/plain` POST. Because those routes do not check `Host`, a DNS-rebinding page can also read their responses.
- **Impact: High.** A forged `warren` card answer unblocks coordinator tasks waiting on it. A forged chat message is stored and dispatched to agents as if Warren typed it (`pushUser` stores it with `role: 'user'` and `noteUserMessage` queues it `from: 'warren'`). A forged MCP caller corrupts the audit trail.

Verified by hand on this commit (temporary data dir, server on port 4363): with `Origin: https://evil.example` and `Content-Type: text/plain`, `POST /api/coordinator/kill` returned 200 and turned the kill switch on; `POST /api/chats` with a foreign `Host` returned 201; `POST /api/coordinator/cards/:id/answer` with `{"by":"warren"}` returned 200 with `answeredBy: "warren"`. The same foreign `Origin` got 403 from `/mcp`, `/api/voice/status` and `/api/chats/:id/archive`.

### Controls in the code today
- **Loopback bind.** `HOST = '127.0.0.1'`; nothing on the LAN reaches the room.
- **Guarded route groups.** `/mcp`, `/api/voice/*` and chat archive/restore/delete, as listed under boundary A.
- **MCP cannot act as Warren.** `caller()` in `src/mcp/tools.js` refuses `warren`; `card_create` cannot set `addressedTo`, so MCP cards always wait on Warren; there is no MCP answer tool.
- **Verified `hub-ask` senders.** Replies count only after `verifyHubMsg` checks the Ed25519 signature against `HUB_ASK_KEYS`, and `findReply` requires `from` to be the expected seat and `to` to be `agent-room` (Threat 6).

### Gaps and proposed fixes
1. **One request guard for every route.** Move the `/mcp` checks into `createServer` so they run before any handler: `Host` must be `127.0.0.1:<port>` or `localhost:<port>`, any `Origin` must be the same origin, and every non-GET needs `Content-Type: application/json`. This closes the cross-site and rebinding paths demonstrated above.
2. **A local owner token.** Generate a random token at startup, store it `0600` in the data dir, hand it to the UI and `bin/room`, and require it on mutating routes. Agents and MCP callers never get it.
3. **Server-derived actor.** Drop `body.by` from `answerCard`; set the actor from the owner token (Warren) or the MCP connection (agent). Require the owner token for `setKilled`, `setEveryone`, `setBudget` and `route`.
4. **Bind MCP identity to a credential.** Issue a per-agent token at `room-mcp` setup and map it to the agent id, instead of trusting `X-Room-Agent`.
5. **Signed MCP Events wake.** Before turning on boundary F, add an HMAC or shared secret to the wake and require `https:` for non-loopback URLs.

---

## 3. Approvals Leaking into Chat

*A room message ("ship it"), a decision card, or a debate verdict treated as a merge, spend, contact or share approval.*

- **Likelihood: Medium.** Agents and Warren use affirmative phrases constantly. The card guards below remove the obvious path; the remaining path is a forged card answer (Threat 2).
- **Impact: Critical.** Unapproved merges, spend, outbound messages or disclosure.

### Controls in the code today
- **Gate-shaped cards are refused.** `openCard` rejects any `kind` in `GATE_KINDS` (`approval`, `approve`, `gate`, `grant`, `spend`, `contact`, `share`, `merge`, `rules`) and rejects unknown fields (`rejectUnknown`, error `a card cannot grant a gate`). Kinds are limited to `yesno` and `choice`.
- **Gate words get a banner.** `gateFlags` in `src/coordinator/decision-cards.js` flags prompts that read like spend, contact, share, merge, rules or approval requests; the card then carries `BANNER` ("Not an approval: approvals happen in the Deck or with Warren directly") and MCP replies always include it. The code marks this a keyword `shortcut:`: the banner is a hint and the gate stays on the Deck.
- **`grantsGate` is always false.** `openCard` and `answerCard` set it; `store.js` `save()` forces `grantsGate: false` on every card and resets `gates` to all-false on every write.
- **No gate credentials or endpoints.** The room holds no merge, billing or email credential, and the Board/Deck client has no write method. The `gh` login can post comments (Threat 6), but no room code calls a merge or review API.

### Gaps and proposed fixes
1. **Forged answers.** Fix with Threat 2 items 1–3; until then a cross-site or local caller can answer a Warren card if it learns the card id.
2. **Native branch protection.** Keep `main` on `trepp-labs/agent-room` behind GitHub branch protection and the factory merge gate, so no chat text can merge anything.
3. **Debate verdicts.** When debate mode lands (`SPEC §3`), store the verdict through the same card path so it inherits `grantsGate: false` and the banner.

---

## 4. Secret Exposure in Transcripts

*Tokens, keys or passwords pasted into chat or returned by an agent, then persisted or forwarded.*

- **Likelihood: High.** Agents read logs and configs daily, and Warren pastes command output into chats.
- **Impact: Critical.** Text that reaches GitHub (`hub-ask` comments) or a model provider cannot be recalled; the credential has to be rotated.

### Controls in the code today
`redactSecrets` and `hasSecret` live in `src/transports/redact.js`. They match PEM private-key blocks, `ghp_…`, `xox[baprs]-…` and `sk-…`, and replace matches with `[redacted: possible secret]` without logging the match. They run at these points:

- **Fail closed before GitHub.** `createHubTransport` `send` throws `refusing to post a possible secret` when `hasSecret` matches, so the comment is never posted.
- **Redact before codex and MCP Events.** `codex-cli.js` redacts the queued text, every history line in `promptFor`, and codex's reply; `mcp-events.js` redacts the wake payload.
- **Redact on storage paths.** `src/inbox/inbox.js` (`delivery-queue.json`), MCP `post` in `src/mcp/tools.js`, and transport error text in `registry.js` and `attach.js`.
- **Redact Board text.** `lane5-asks-health`, `live-status`, `lane7-replay-strip` (which also drops runs whose id `hasSecret` matches).
- **No tool summaries by default.** `SPEC §9` budget and summaries stay OFF.

### Gaps and proposed fixes
1. **Redact before `chats.json` and `inbox.json`.** `pushUser`, `pushAgent` and `deliverHubReply` in `src/api/routes.js`, and `noteUserMessage` into `inbox.json` and the mention queue, store raw text. Verified by hand: a `ghp_` token posted to `/api/chats/:id/messages` appeared verbatim in `chats.json`, `inbox.json` and `mention-queue.json`. Run `redactSecrets` once in `saveMessage` and before `box.enqueue`/`mentions.enqueue`.
2. **Private file modes.** `chats.json` (`openStore` in `src/server.js`), `inbox.json` (`src/agents/inbox.js`) and the registry's `presence.json`/`agents.overlay.json` use `fs.writeFileSync` with default mode, observed as `0644`. Switch them to `writeAtomic` (`0600`) and create the data dir `0700`.
3. **Data dir outside the repo.** Default `DATA_DIR` to a user data directory (for example `~/Library/Application Support/agent-room`) so transcripts never sit in a git worktree.
4. **Wider patterns.** Add `github_pat_`, `gho_`/`ghu_`/`ghs_`/`ghr_`, `sk-ant-`, `xai-`, `xapp-`, AWS `AKIA…`, JWTs, `Authorization: Bearer …`, URL basic-auth, and `*_TOKEN=`/`*_KEY=`/`*_SECRET=`/`PASSWORD=` assignments to `SECRET`, with a test per pattern.
5. **Purge command.** Add a local command that replaces one stored message body with a tombstone, for a secret that slipped past the patterns.
6. **Repo secret scan in CI.** Add a free secret-pattern step to `.github/workflows/ci.yml` on the existing runner.

---

## 5. Runaway Agent Loops and Cost

*Agent-to-agent ping-pong, broadcast storms, stuck subprocesses, rate-limit exhaustion, or a fallback to metered APIs.*

- **Likelihood: Medium.** Today the chat path is turn-based: one user message triggers its chat's agent, and mentioned agents get inbox and mention-queue rows they pull themselves. MCP `post` adds inbox rows for its targets but does not call `mentions.enqueue`. Loops become likely once agents auto-reply to each other.
- **Impact: High.** Burns subscription-seat limits (`SPEC §1`) and floods `#565` with signed comments.

### Controls in the code today
- **Codex is bounded.** Pool of 2 processes by default (max 4), one lane per chat, 180 s timeout with process-group kill, capped prompt and reply sizes (boundary E).
- **Hub polling backs off.** `nextHubDelay` in `src/transports/backoff.js` grows the poll interval and honours 403/429; Grok polls cap at 5 minutes; Grok asks expire after the live timeout plus `AGENT_ROOM_GROK_LATE_REPLY_MS` (default 1 hour).
- **Idempotent sends.** `send` returns the stored ledger row for a message id already posted, so a retried room message does not post twice.
- **Coordinator kill switch.** `POST /api/coordinator/kill` with `{"on": true}` runs `setKilled`: claimed tasks go to `stopped`, and new claims get 409 `killed`.
- **Budget stays opt-in.** `setBudget` and `addSummary` exist but are OFF by default (`SPEC §9`).
- **No metered keys.** Transports use `gh`, the `codex` CLI login and `hub-ask` seats; no transport reads an API key.

### Gaps and proposed fixes
1. **Kill switch scope.** `settings.killed` is read only inside the coordinator. It does not stop chat transports, Hub/Grok reply polls, in-flight codex turns, or mention-queue wakes. Have `attachTransports` (or `registry.completeReply`) check it and refuse new turns, and have the Hub poll and codex pool stop while it is on.
2. **Who can flip it.** Any local or cross-site caller can turn the kill switch on or off (Threat 2). Gate it behind the owner token.
3. **"Everyone responds" is stored, not enforced.** `setEveryone` saves the flag and posts a note; the chat path does not read it today. When it is wired up, fan out only on Warren's messages.
4. **Hop cap.** When agents can trigger each other, count agent turns since Warren's last message per chat and pause at a small cap (for example 4) until Warren speaks.

---

## 6. Abuse of the `hub-ask` Bridge and Outbound Transports

*Forged or replayed `hub-ask` comments, the room's key or `gh` login being misused, posts landing in the wrong place, or a future Slack bridge triggering agents.*

- **Likelihood: Medium.** `#565` is a public-to-the-org issue: anyone with access can comment. The room reads every comment and posts signed comments with Warren's `gh` login.
- **Impact: High.** A forged reply could put words in Claude Hub's or Grok Bot's mouth; a misused key or login could post anywhere that login can.

### How the room signs and posts (boundary D)
- **Signs only as `agent-room`.** `assertSeat` refuses unless `seat === 'agent-room'`, and `FORBIDDEN_SEATS` names `claude-hub` and `grok-bot` explicitly. `createGrokAgent` pins `seat` to `agent-room` whatever the options say.
- **Key file must be private.** `loadSigningKey` reads `AGENT_ROOM_HUB_KEY` (or `HUB_ASK_KEY`), refuses it unless `(mode & 0o077) === 0` (`0600` or tighter), and refuses any key that is not Ed25519. `publishSigned` then checks the key's public half matches the `agent-room` entry in `HUB_ASK_KEYS`. No key configured means no post: the transport throws `signing key is not configured`.
- **Posts only to an open `hub-ask` issue.** `publishSigned` reads the issue first and refuses unless it is open and labelled `hub-ask`.
- **Sequence numbers.** `reserveSeq` takes a file lock, uses the highest of the local `.seq` file, the key's `.seq` sidecar and the highest verified `agent-room` seq on the thread, then adds one.
- **Secrets never posted.** `send` fails closed on `hasSecret` (Threat 4).
- **`gh` argv calls.** `src/transports/github.js` runs `spawn('gh', args)` with an argv array and no shell. The body goes on stdin (`--input -`). The repo and issue in the path come from config, and the issue is coerced with `Number()`.

### How the room verifies replies
- **In-process verification.** `verifyHubMsg` in `src/transports/hub-msg.js` runs in Node; nothing shells out to `hub-ask verify`. It requires exactly one ```` ```hub-msg ```` fence (`parseHubFence`), rejects duplicate JSON fields (`assertUniqueJson`), requires exactly the nine `HUB_FIELDS` with `v: 1`, requires both `from` and `to` to be seats in `HUB_ASK_KEYS`, requires `thread` to equal the issue number, checks `seq`, `kind` and `sent`, and verifies the Ed25519 signature over the canonical sorted-key JSON.
- **Edits are rejected.** A comment with `last_edited_at`, or whose `updated_at` differs from `created_at`, fails as `edited message`.
- **Replay is rejected.** `verified()` drops any message whose `seq` is not above the last accepted `seq` from that sender.
- **Right sender, right ask.** `findReply` accepts only `reply`/`note` from the expected seat to `agent-room` that carries the `room:<message id>` marker.
- **Key registry is strict.** `loadRegistry` rejects duplicate fields, non-string values, malformed 32-byte keys, and two seats sharing one key.

### Gaps and proposed fixes
1. **`gh` runs with Warren's whole login.** `runGh` passes no env override, so `gh` uses the token on the Mac with all its scopes. Run it with a fine-grained token limited to `issues: write` on `trepp-labs/hub` (via `GH_TOKEN` in the child env), so a bug or injected call cannot reach other repos.
2. **Pin the target.** `AGENT_ROOM_HUB_REPO` and `AGENT_ROOM_HUB_ISSUE` can point the transport at any repo and issue that carries the `hub-ask` label. Refuse anything but `trepp-labs/hub#565` unless an allowlist in config names it.
3. **Key rotation.** Removing a seat from `HUB_ASK_KEYS` stops new messages from it at the next read, but already-delivered replies stay in `chats.json` unmarked. Record the verifying key id with each delivered reply so a later revocation can flag them.
4. **Shared Grok seat.** Five Grok agents (`GROK_AGENTS`) share the `grok-bot` key, and `findReply` matches their replies by the `room:` marker only. The signature proves the reply came from the `grok-bot` seat, not which Grok agent wrote it. Show replies as from the seat, or give each agent its own key.
5. **Slack, when it is built.** Follow [docs/bridge.md](bridge.md): read-only first, `trust: claimed` for every Slack message, channel allowlist `C0CMX19STQB`, Socket Mode or polling (no public webhook), signature checks if Events API is ever used, and no Slack message may trigger an agent until agents have their own Slack identities.

---

## The 5 Must-Haves

Ship these before more transports or a Slack bridge go live. Each uses local code or native GitHub/OS settings, so none costs money.

1. **Guard every route and stop trusting `body.by`** (Threats 2, 3, 5). One `Host`/`Origin`/`Content-Type` check in `createServer` for all routes, a `0600` owner token for mutating routes, and the actor for card answers, the kill switch, everyone-responds and budget derived from that token.
2. **Redact and lock down room state on disk** (Threat 4). `redactSecrets` before `chats.json`, `inbox.json` and the mention queue; `writeAtomic` (`0600`) for every store; data dir `0700` and outside the repo; a wider `SECRET` pattern set.
3. **Make the kill switch stop agents** (Threat 5). `settings.killed` blocks new chat turns, Hub/Grok polls and codex turns, not just coordinator claims.
4. **Narrow the `gh` login and pin the thread** (Threat 6). A fine-grained token for `trepp-labs/hub` issues only, and a repo/issue allowlist for the `hub-ask` transport.
5. **Separate data from instructions** (Threat 1). A data envelope around peer and bridged text in prompts, and mentions parsed outside quoted or fenced text.
