#!/usr/bin/env bash
set -euo pipefail

checkout=${ORCHESTRA_CHECKOUT:-"$HOME/agent-room-orchestra"}
# Its own variable: a DATA_DIR exported for a dev room must not redirect the seed lock.
state=${ORCHESTRA_STATE:-"$HOME/.local/state/agent-room-orchestra"}
export ROOM_URL=${ROOM_URL:-http://127.0.0.1:4320}
if [[ ! $ROOM_URL =~ ^http://127\.0\.0\.1:[0-9]+$ || $ROOM_URL == http://127.0.0.1:4310 ]]; then
  echo 'Set ROOM_URL to the dedicated orchestra loopback port' >&2
  exit 1
fi
exec 9<"$state"
flock -x 9

room() { node "$checkout/bin/room" "$@"; }

agents=$(room agents)
if ! jq -e '
  any(.[]; .id == "orchestra-observer" and .kind == "guest")
  and all(.[];
    (.id == "orchestra-observer" and .kind == "guest")
    or ((.id == "factory-infra" or .id == "next-level") and .kind == "agent" and .transport == ""))
' <<< "$agents" >/dev/null; then
  echo "Unexpected roster at $ROOM_URL. Check the orchestra instance." >&2
  exit 1
fi

add_member() {
  local id=$1 name=$2
  if jq -e --arg id "$id" 'any(.[]; .id == $id)' <<< "$agents" >/dev/null; then
    printf 'Member %s already exists\n' "$id" >&2
  else
    room agents add --id "$id" --name "$name" --role Orchestrator \
      --grades B --grade B --effort off | jq -r '"Added member " + .id' >&2
  fi
}

add_member factory-infra 'Factory Infra'
add_member next-level 'Next-Level Agent Room'

threads=$(room threads)
id=$(jq -r '
  [.[] | select(.project.kind == "new" and .project.name == "orchestra")
    | select(.agent == "factory-infra" and (.archivedAt | not)) | .id]
  | if length > 1 then error("Multiple live orchestra threads") else .[0] // empty end
' <<< "$threads")
if [[ -z $id ]]; then
  id=$(room new --agent factory-infra --project orchestra | jq -er '.id')
  printf 'Created orchestra project thread\n' >&2
fi
printf '%s\n' "$id"
