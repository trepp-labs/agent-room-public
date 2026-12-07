---
name: merge-unstick
description: Use when an agent-room PR is blocked by CI, a moved head, merge conflicts, missing review evidence, or a declined merge.
---

# Unstick a merge

1. Read the PR state, draft status, current head, checks, and review evidence. Use your harness's PR tools when available. Read the exact failure or refusal and record which head it covers.
2. Match the blocker to the next action.

   | Blocker | Next action |
   | --- | --- |
   | A check is pending or missing for the current head | Report the pending check and head. |
   | CI failed or was cancelled | Read the newest run for this head and follow the [CI runbook](../../docs/runbooks/ci-failures.md). Report the cause and whether it reproduces on main. |
   | GitHub reports conflicts | Report the conflict to the owner and follow the [lane push rules](../../docs/runbooks/contributing-lanes.md#5-commit-and-push). |
   | The head moved or review evidence is missing | Report which of the three proofs is missing for the current head; TOP DAWG obtains them. |
   | The PR is a draft or needs Warren's yes | Report the state and the remaining decision to TOP DAWG. |

3. A lane hands back the head, exact blocker, and next owner. Never run `factory-approve chat-approve`, label the PR, mark it ready, rerun checks to force green, or merge `main` into the branch. TOP DAWG re-fetches the head and verifies all three proofs under [Who merges](../../AGENTS.md#who-merges) before merging, then checks the resulting PR state.
