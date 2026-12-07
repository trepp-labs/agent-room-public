# Coding agents over ACP

ACP is the [Agent Client Protocol](https://agentclientprotocol.com): JSON-RPC 2.0 over stdio, one JSON object per line. An editor (the client) starts a coding agent as a subprocess and drives it with `initialize`, `session/new` and `session/prompt`.

The room is the ACP client. It lets Warren talk to a coding agent from the room.

## Flow

```
Warren -> Room -> coding agent (a new local subprocess, one per room session)
```

- Each session starts a **new** local agent process. It is not the Hub, and it is not a seat on hub-ask (see [bridge.md](bridge.md) and [transports.md](transports.md) for those).
- The room sends Warren's text with `session/prompt`. The agent streams `session/update` back. The room shows it live over SSE.
- The agent asks the room for files, terminals and permission. The room answers.

## Install an agent

Nothing is bundled. The room spawns whatever binary is on `PATH`. The list lives in [config/acp-agents.yaml](../config/acp-agents.yaml). If a binary is missing, starting a session fails with 409 and the room shows its install line.

| Agent | Binary | Install | Sign in |
|---|---|---|---|
| Claude Code | `claude-agent-acp` | `npm install -g @agentclientprotocol/claude-agent-acp` | `claude` (Claude Code login) |
| Codex | `codex-acp` | `npm install -g @agentclientprotocol/codex-acp` | `codex login` |
| Cursor | `cursor-agent acp` | `curl https://cursor.com/install -fsS \| bash` | `cursor-agent login` |

- Both npm adapters are Apache-2.0, from [agentclientprotocol/claude-agent-acp](https://github.com/agentclientprotocol/claude-agent-acp) and [agentclientprotocol/codex-acp](https://github.com/agentclientprotocol/codex-acp).
- `claude-agent-acp` pulls `@anthropic-ai/claude-agent-sdk`, which comes under Anthropic's own terms. So it stays out of `package.json`. Warren installs it himself.
- `codex-acp` ships its own `@openai/codex`. Set `CODEX_PATH` to use a different Codex binary.
- Cursor's ACP server is built into its CLI (`agent acp` in Cursor's docs). Use the name `cursor-agent`: on this Mac, `agent` on `PATH` is a different tool. Cursor advertises the `cursor_login` auth method. The catalog entry's `auth: cursor_login` makes the room call `authenticate` with it before `session/new`. The room only calls the method a catalog entry names, so it never starts a new sign-in.

## Login, never an API key

The room removes these variables from the agent's environment before it starts:

the API-key, auth-token and base-URL variables of Anthropic, OpenAI, Codex and Cursor (the full list is `STRIPPED_ENV` in [src/acp/agents.js](../src/acp/agents.js)).

So each agent falls back to its own local login (a subscription), never a metered key. Sign in once with the command in the table above.

## Scratch directory

Each session runs in its own scratch directory: `<DATA_DIR>/acp/<session id>`. When `DATA_DIR` sits inside a git repo, it uses `<os tmpdir>/agent-room-acp/<session id>` instead. The agent never starts inside this repo.

The agent still runs as Warren, so it loads his own user-level setup: for Claude Code that is `~/.claude` settings, hooks, skills and `CLAUDE.md`. The live run showed this. The scratch directory keeps it out of a repo; it does not give it a blank profile.

## What the room confines, and what it does not

The room confines only the requests the agent sends **to the room**:

- `fs/read_text_file` and `fs/write_text_file`: the path must resolve inside the session's scratch directory, or the request fails.
- `terminal/*`: commands run with the scratch directory as their root, a cleaned environment, an output limit and a time limit. Cancel and close kill them.

The room does **not** confine the agent's own built-in tools. Claude Code, Codex and Cursor read files, edit files and run shell commands in their own process, with their own sandbox rules. The room cannot see or stop those calls directly. The **permission card** is the gate: when an agent asks before a tool runs, Warren decides.

**Redaction of streamed text.** A reply arrives in chunks, and a key can be split across them. So the room holds back the end of each chunk that could still be part of a key, and redacts it together with the next chunk of the same stream. That end is a trailing run of key-like characters (up to 16 000; past that, its last 200), or a private key block whose END line hasn't arrived yet.

Held text goes out when that same agent or sub-agent does its next thing (a tool call, a permission request, a switch between thinking and replying), at the end of the turn, on close, or after a 500 ms pause. So the last word can lag one chunk behind. Events from a different sub-agent, terminal output and the room's own events (an answered card, a timeout, a cancel) never release it.

## Permission cards

When the agent sends `session/request_permission`, the room opens a card with the tool call (title, kind, input, files) and the agent's options (`allow_once`, `allow_always`, `reject_once`, `reject_always`).

- Every card carries this banner: "Not an approval — this only answers the coding agent's tool request. TOP DAWG merges when CI is green on the exact head with an approving verdict and a checker pass; Warren is asked only for locked files, changed existing tests, or holds. Deploys and Deck approvals still need Warren on the Deck."
- A card answers one tool request. It is never a merge, deploy or Deck approval, and no gate may read it as one.
- A card stays open for 5 minutes (`permissionTimeoutMs`, default 300000). Then it times out as a **reject**: the room picks the first `reject_once` option (else `reject_always`). With no reject option, the outcome is `cancelled`. Status becomes `timed-out`.
- Card status is `open`, `answered`, `timed-out` or `cancelled`.
- An agent only asks in a mode that asks. Warren's own Claude Code settings may pick `auto`, which asks for nothing, so the Claude entry sets `mode: default` and the room calls `session/set_mode` right after `session/new`. A `mode` the agent does not offer is skipped, and the session's `ready` state carries a `warning` saying so. Codex and Cursor have no `mode` set yet: they follow their own approval settings until someone checks their mode ids and adds one.

## Cancel and close

- **Cancel** sends `session/cancel`. Open cards are answered `cancelled`. The agent ends the turn with stop reason `cancelled`. The session stays, so Warren can send the next prompt.
- **Close** ends the session. The agent runs in its own process group, so SIGTERM goes to the whole group, then SIGKILL after 2 s. When the agent exits, anything left in its group is killed, including a child that ignores SIGTERM. Every terminal is killed too. Stopping the room closes all sessions.
- **Cleanup:** the room keeps the 20 most recent ended sessions for review. When an older one drops out, its scratch directory moves to a sibling archive, `<DATA_DIR>/acp-archive/<session id>` (or `<os tmpdir>/agent-room-acp-archive/<session id>`). It is never deleted, because the agent's work may be in it. Nothing trims the archive; delete it by hand when you no longer need it.

## HTTP endpoints

All on `127.0.0.1`. Every POST must send `content-type: application/json` (else 415) and a localhost `Host` header (else 403).

| Method | Path | Body | Reply |
|---|---|---|---|
| GET | `/api/acp/agents` | | `[{ id, name, command: [..], installed, install, note }]` |
| GET | `/api/acp/sessions` | | list of sessions |
| POST | `/api/acp/sessions` | `{ agent }` | 201 snapshot; 409 `{ error, install }` when not installed |
| GET | `/api/acp/sessions/:id` | | snapshot `{ id, agent, cwd, state, stopReason, createdAt, title, events }` |
| POST | `/api/acp/sessions/:id/prompt` | `{ text }` | 202 `{ ok: true }`; output streams over SSE |
| POST | `/api/acp/sessions/:id/cancel` | `{}` | 200 |
| POST | `/api/acp/sessions/:id/permissions/:cardId` | `{ optionId }` | 200 card |
| POST | `/api/acp/sessions/:id/close` | `{}` | 200 |
| GET | `/api/acp/events` | | SSE, `event: acp` |

Every event text passes through the room's secret redaction before it is stored or sent.

## Add a custom agent

Any agent that speaks ACP over stdio works. Add one block to [config/acp-agents.yaml](../config/acp-agents.yaml):

```yaml
- id: myagent
  name: My Agent
  command: [my-agent, --acp]
  install: "how to install my-agent, in one line"
  note: "optional: login, limits"
```

- `command` is a flow list: the binary, then its arguments. It is never a shell string, so there is no quoting, piping or `~`.
- The binary must be on `PATH` for the room process.
- The agent must sign in on its own. The room strips the API key variables above, so a key-only agent will not work unless it reads its key from its own config file.
- The [ACP agents list](https://agentclientprotocol.com/get-started/agents) shows which agents speak ACP and how to start each one.
