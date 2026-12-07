# Agent Room event service

The hp-spare user service polls GitHub by default and accepts signed POSTs at
`http://127.0.0.1:9174/github` when `WEBHOOK_SECRET` is set. Both inputs write to
`${XDG_STATE_HOME:-$HOME/.local/state}/agent-room-events/queue.sqlite` and log to `events.jsonl` there.

The poller and webhook require every GitHub Actions check in `REQUIRED_CHECKS`
(default `checks,trailers`) to pass on the exact PR head before queuing review. A first-line
`VERDICT <head> APPROVE` or `VERDICT <head> REQUEST_CHANGES` enqueues `gate`.
After a review has waited more than 30 minutes for a verdict, the poller queues
`fix-lane`. Heads seen on the first poll of an empty queue are exempt.
Polling rechecks CI on heads awaiting review and rereads comments when the
head or the PR timestamp changes. It also covers webhooks with an empty PR list.

## Install on hp-spare

Use the main checkout after both PRs land, Node 24, and an authenticated
`gh` with read access to the configured repos. Set the Node 24 bin directory
and the directory containing `factory-approve` in the env file's `PATH`.
On hp-spare, Node 24 is in `~/actions-runner-agent-room/_work/_tool/node/24.22.3/x64/bin`.

```sh
cd "$HOME/Projects/agent-room"
install -d -m 700 "$HOME/.config/agent-room-events" "$HOME/.config/systemd/user"
test -e "$HOME/.config/agent-room-events/env" ||
  install -m 600 ops/event-service/env.example "$HOME/.config/agent-room-events/env"
chmod 600 "$HOME/.config/agent-room-events/env"
${EDITOR:-vi} "$HOME/.config/agent-room-events/env"
install -m 644 ops/event-service/agent-room-events.service "$HOME/.config/systemd/user/"
systemctl --user daemon-reload
systemctl --user enable --now agent-room-events.service
```

`DRY_RUN=1` records decisions and completes claims without running commands.
For a dry-run trial before going live, set an absolute scratch `XDG_STATE_HOME`
in the env file. Remove that setting when switching to the live queue so
simulated completions do not consume production jobs. `POLL_SECONDS=0` disables
polling. GitHub requests and configured commands do not inherit the HMAC secret.

Commands receive `{key, kind, repo, pr, head}` on stdin. The gate defaults to
`factory-approve check --repo REPO --pr PR` and logs its yes/no answer. Only
configure trusted commands with read-only GitHub access. `FIXLANE_CMD` is
optional. The built-in request remains visible in the queue and the log.

`REVIEW_CMD` needs an exact-head, read-only launcher that accepts this input
and deduplicates by job key. Hub's `factory-review --dry-run --repo REPO PR`
previews reviewer selection. Its live mode posts a verdict. T3's `review-loop`
takes a builder thread and author/reviewer settings and can send fix and
approval requests. Keep live review unconfigured until a compatible launcher
is available. A live review with an unset command is recorded as failed.

## Worker CLI

Run on hp-spare using the same `XDG_STATE_HOME` as the service. Remote workers
can invoke the CLI on hp-spare over SSH. Keep the SQLite database on a local
filesystem.

```sh
node ops/event-service/queue.mjs list
node ops/event-service/queue.mjs claim worker-name
node ops/event-service/queue.mjs done JOB_ID CLAIM_TOKEN
node ops/event-service/queue.mjs fail JOB_ID CLAIM_TOKEN
```

A claim returns a job or JSON `null`. An expired 10-minute claim is requeued
when a worker next claims. A worker that loses its lease can no longer finish
that claim. A process can die after running a command and before recording
completion, so commands should deduplicate by job key.

## Enable GitHub delivery after Warren approves

Generate a random secret into the mode-0600 env file under the
`WEBHOOK_SECRET` key. Restart the user service after saving it. Run the first
command and use the HTTPS URL it prints as `webhook_url`. This example uses
the default port and creates one hook. Repeat the second command for each
configured repo with the same secret. The command passes the secret through
stdin and suppresses the response.

```sh
tailscale funnel --bg 9174

webhook_url='https://hp-spare.YOUR-TAILNET.ts.net/github'
node --env-file="$HOME/.config/agent-room-events/env" --input-type=module - "$webhook_url" <<'JS' | env -u GH_DEBUG gh api --method POST --silent repos/trepp-labs/agent-room/hooks --input -
if (!process.env.WEBHOOK_SECRET) throw new Error('WEBHOOK_SECRET is unset');
process.stdout.write(JSON.stringify({
  name: 'web', active: true, events: ['check_suite', 'pull_request', 'issue_comment'],
  config: { url: process.argv[2], content_type: 'json', secret: process.env.WEBHOOK_SECRET, insecure_ssl: '0' },
}));
JS
```

The receiver caps individual payloads at 1 MiB. Check delivery status in the
GitHub webhook settings and the local decision log. See the
[GitHub webhook event reference](https://docs.github.com/en/webhooks/webhook-events-and-payloads#check_suite)
and [repository webhook API](https://docs.github.com/en/rest/repos/webhooks#create-a-repository-webhook).
