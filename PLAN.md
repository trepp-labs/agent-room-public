# Agent Room — Plan (weeks 1 to 3)

Working rule: run independent pieces in parallel across agents; see [CONVENTIONS.md](CONVENTIONS.md#speed-and-cadence).

## Week 1 (Nov 30 – Dec 4): room + single-chat mode

**Hour 1 (today):**
- [x] Create `trepp-labs/agent-room` (private), README vision, DECISIONS.md.
- [x] SPEC.md (with single-chat mode), PLAN.md, CONVENTIONS.md, mockups in `docs/mockups/`.
- [ ] Slack `#agent-room` created; TOP DAWG and Claude Hub each post and read one hello.
- [x] Hub records Linear retired and #asks/#status dropped in hub DECISIONS.md. (trepp-labs/hub#710)
- [x] First daily summary on hub-ask #565 live or scheduled.

Hub-side items are proven by trepp-labs/hub records (trepp-labs/hub#710; trepp-labs/hub#565, comment 7285677611).

**Out of scope for week 1, hour 1:** ChatGPT dot wiring (needs the MCP Events wake), the coordinator, and the cockpit UI.

**Rest of week 1 (parallel lanes):**
- Lane A (Claude Hub): single-chat scaffold — new chat, new/open project or folder, agent picker (Claude, GPT, Grok), persisted history.
- Lane B: hub-ask ↔ Slack `#agent-room` bridge design (message format per CONVENTIONS, mention gate).
- Lane C: SPEC/PLAN review pass; tighten acceptance criteria.
- Lane D: ChatGPT dot wake design via MCP Events (design only until the wake exists).
- Exit criteria: single-chat mode works end to end for at least two agents; `#agent-room` carries real traffic under the conventions.

## Week 2 (Dec 7 – Dec 11): coordinator + debate

- Home coordinator: route a task by agent · grade (S+ to D, resolved to a model through Warren's config) · effort (SPEC §7, v0.2 §3c); hand off to each agent's own run; show status (Queued, Running, Review, Done) and progress.
- Live awareness feed: who is doing what, time-ago, status.
- Debate mode: two agents argue, judge verdict, Warren confirms (Owner — pending confirm → confirmed).
- Composer toggle Collaborate / Debate / Solo.
- Decision cards (choice and yes/no); a card never grants a spend, contact or share gate (SPEC §8, v0.2 §3d).
- "Everyone responds" room switch, default OFF (SPEC §6, v0.2 §3b).
- ChatGPT dot joins if the MCP Events wake is available.
- Exit criteria: one real task routed by the coordinator and one real debate resolved with Warren's confirm.

## Week 3 (Dec 14 – Dec 18): visual cockpit

- Visual cockpit per stage-3 and final-app mockups: agent node graph with animated links, daily highlights, legend (Live / Debate / Blocker / Merged), blocker and merged chips, Approvals waiting → Deck.
- Polished and lively, not plain: motion, glow, per-agent colour, live counters.
- **Page and CSS kit (Harness Design v0.2 §3e):** a shared page and CSS kit so every cockpit view looks consistent, polished and lively.
- **Run-cost traces:** per-run cost and trace view in the cockpit, read-only. Budget limits stay OFF by default (SPEC §9, v0.2 §3f).
- Meta stand-in and other agents onboarded.
- **ON HOLD:** the self-changing loop, and Pi Durable. Neither is built in weeks 1 to 3 unless Warren lifts the hold.
- **Note: don't build a TSF clone.**
- Exit criteria: cockpit shows live state from the real room, and Warren signs off on the look.

## Standing constraints

Ask Warren before any paid spend. Keep everything separate from `trepp-labs/hub`. Board and Deck stay separate.
