# CI failures

Source of truth: [.github/workflows/ci.yml](../../.github/workflows/ci.yml). This page describes it as of 2026-12-04. Open PR #164 changes the test and link-check steps; update this page if it merges.

## The workflow

One workflow, `CI`, with one job, `checks`.

- Runs on every pull request and on pushes to `main`.
- Runs on self-hosted runners labelled `agent-room`.
- Node 24. Job timeout: 5 minutes.
- A newer push to the same ref cancels the older run. A `cancelled` run is not a failure.

| Step | What it checks | Notes |
|---|---|---|
| checkout | fetches the code | |
| Skip app checks on docs-only checkouts | nothing; prints a line | only when there is no `package.json` |
| setup-node | Node 24 | |
| Install locked dependencies | `npm ci` | skipped today: there is no lockfile |
| Lint | `node --check` on every tracked `.js`, `.mjs`, `.cjs` | runs `npm run lint` instead if that script appears |
| Test | `npm test` | |
| Check Markdown links | lychee over `docs/*.md` | runs even if lint or tests failed. Does **not** cover `docs/runbooks/` or the root `.md` files. Skips private and loopback links. |

A `Proof` check from the Blacksmith app may also show on a PR. It is not part of this workflow.

## Read a failure

```bash
gh pr checks <number> --repo trepp-labs/agent-room
gh run list --repo trepp-labs/agent-room --status failure -L 10
gh run view <run-id> --repo trepp-labs/agent-room --log-failed
gh run view <run-id> --repo trepp-labs/agent-room --attempt 1 --log-failed    # an earlier attempt
```

Find the failed step first. Lint and link check can both fail in one run.

## Common failures

### Link check: lychee download fails

- **Looks like:** the step stops at `Download and extract lychee`, with `Downloading from: https://github.com/lycheeverse/lychee/releases/...` then `Process completed with exit code 6`. Lint and tests are green. Exit 6 from `curl` means the host name did not resolve.
- **Seen:** run `47438633680`, attempt 1, 2026-12-04. Attempt 2 passed.
- **Fix:** rerun the failed job. No code change.

```bash
gh run rerun <run-id> --failed --repo trepp-labs/agent-room
```

PR #164 pins the download, checks its hash, and retries.

### Link check: a real broken link

- **Looks like:** lychee prints a summary with errors and names the file and link.
- **Fix:** correct the link or the `#anchor`. Run the check below before pushing.

### Lint: `SyntaxError`

- **Looks like:** `SyntaxError: ...` in the Lint step, exit code 123 (that is `xargs` reporting a failed `node --check`).
- **Seen:** 2026-12-03, `Identifier 'bindCirclePresence' has already been declared`, on `main` and on open PRs. Two changes that each passed alone declared the same name once combined.
- **Fix:** if the file is not yours, check whether `main` is red too (`gh run list --repo trepp-labs/agent-room --branch main -L 5`). If so, report it. One small PR fixes `main`; then rerun yours.

### Test: a real failure

- **Looks like:** `✖ failing tests:` near the end of the log, then the file, line, and assertion.
- **Seen:** 2026-12-02, `test/hearth-paper.test.js` (`400 !== 200`) and `test/house-together.test.js` (`house-hours.css hides .house-room`).
- **Fix:** run that file locally with Node 24. Compare with a clean `origin/main`.

### Test: passes in CI, fails or cancels locally

Local Node 22 cancels 4 tests in `test/f1-dot-parallel.test.js`. CI runs Node 24. See [contributing-lanes.md](contributing-lanes.md#failures-that-are-already-on-main).

### Job never starts or never finishes

| Symptom | Likely cause | Fix |
|---|---|---|
| Stays queued | no online runner with the `agent-room` label | `gh api repos/trepp-labs/agent-room/actions/runners --jq '.runners[] \| .name + " " + .status'` (needs admin rights). Report offline runners. |
| Cancelled at 5 minutes | the job timeout; often a test waiting on something that never comes | run the tests locally and find the slow file |
| "recent account payments have failed or your spending limit needs to be increased" | hosted-runner billing (seen 2026-11-30, before the move to self-hosted) | do not pay or change plans; tell Warren |

## Reproduce CI locally

Run from the repo root, on Node 24 if you have it.

```bash
git ls-files -z -- '*.js' '*.mjs' '*.cjs' | xargs -0 -r -n 1 node --check
npm test
```

Link check. lychee is free software (MIT or Apache-2.0). This puts version 0.24.2, the one CI used on 2026-12-04, in a temp directory. Linux x86_64:

```bash
LY="$(mktemp -d)"
curl -fsSL --retry 5 --retry-all-errors -o "$LY/lychee.tar.gz" \
  https://github.com/lycheeverse/lychee/releases/download/lychee-v0.24.2/lychee-x86_64-unknown-linux-gnu.tar.gz
echo "1f4e0ef7f6554a6ed33dd7ac144fb2e1bbed98598e7af973042fc5cd43951c9a  $LY/lychee.tar.gz" | sha256sum -c -
tar -xzf "$LY/lychee.tar.gz" -C "$LY"
"$LY"/lychee-*/lychee --no-progress --exclude-all-private --include-fragments=anchor-only --root-dir "$PWD" 'docs/*.md'
```

CI skips the runbooks, so check them and the README too:

```bash
"$LY"/lychee-*/lychee --no-progress --exclude-all-private --include-fragments=anchor-only --root-dir "$PWD" 'docs/runbooks/*.md' README.md
```

On a Mac, install lychee with `brew install lychee` and run the same arguments (not run while writing this page).
