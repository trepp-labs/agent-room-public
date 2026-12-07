---
name: prove-it
description: Use when reporting verification, handing back a lane, or relying on an agent-room command or behavior you have yet to run.
---

# Prove it

1. List each claim you plan to report. Pick a check for the layer the change touches.

   | Change | Evidence |
   | --- | --- |
   | Docs or similarly small, reversible change | Run the affected check and read its output. For Markdown, include every changed file in the [local link check](../../docs/runbooks/ci-failures.md#reproduce-ci-locally). |
   | Behavior change | Use the actual caller with realistic input and an edge case. For a fix, reproduce the failure before the change and verify it after. Run the applicable existing tests. |
   | Auth, data, merges, or infrastructure | Also probe the affected failure and retry boundaries, repeat from a clean committed state, and include the independent review evidence when available. Stay within the authority in [AGENTS.md](../../AGENTS.md). |

2. If `.agents/skills/verify` exists, use its commands. Otherwise, use the [lane checks](../../docs/runbooks/contributing-lanes.md#3-test). Run the exact commands you will report after the last edit. Read the exit codes and the results where the change takes effect. Reproduce a suspected inherited failure on clean main with the same runtime.
3. Report the full head, commands, pass/fail/skip counts and relevant output. Name anything you could only infer or could not run and give the specific blocker. Read [the commit and push checklist](../../docs/runbooks/contributing-lanes.md#5-commit-and-push) before pushing a lane.
