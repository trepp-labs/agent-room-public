# Merge queue and auto-merge for agent-room

Warren okayed the ruleset change on 2026-12-06 ("Okay to add merge queue and auto-merge"). **Nothing in this folder has been applied.** TOP DAWG runs the commands below after Warren's tap on this PR's exact head.

## What is live today (checked 2026-12-06)

- `main` has no branch protection and no rulesets.
- Repo setting `allow_auto_merge` is `false`.
- `ci.yml` (`checks` job) and `commit-trailers.yml` (`trailers` job) already trigger on `merge_group:`, so no workflow change is needed.
- Both checks come from the GitHub Actions app (`integration_id` 15368).
- The repo is **private** and the org is on the **Team** plan.

## Two rulesets

| File | What it does | Plan it needs |
|---|---|---|
| `ruleset-team.json` | `main`: no deletion, no force-push, changes go through a PR (0 approvals; merge commits only), and `checks` and `trailers` must pass. | Team (current). **Use this one.** |
| `ruleset-merge-queue.json` | The same, plus a merge queue. | GitHub limits merge queues on private repos to Enterprise Cloud ([docs](https://docs.github.com/en/enterprise-cloud@latest/repositories/configuring-branches-and-merges-in-your-repository/configuring-pull-request-merges/managing-a-merge-queue)). Unavailable here unless Warren changes the plan, which is spending. |

Org admins can bypass the ruleset only through a pull request (`bypass_mode: pull_request`).

## Auto-merge: not yet

GitHub auto-merge checks CI only. It knows nothing about the `VERDICT <head> APPROVE` line or the Room Checker or Floor Steward pass. Once it is armed, a writer can push a new head, and that head merges as soon as CI is green, with no verdict. `--match-head-commit` checks the head only when the command runs. So `allow_auto_merge` stays **off** for now.

The safe path to auto-merge: the event service (lane 1) posts a commit status `verdict` on a head only once that exact head has `VERDICT <head> APPROVE` and a Room Checker or Floor Steward pass. Then `verdict` is added to this ruleset's required checks. A new push has no `verdict` status, so it cannot merge. Posting statuses writes to GitHub, so it needs Warren's yes. Until then, TOP DAWG merges as AGENTS.md says.

## Apply (TOP DAWG, after Warren's tap)

Run from a checkout of this PR's head. Keep the id it prints; undo needs it. Record it in `ops/infra/WORKLOG.md`.

```bash
gh api -X POST repos/trepp-labs/agent-room/rulesets --input ops/merge-queue/ruleset-team.json --jq '{id,name,enforcement}'
```

If the call fails, nothing changed. Check it took:

```bash
gh api repos/trepp-labs/agent-room/rules/branches/main --jq '.[].type'
```

## Undo

```bash
gh api -X PUT repos/trepp-labs/agent-room/rulesets/<id from apply> -f enforcement=disabled   # keeps it, turns it off
```

## How merging works after apply

- The AGENTS.md merge rule is unchanged: green CI, a `VERDICT <head> APPROVE` for the exact head, and Room Checker or Floor Steward.
- TOP DAWG still merges right away, pinned to the head: `gh pr merge <n> --merge --match-head-commit <head>`. Do not use `--auto`.
- New: GitHub itself now refuses a merge into `main` unless `checks` and `trailers` passed, refuses direct pushes to `main`, and refuses deleting it.
