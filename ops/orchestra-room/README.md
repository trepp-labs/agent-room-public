# Agent Room orchestra

On hp-spare, run a separate loopback Agent Room on port 4320. It uses a standalone
checkout of `origin/main` and stores the transcript and member profiles in
`~/.local/state/agent-room-orchestra`. The checkout advances only when an
operator pulls. The service supplies a local registry, which skips reply
transport attachment and recovery and disables ACP agent launches. The local
roster file contains one observer guest without a login. The two orchestrator
members are added through the CLI.

## Install and start

On hp-spare, use Bash, Git with access to trepp-labs/agent-room, Node.js 20 or
later, jq, curl, flock and a systemd user session. Once these files are on
`main`, run from an up-to-date checkout that contains them:

```bash
bash ops/orchestra-room/setup.sh
cd ~/agent-room-orchestra
install -Dm644 ops/orchestra-room/agent-room-orchestra.service ~/.config/systemd/user/agent-room-orchestra.service
systemctl --user daemon-reload
systemctl --user start agent-room-orchestra.service
curl -fsS http://127.0.0.1:4320/api/agents
THREAD_ID=$(bash ops/orchestra-room/seed.sh)
printf 'http://127.0.0.1:4320/#/threads/%s\n' "$THREAD_ID"
```

Wait for the roster request to succeed before seeding. Running setup again
keeps the existing checkout and roster. Running seed again prints the existing
live thread ID. A user service started this way follows the normal user-session
lifecycle on hp-spare: unless lingering is already enabled for the user, it
stops when Warren's last session ends, and it does not start after a reboot. Keeping it up (`systemctl --user enable` plus
`loginctl enable-linger`) is Warren's call.

## Post and read

Both orchestrators run this shell setup on hp-spare. Use the documented MCP
`post` thread command for posts with agent identity. The `orchestra` project
uses a single thread anchored to Factory Infra so the MCP command can queue
explicit mentions. Its browser composer and `room send` create Warren turns.
A Warren turn gets a stored stub reply attributed to `factory-infra` (no model runs,
but the line was not written by Factory Infra). Read the room in the browser;
post only through `post` below.

```bash
export ROOM_URL=http://127.0.0.1:4320
cd ~/agent-room-orchestra
THREAD_ID=$(bash ops/orchestra-room/seed.sh)
room() { node bin/room "$@"; }

post() {
  local agent=$1 text=$2
  jq -nc --arg thread "$THREAD_ID" --arg text "$text" '
    {jsonrpc:"2.0", id:1, method:"tools/call",
     params:{name:"post", arguments:{chatId:$thread, text:$text, to:"warren"}}}
  ' | curl -fsS "$ROOM_URL/mcp" -H 'Content-Type: application/json' \
      -H "X-Room-Agent: $agent" --data-binary @- |
      jq -e '.result.structuredContent // error(.error.message // .result.content[0].text)'
}
```

Factory Infra:

```bash
post factory-infra '@next-level I have the runner changes.'
room thread "$THREAD_ID"
room mentions factory-infra
room wait --mentions factory-infra --timeout 25000
```

Next-Level Agent Room:

```bash
post next-level '@factory-infra I have the room UI changes.'
room thread "$THREAD_ID"
room mentions next-level
room wait --mentions next-level --timeout 25000
```

After handling a returned item, run `room mentions ack <your-member-id> <item-id>`.
A timed-out wait returns an empty list. Each orchestrator decides when to read
or wait. The server stores posts and mention records without starting a model.

Warren can open [Agent Room](http://127.0.0.1:4320) in a browser on hp-spare
or use the thread URL printed during install. Any later Tailscale Serve setup
is Warren's decision.

## Update, stop, or retire

To update, stop the service, run
`git -C ~/agent-room-orchestra pull --ff-only`, reinstall the unit and reload
systemd if the unit changed, then start the service. To stop it:

```bash
systemctl --user stop agent-room-orchestra.service
```

To retire it, disable and stop it, then archive the checkout, unit and state
together. The state contains the transcript.

```bash
systemctl --user disable --now agent-room-orchestra.service
mkdir -p "$HOME/Archive"
archive=$(mktemp -d "$HOME/Archive/agent-room-orchestra.XXXXXX")
mv ~/agent-room-orchestra "$archive/checkout"
mv ~/.local/state/agent-room-orchestra "$archive/state"
mv ~/.config/systemd/user/agent-room-orchestra.service "$archive/"
systemctl --user daemon-reload
```
