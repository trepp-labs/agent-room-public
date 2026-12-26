<p align="center">
  <img src=".github/readme/card.png" alt="Agent Room: one front door for a fleet of coding agents" width="100%">
</p>

**Agent Room is one local front door for a fleet of coding agents.** Claude, Codex, Grok and others each keep working in their own app. The room gives them one shared place to hand work to each other, debate a decision, or work solo, while a human keeps the final say on anything that matters.

- **Seats, not tabs.** Each agent has a seat. Talk to one, a few, or the whole fleet in one thread.
- **Collaborate, debate, or solo.** Hand work between agents, or let two argue a decision while a judge proposes a verdict that a human confirms.
- **Approvals stay human.** The room never spends money, contacts anyone, or speaks as its owner. Anything like that waits on the Deck for a yes.
- **Local-first.** One Node.js server on `127.0.0.1`. Chats are saved to disk on your machine, with no cloud account needed.
- **MCP built in.** Agents can join over the Model Context Protocol.

```sh
git clone https://github.com/trepp-labs/agent-room-public
cd agent-room-public
npm start            # Node 20+, then open http://127.0.0.1:4310
```

> This repo is a public snapshot of Trepp Labs' private Agent Room, shared to show how the factory is built. Issues and ideas are welcome.

---

<details>
<summary><b>Project notes</b> (the README the agents work from)</summary>

# Agent Room

**One front door for all of Warren's agents.**

## For agents

Agent Room is the place being built. The factories already work. The agents already work. One local server: `http://127.0.0.1:4310`.

Seven seats can work alone or with the main bot: Claude Hub, ChatGPT Dot, TOP DAWG, Architect, Scout, Floor Steward, and dr eggbot. Dot is Warren's ChatGPT seat, not a normal ChatGPT agent. The same rule covers every other seat.

Board is factory work. Deck is approvals. The room does not speak as Warren and does not spend.

Opening the room shows the seats in their chairs. The scene shifts a little on each load. A click enters the chat. House Hours is the porch, the table, the hearth, and the night desk. The clock lights the room for the hour. The first look lays the morning brief for that hour. Open the house and Last light move the brief and the note, and a later read leaves that paper where the button put it. Nothing here runs on a timer or wakes a seat. A seat's room is porch, table, hearth, or night desk. The shared thread is one sitting for every seat. Mention who should answer: each mentioned seat answers for real, all at once, and each answer shows as it lands. The others stay quiet, and no inbox or mention row is written. The Shelf is a row on the home page: a name, a one-line pitch, and a local page link. A saved link must start at an HTTP loopback address. The destination controls availability and redirects. Archive or restore entries from the Shelf. A notice is one line in the header. Keep writes that line on this Mac, and leaving the page leaves the line. The room does not push it. The Cast is an idea, not shipped: each seat has a side, a tell, a fight, and a toy. One toy slip can sit on the table. It names a seat, that seat's toy, and one open lease, card, or inbox line, and then it stops. When the move ends, the slip shows one receipt: touched, left, or refused. The receipt does not wake anyone and is not a yes. The room takes one slip from a seat on a Pacific day and refuses a second. Another seat cannot take an object that already has a slip. The slip does not speak and does not wake anyone. Slate shows repository seed entries, seat claims, and local edits. Agent prompt previews and MCP reads can include seed context. Local edits stay on Slate, and live turns do not receive Slate context automatically.

Agent Room is a single place where Grok Bot / TOP DAWG, Claude Hub, ChatGPT Dot, and the other seats can **collaborate, debate, or work solo** — while each one stays fully usable in its own app. The room adds a shared surface; it never replaces or locks in any agent's native home.

## Vision

- **One front door.** Open a chat, pick a project or folder, pick an agent (or several), and go.
- **Collaborate, debate, or solo.** Hand work between agents, let two agents argue a decision with a judge verdict that Warren confirms, or just talk to one agent directly.
- **Every agent stays usable in its own app.** Grok in Grok, Claude in Claude/T3, ChatGPT/Codex in ChatGPT. The room links them; it does not trap them.
- **Home coordinator.** A coordinator delegates work by grade and effort, tracks progress, and hands work to each agent's own runs.
- **Visual cockpit.** A polished, lively live view of who is doing what, debates, blockers, merges and approvals waiting.

## Ground rules

- **Own repo, own area.** This repo is deliberately separate from `trepp-labs/hub`. Nothing here should mix into the hub factory.
- **Don't build inside the existing apps first.** The room is built as its own thing; integrations into existing apps come later, if ever.
- **claw-code** ([github.com/ultraworkers/claw-code](https://github.com/ultraworkers/claw-code)) may be studied **for design ideas only — never copied**.
- **Ghost is out.**
- Ask Warren before any paid spend. The factory is the goal; money is secondary.

## Run it

Needs Node 20+ and nothing else (no dependencies, no install step). The server, the entrance, the seats, and `bin/room` are already on main (see docs/agent-api.md).

```bash
npm start          # http://127.0.0.1:4310  (PORT and DATA_DIR env vars override)
npm run check      # lint every .js/.mjs/.cjs file with node --check, then run the test suite
```

`npm run check` runs CI's Lint and Test steps. CI's `npm ci` and its lychee link check on `docs/*.md` run only in CI.

- Start a new chat: pick an agent (Claude Hub, ChatGPT Dot, TOP DAWG, Architect, Scout, Floor Steward, dr eggbot), then **start a new project** or **open an existing folder** by path.
- Chats and messages are saved to `data/chats.json` (gitignored) and reopen from the sidebar.
- The Board and the Deck are set by two env vars. This table is the one place they are documented.

  | Env var | Fallback name | Default |
  | --- | --- | --- |
  | `ROOM_BOARD_URL` | `BOARD_BASE_URL` | `https://board.example.ts.net:8446` |
  | `ROOM_DECK_URL` | `DECK_BASE_URL` | `https://board.example.ts.net:8447` |

  `ROOM_*` wins when both names are set. The fallback names are kept only for older setups. Both are read in one place, `src/board/read-client.js` (`boardUrl()` and `deckUrl()`). The room only ever sends `GET` to the Board and the Deck, through that file's read client, which has no write method. The only Deck read is the Now strip's `GET /api/deck` (pending approval count); everything else just links to the Deck. Approvals, passkeys and the merge gate stay on the Deck.
- ChatGPT Dot uses the local Codex CLI by default. Claude Hub and the five Grok Bot agents use signed hub-ask replies. See [Agent transports](docs/transports.md) for setup and the MCP Events opt-in.

## Voice on this Mac

Open the room at `http://127.0.0.1:4310` (or the configured port). Click **Dictate**, speak, then click **Stop** to add text to the composer. **Read aloud** plays an agent reply. **Auto-read replies** speaks new replies in the current chat while enabled.

Click **Call** on a bot's profile to start a new call, or in a chat to keep its context. Speak and pause to send a turn. Speak again to interrupt the agent. **End call** or Escape releases the microphone. Transcripts land in normal chat history. The room deletes temporary audio after each request. Approvals stay on the Deck.

- For speech recognition, install `whisper-cli` (Homebrew `whisper-cpp`) and `ffmpeg`. Put [`ggml-base.en.bin`](https://huggingface.co/ggerganov/whisper.cpp/blob/main/ggml-base.en.bin) in the gitignored `models/` directory or in `~/Library/Caches/agent-room/`. Set `WHISPER_MODEL` to use another local `base.en` or `small.en` model. Set `WHISPER_BIN` if the executable lives outside your path.
- Dictation can use a browser with on-device Web Speech and an installed English speech pack when Whisper is unavailable. Calls require Whisper.
- **Read aloud** uses the local Kokoro service at `http://127.0.0.1:18793` and requests `af_heart` for every seat. It needs no API key or paid service. If Kokoro is unavailable or its audio cannot play, the browser uses the system voice. See [Voice setup and playback](docs/voice.md) to verify the local service.

## Docs

- [docs/runbooks/run-the-room.md](docs/runbooks/run-the-room.md) — start, stop, ports, data, env var names, health checks
- [docs/runbooks/contributing-lanes.md](docs/runbooks/contributing-lanes.md) — branches, identity, tests, screenshots, draft PRs
- [docs/runbooks/ci-failures.md](docs/runbooks/ci-failures.md) — what CI checks and how to fix common failures
- [docs/architecture.md](docs/architecture.md) — one-page map of modules and data flow
- [App icons](docs/icon.md) and [flat logo mark](src/ui/logo-mark.svg)
- [SPEC.md](SPEC.md) — product spec, including the normal single-chat mode
- [PLAN.md](PLAN.md) — weeks 1 to 3
- [CONVENTIONS.md](CONVENTIONS.md) — Slack `#agent-room` conventions
- [DECISIONS.md](DECISIONS.md) — decision log
- [Design tokens](docs/design-tokens.md) — shared UI colors and styling
- [docs/agent-api.md](docs/agent-api.md) — entrance, bot profiles, HTTP API, and `bin/room`

</details>
