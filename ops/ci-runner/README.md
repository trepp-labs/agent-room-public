# CI runners for agent-room

Warren okayed this on 2026-12-06 ("Okay to add the hp-spare CI runner").

## Where CI runs

`checks` (ci.yml) and `trailers` (commit-trailers.yml) run on:

```yaml
runs-on: ${{ fromJSON(vars.CI_FALLBACK || vars.CI_RUNS_ON || '["self-hosted","hp-spare"]') }}
```

Two repo variables, each with one owner:

| Variable | Owner | Values |
|---|---|---|
| `CI_RUNS_ON` | Warren or TOP DAWG, by hand | unset = the hp-spare runners; `["self-hosted","agent-room"]` = the whole pool (hp-spare, box, boat, hostinger); `"ubuntu-latest"` = GitHub-hosted |
| `CI_FALLBACK` | `fallback-watch.sh` only | Set while the chosen runners are offline; unset otherwise |

The job names stay `checks` and `trailers`, so the required checks are unchanged, and the full test suite runs on every runner choice.

## The hp-spare runners

Both runners are already registered at repo scope and run as user systemd services on hp-spare:

| Runner | Service | Directory |
|---|---|---|
| `hp-spare-agent-room` | `gh-runner-agent-room.service` | `~/actions-runner-agent-room` |
| `hp-spare-agent-room-2` | `actions-runner-2.service` | `~/actions-runner-2` |

The `hp-spare` label was added to both on 2026-12-06 with `gh api -X POST repos/trepp-labs/agent-room/actions/runners/<id>/labels -f 'labels[]=hp-spare'`.

Warm caches: agent-room has no npm dependencies and no lockfile, so there is no npm cache to warm. lychee is kept in each runner's `_work/_tool` directory between runs.

Check them: `systemctl --user status gh-runner-agent-room actions-runner-2`.

## Fallback when the chosen runners are offline

`fallback-watch.sh` never touches `CI_RUNS_ON`. Every run it reads the online runners. It stops on any API error, so an error never looks like an outage. Then:

1. Some runner matching `CI_RUNS_ON` is online: `CI_FALLBACK` is unset.
2. None are, but some runner in the self-hosted pool is: `CI_FALLBACK=["self-hosted","agent-room"]`. This is free.
3. No self-hosted runner is online: it prints an ALERT, and CI waits. GitHub-hosted fallback happens only with `ALLOW_HOSTED_FALLBACK=1`, and **that needs Warren's yes**: hosted minutes on this private repo can cost money once the org's included minutes run out.

If `CI_RUNS_ON` is a plain string such as `"ubuntu-latest"`, that is the operator's explicit pick, so the script clears `CI_FALLBACK`. Without `ALLOW_HOSTED_FALLBACK=1`, it also clears a hosted override left from an earlier opt-in. Labels match case-insensitively, as GitHub does.

Run it from a machine **other than hp-spare** (it has to work when hp-spare is down), every 5 minutes, with a `gh` login that can read runners and write variables:

```bash
*/5 * * * * /path/to/agent-room/ops/ci-runner/fallback-watch.sh >> ~/.local/state/ci-fallback.log 2>&1
```

Try it first with `DRY_RUN=1 ops/ci-runner/fallback-watch.sh`.

A job already queued for offline runners stays queued; only new runs pick up the change. Re-run the stuck job after the switch.
