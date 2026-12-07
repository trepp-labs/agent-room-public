---
name: lessons
description: Use when preparing a lane or diagnosing a recurring agent-room CI, browser, Git, or runtime failure.
---

# Lessons

Add each new lesson to `skills/lessons/SKILL.md` by PR, with the date, symptom, and fix on one line.

- 2026-11-20 · Two hosts reported the same OS hostname. Match the runner or Tailscale node identity to the intended role before acting on a host.
- 2026-11-23 · Host docs drifted as tools were installed. Verify a CLI or runner claim on the target host with a live read-only check.
- 2026-12-04 · GitHub CLI all-account status hung on hp-spare. Check the active login with `gh api user --jq .login`.
- 2026-12-04 · Node 22 cancelled F1 tests and sometimes hit an ACP close/start race. Match CI's Node 24 and repeat the failing assertion in isolation and on clean main before attributing it to a patch.
- 2026-12-04 · An ambient `.git` in the temp root made the ACP session-root test fail on main and lane heads. Inspect the temp root and reproduce locally with a neutral scratch `TMPDIR`.
- 2026-12-04 · CI's Markdown glob skipped nested runbooks. Add changed paths explicitly to the [local link check](../../docs/runbooks/ci-failures.md#reproduce-ci-locally).
- 2026-12-04 · Headless Chrome hung before the first HTTP request. Use the [headless screenshot flags](../../docs/runbooks/contributing-lanes.md#4-screenshots) against a scratch room.
- 2026-12-04 · A baseline browser run served edited UI from the lane's worktree. Start a scratch room from a clean checkout of the exact baseline head.
- 2026-12-04 · A new UI module returned 404. Include its served-file entry in the appropriate route map.
- 2026-12-04 · Inbox collection changed coordinator state by sweeping expired claims. Read task state without invoking sweep-on-read methods and project only the inbox fields.
- 2026-12-04 · Fake-clock tests made delivery ages disagree with queue timestamps. Anchor their fake clock to the same wall clock used by the queues.
- 2026-12-05 · Browser checks based on a fixed delay raced on loaded runners. Wait for the target view or settled state with a deadline.
- 2026-12-05 · Headless Chrome hit a singleton socket path limit. Use a short scratch temp and profile path for the browser.
- 2026-12-05 · An exact-list inbox fixture changed order when two cards shared a timestamp. Give chronological fixtures distinct clock values.
- 2026-12-05 · A shared inbox fixture returned a reminder based on the checkout's plan age. Use an explicit fixture plan and mtime in plan-aware tests.
- 2026-12-05 · `npm ci` failed with EUSAGE on the lockfile-free base. Confirm the package still has no dependencies before running the Node suite directly.
- 2026-12-05 · Browser checks silently skipped without Chrome on the runner. Run the relevant browser-gated tests with `CHROME` pointing to the installed headless shell and report the skips.
- 2026-12-05 · Parsing a concatenated git log treated a commit subject as a trailer. Inspect trailers per commit with `git log --format='%h [%(trailers:only,unfold)]' origin/main..HEAD`.
