# Steering desk

Run `node scripts/steering-demo.mjs` with Node 24 from the repo root. Open the printed loopback URL. The room has its own temporary data and simulated seats. Press **Ctrl-C** to stop it and discard the session. Start it again for a fresh set of examples. Add `--check` to print the seeded fixtures and exit without listening.

Open **Inbox** from the sidebar. On a phone, open **Chats & agents** first. Select a row to see its full text and available actions. **Shortcuts** lists the keyboard controls.

| Signal | Where to look and what to do |
| --- | --- |
| **Stuck** | Inbox and the seat glance. Claude Hub is holding the search-index task without a heartbeat. **Nudge** asks the seat to check in. **Release** returns a stale claim to ready. **Skip** hides the row, and **Undo** restores the last skip. |
| **Blocked** | Inbox. ChatGPT Dot’s slip names the held step, the reason, and what would unblock it. Use **Edit** to give it a direction, such as “Use compact.” When a slip needs a gate, **Open** takes you to the Deck. |
| **Waiting cap** | Inbox header and footer. The oldest two waiting items are active, with another queued. Answer a decision or clear a slip to bring the next item forward, or change **Waiting cap**. Stuck, unproven, and stale-rule alerts in this demo stay visible outside the cap. |
| **Parked** | Expand **Parked (1)** at the bottom of Inbox to see the window-sketch decision and its return time. It stays outside the waiting cap until that time. **Unpark** brings it back early. |
| **Proof on done** | Inbox flags Claude Hub’s shortcut inventory as **Unproven**. On Home, open **Shared thread** and compare the **no proof** chip on the inventory with **proven: tests 12 pass** on the shortcut-label check. The test count is fixture data. |
| **Stale stamp** | Inbox shows that the `desk-labels` standing rule was confirmed 65 days ago. The demo seeds the rule from a stopped hearth paper in the temporary room and omits the plan reminder. |
| **Seat status** | In the **Agents** roster, ChatGPT Dot’s fresh self-report reads “working · Comparing two room layouts.” Claude Hub’s report is over 30 minutes old and reads “no word since” with the time. |
| **Seat presence** | Open ChatGPT Dot’s profile to see its seeded presence and detail. Use **Presence** to change it. The seat glance shows work signals such as stuck or idle. |
| **Steer note** | On Home, scroll below **The Shelf** to **Steer**. Dot’s note is **queued**. Enter a line and click **Queue note** to leave another note. The seat picks it up at its next claim or progress update, and the panel then shows the pickup time and step. Demo seats take no steps on their own. |
| **While you were away** | The paper opens as you enter. It shows finished work, waiting items, stuck seats, and changes since your last visit. **Dismiss** closes this paper. The demo runs with speech disabled. |

Approvals for spending, contacting people, and sharing information stay with Warren through their existing gates. The demo uses fixture data for the Board and disables live Deck reads.

The loopback endpoint `GET /api/home` reports the finished handoffs in `agents[].lastHandoffAt` and Dot’s open slip in `agents[].blocked`.

**Screenshots**

- Desktop 1280 × 900 · [Inbox](screenshots/c2-s9/inbox-1280x900.png) · [Roster status](screenshots/c2-s9/roster-1280x900.png) · [Away paper](screenshots/c2-s9/while-away-1280x900.png)
- Phone 390 × 844 · [Inbox](screenshots/c2-s9/inbox-390x844.png) · [Roster status](screenshots/c2-s9/roster-390x844.png) · [Steer](screenshots/c2-s9/steer-390x844.png)
