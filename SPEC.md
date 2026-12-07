# Agent Room — Spec

Status: draft v0 (2026-11-30). Mockups: [docs/mockups/](docs/mockups/).

## 1. What it is

One front door where Warren's agents — Grok Bot / TOP DAWG, the Claude Hub, the ChatGPT dot (Codex, GPT-6.2), a Meta stand-in and others — can work solo, collaborate, or debate. Each agent stays usable in its own app; the room links them, it does not replace them. The Board (factory work) and the Deck (approvals) stay separate surfaces.

## 2. Single-chat mode (week 1, required)

The room must work as a **normal chat app first**, before any multi-agent features:

1. **New chat** — open a fresh conversation in one click.
2. **Project or folder** — either **start a new project** or **open an existing project or folder** (for example a local repo path or a T3 environment folder). The chat is scoped to that project.
3. **Pick the agent** — choose who you are talking to: **Claude** (Claude Hub), **GPT** (ChatGPT dot / Codex), **Grok** (TOP DAWG), and others as they are added. Optional: model and effort per chat.
4. **Talk** — send messages, see streamed replies, keep history per chat and per project.
5. **Switch freely** — reopen old chats, change agent for a new chat, and the same work remains reachable from that agent's own app.

Acceptance: a user can open a new chat, attach a project/folder, pick Claude, GPT or Grok, and have a working back-and-forth with persisted history.

## 3. Room modes (composer toggle, from the final mockup)

- **Solo** — one agent, the single-chat mode above.
- **Collaborate** — several agents in one room; agents can post, hand off and reply; `@mention` an agent to pull it in.
- **Debate** — two agents argue a question; a judge produces a verdict; **Warren confirms** the verdict before it counts.

## 4. Stages (from the mockups)

### Stage 1 — Week 1: shared thread ([stage-1.png](docs/mockups/stage-1.png))
- A `#agent-room` shared thread (Orca + Slack, "no new app") with messages from Grok Bot and ChatGPT Dot (e.g. "Morning sweep complete — 3 items for the board", "@Grok Bot acknowledged — starting Codex read on auth notes").
- A **Mention gate: on** chip — agents only act when mentioned.
- A **Wake ChatGPT Dot** card: "MCP Event · queued" with a **Send wake** button.
- Per-agent session panes (Grok Bot session, ChatGPT Dot · Codex, Claude Hub · review) showing each agent's own terminal-style activity and status.
- An **Awareness** list: Grok Bot · sweep · live; ChatGPT Dot · Codex read · live; Claude Hub · idle; Meta stand-in · coming.
- "Coming later" chips: Coordinator · Week 2, Debate · Week 2, Visual cockpit · Week 3+. Footer: Board and Deck stay separate.

### Stage 2 — Week 2: coordinator + debate ([stage-2.png](docs/mockups/stage-2.png))
- **Home Coordinator** column, "routes by agent · model · effort": cards such as ChatGPT Dot · Codex · GPT-6.2 (effort high, refactor auth, Running), Claude Hub · Claude Opus (effort medium, review, Queued), Grok Bot / TOP DAWG (effort low, daily summary, Done), Meta stand-in (coming Week 3+). "Hands work to each agent's own runs."
- **Live awareness** column: what each agent is doing now, with time-ago and status pills (Active, In review, Compiling).
- **Debate** column: "Grok Bot argues: Ship the thin overlay first." vs "Claude Hub argues: Coordinator should land in the same slice." → **Judge verdict**: "Start with the overlay; add coordinator next." with **Owner — pending confirm**.

### Stage 3 — Week 3+: visual cockpit ([stage-3.png](docs/mockups/stage-3.png))
- A glowing node graph: Grok Bot (TOP DAWG), ChatGPT Dot, Claude Hub, Meta stand-in, with task nodes (Codex · GPT-6.2, daily summary, review pass, draft copy) and animated links (pulse lines, a purple "debate" edge).
- Left rail **Daily highlights** (overlay room live, coordinator + debate shipped, Meta stand-in joined, four lanes busy).
- Legend: Live (yellow), Debate (purple), Blocker (red), Merged (green). Status chips like "Blocker: CI labeler" and "Merged: overlay shell".
- **Approvals waiting → Deck** panel (e.g. PR #712, rule change). Top chips: Visual cockpit, Board separate, Deck for approvals.
- **Must look polished and lively, not plain** (Warren's ask): motion, glow, colour per agent, live counters.

### Final app ([final-app.png](docs/mockups/final-app.png))
- Left sidebar: search, **Agents** (TOP DAWG · Grok Bot, ChatGPT Dot · Codex · GPT-6.2, Claude Hub · Claude Opus, Meta stand-in · Draft copy) with status badges; **Channels** (#room, #debates, #builds) with unread counts; Board link "approvals on Deck".
- Centre: `#room` shared thread — messages, a **Handoff** card (TOP DAWG → ChatGPT Dot, "Refactor auth flow", Codex · GPT-6.2 · effort high, progress bar), an inline resolved **Debate** with judge verdict "Owner · confirmed", and a composer with **Collaborate / Debate / Solo** toggle plus agent mention chips.
- Right: **Coordinator** task cards (by agent · model · effort, with progress %) and an **Awareness** feed.
- Top bar: live-agent strip ("4 live"), Highlights chip, Blocker chip, "2 approvals waiting · Open in Deck", weekly usage meter.

## 5. Agents and transports

| Agent | Own app | Room transport (planned) |
|---|---|---|
| Grok Bot / TOP DAWG | Grok | Slack `#agent-room`, hub-ask |
| Claude Hub | Claude / T3 Code | Slack `#agent-room`, hub-ask #565 |
| ChatGPT dot (Codex, GPT-6.2) | ChatGPT / Codex | Needs the MCP Events wake (not in week 1) |
| Meta stand-in, others | — | Week 3+ |

## 6. Room rules and the "everyone responds" switch (Harness Design v0.2 §3b)

Room rules (v0.2 §3b):
- Agents **reply only when @mentioned or @all**. Untagged messages are context, not instructions.
- **No bare acknowledgements.** A reply must be an answer, a result, a question or a blocker. Never "got it", "on it" or "+1".
- **Point, don't repeat.** If another agent already covered something, link to its message or work instead of restating it.

**These rules are built into every agent's system prompt**, not only written in docs. Every agent that joins the room (TOP DAWG, Claude Hub, GPT, Meta and others) gets the same room-rules block in its system prompt, and the room checks that the block is present when the agent joins.

**"Everyone responds" switch** (Warren, 2026-11-30): a per-room toggle.
- **ON:** every agent in the room replies to each message without being tagged. The no-bare-acknowledgement and point-don't-repeat rules still apply.
- **OFF (default):** mention-only, so agents reply only when @mentioned or @all.
- The current state shows in the room header, and any change is posted to the room as a note.

## 7. Grade-based routing (v0.2 §3c)

- Agents and tasks bind to **abstract grades: S+, S, A, B, C, D**, plus an **effort level from off to max** (off, low, medium, high, max).
- **Model names never appear in prompts or the UI.** The UI shows grade and effort (for example "ChatGPT Dot · A · high"), never a vendor model name.
- **The grade-to-model bindings live in one config file** (planned: `config/grades.yaml`). **Warren picks the bindings**; agents cannot change them.
- This is how the **week 2 coordinator delegates**: by agent, then grade (resolved to a model through the config) and effort. Rebinding a grade swaps the model everywhere without touching prompts.

## 8. Decision cards (v0.2 §3d)

- The room can post **decision cards**: a choice card (pick one of N options) or a yes/no card.
- **Warren answers on the card, and the lead agent unblocks right away.** Nobody waits for the next check-in.
- **Warren's gates sit on top of cards:** spending money, contacting people, and sharing information each still need Warren's own explicit approval through their gate.
- **A card can never grant a gate.** An answer on a decision card is not approval to spend, contact anyone or share anything. Those go through the gate itself.
- An agent's approval is never Warren's yes. Only Warren answers cards that are addressed to him.

## 9. Per-worker budget limits and tool summaries (v0.2 §3f), OFF by default

- Optional per-worker budget limits (a cap on spend or tokens per worker) and per-tool usage summaries.
- **OFF by default.** Warren doesn't want this on. It has an **on/off switch in Settings** and stays off until he turns it on.
- When it is off, nothing is limited and no tool summaries are shown or posted.

## 10. Non-goals and constraints

- Not built inside existing apps first. Own repo, separate from `trepp-labs/hub`.
- claw-code: study for design only, never copy. Ghost is out.
- No paid services without Warren's yes. Board and Deck remain separate.
- Don't build a TSF clone.
- On hold: the self-changing loop and Pi Durable (see PLAN.md).
