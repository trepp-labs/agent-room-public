# Board activity in Agent Room

Awareness shows the latest Board activity for the seat group associated with each bot. Open a bot's space to see the group's matched activity and build rows. The group includes factory sessions and subagents that share its Board seat labels. The Board reports when an activity started in `agents[].since` and when it published the snapshot in `updated_at`.

| Room ID in `config/agents.yaml` | Board seat labels |
|---|---|
| `claude` (Claude Hub) | `claude`, `claude-hub`, `claude-session`, `claude-subagent` |
| `gpt` (ChatGPT Dot) | `codex`, `codex-sol`, `codex-astra`, `gpt`, `chatgpt-dot` |
| `grok` (TOP DAWG) | `grok`, `grok-bot`, `top-dawg` |

Activity matches the first word of `agents[].who` and groups related seats under one room bot. Build attribution uses the exact seat label in `now.build.rows[].title` before ` · ` for rows with kind `building`. Both matches ignore case and the optional `t3-` prefix. Ownerless reviews and other unmatched rows contribute to the Awareness summary. The Board caps its preview and reports additional rows in `now.build.more`. A bot with no matching rows can still have work outside that preview.

Set `ROOM_BOARD_URL` and `ROOM_DECK_URL` to override the Board and Deck origins (fallback names and defaults: [README, Run it](../README.md#run-it)). The server performs a credential-free `GET /api/status` to the configured Board with a three-second timeout. The Deck link opens the approvals list. All approval controls live on the Deck.

The browser polls the room's `GET /api/agent-live-status` every 15 seconds. The room shares a 10-second in-memory cache across tabs. A failed request displays **Board unreachable** and marks any cached data **Stale**. The room also marks stale rows, snapshots at least two minutes old, and degraded Board snapshots. When the Board flags a stale status source such as **Agent activity**, the room names it in the stale banner.
