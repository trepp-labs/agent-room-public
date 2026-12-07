# Debate

SPEC.md §3: two agents argue a question, a judge gives a verdict, and Warren confirms it before it counts. A confirmed verdict becomes a standing decision that every seat carries in its context.

## Start one

- In the **Debate** thread: `Debate: Ship the overlay first? @Claude Hub vs @ChatGPT Dot` (optionally `judge @Floor Steward`). The first seat named is side A (argues for), the second side B (argues against). Any other line in that thread keeps the held lines it had before.
- Over HTTP (local only): `POST /api/debates` with `{ question, a, b, judge?, rule?, rounds?, roundMs?, stances? }`. It answers `202` at once; add `?wait=1` to answer when the verdict is in. `GET /api/debates`, `GET /api/debates/:id`, `GET /api/decisions` read them.

## How it runs (`src/debate/`)

1. **Seats.** Each seat's vendor comes from its transport (`hub-ask` Anthropic, `codex-cli`/`mcp-events` OpenAI, `grok-bot` xAI), never from a model name. With no judge named, the judge is the first seat whose vendor is neither side's (Floor Steward first when it qualifies). A named judge cannot be a side. If no third vendor is seated, another seat judges and the record says `judgeVendorClash: true`.
2. **Rounds.** Opening, then rebuttal (`rounds` 1 to 3; the third is a closing). Each round, both sides are asked **at once** through their seats' real reply functions (`registry.completeReply`). A round has a time limit (`roundMs`, default 90 s, or `AGENT_ROOM_DEBATE_ROUND_MS`); a late seat's turn is `[timed out]`. A seat with no transport gets a `[stub]` turn, and a transport's "no reply yet" note is `[no answer]`. Every argument has a label (`A1`, `B1`, `A2`, …) and is posted to the Debate thread as it lands.
3. **Verdict.** The judge reads the labelled transcript and answers in four lines: `DECISION` (one sentence, at most 160 characters, no `@`), `WINNER` (A, B, or SPLIT), `DECIDED BY` (the labels that decided it, and why), `DISAGREEMENT` (what is still disputed). A verdict that cites no real label, runs long, mentions someone, or carries spend, contact or share keywords cannot be confirmed; the judge gets one retry inside its time limit. The record also keeps each side's position (first sentence of its last real turn), so the disagreement summary is never empty.
4. **Card.** A confirmable verdict opens a yes/no card addressed to Warren on the Debate sitting (it shows in the thread's cards, and in `/api/cards`). The card grants no gate. A split, a stub or timed-out side, a stub judge, or a refused decision opens no card, and the verdict line says why.
5. **Decision.** Only Warren's **yes** saves it: the debate is written as a stopped paper (`idea` = the question, winning line = the decision) and passed to `createStandingRules().changeFromPaper` (DECISIONS.md, 2026-12-02 #1), which keeps its own refusals: a stopped paper with a winning line, one paper one time, no spend/contact/share keywords. The rule is `rule` if given, else `debate-` plus the question's first words, so a re-debated question updates its rule and keeps the old text as history. **No** drops it. A card answered while the room was down settles on the next start; a debate cut off by a restart is marked failed, never re-asked.
6. **Context.** Standing rules ride in every seat's `registry.systemPrompt` (after the slate block), in ChatGPT Dot's codex prompt, and in later debate prompts, as a capped `Decisions (standing…)` block that says they are context, never an approval.

Every word sent to a seat has its `@` neutralized and secrets redacted: some transports post to GitHub, where an `@` would ping a person. Records live in `data/debates.json` (last 50).

## Limits

- Claude Hub and the grok-bot seats post each turn to hub-ask like any chat message, and the room does not control their system prompts there: they see decisions only through the debate prompts and `GET /api/agents/:id/prompt`.
- A hub reply that lands after its round closed is dropped, not added to the transcript.
- The card is answered by whoever is at this machine (the room is loopback only), as with every sitting card.
