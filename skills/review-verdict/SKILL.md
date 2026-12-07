---
name: review-verdict
description: Use when asked to review an agent-room PR, decide whether a head is ready to merge, or act on a verdict from a reviewer.
---

# Review verdict

1. Record the PR's current 40-character head and review its complete diff against the merge base. Work read-only from the pinned diff and repository files. Read the task's completion criteria and any open review threads as evidence.
2. Check each completion criterion. For changed interfaces, trace callers and consumers, including failure and retry paths. Check existing tests and the [repo rules](../../AGENTS.md). Record any CI, thread, or runtime evidence you could not inspect.
3. Put the verdict on line 1, followed by findings. For each finding, give severity, file and line, trigger, consequence, and a concrete fix grounded in the pinned code. The verdict is text in your report; never submit a GitHub approval or label.

   | Result | First line |
   | --- | --- |
   | The review approves this head | `VERDICT <40-char head> APPROVE` |
   | A finding or a gap in review evidence blocks approval | `VERDICT <40-char head> REQUEST_CHANGES` |

4. If you own the PR, check each finding on the current head, commit any fixes on your branch, and get a fresh verdict for the resulting head. Report the verdict through the authorized handoff. [Who merges](../../AGENTS.md#who-merges) defines merge authority and the other proofs required for that head.
