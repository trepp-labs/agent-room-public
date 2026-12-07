#!/usr/bin/env bash
set -euo pipefail
umask 077

if [[ ${1:-} == --serve ]]; then
  : "${DATA_DIR:?Set DATA_DIR to the orchestra state directory}"
  : "${PORT:?Set PORT to the orchestra port}"
  exec node --input-type=module - <<'JS'
import path from 'node:path';
import { loadRegistry } from './src/agents/registry.js';
import { createServer, HOST } from './src/server.js';
import { GROK_AGENTS } from './src/transports/hub.js';

const { DATA_DIR: dataDir, PORT: portText } = process.env;
const port = Number(portText);
if (!path.isAbsolute(dataDir) || !/^\d+$/.test(portText) ||
    port < 1 || port > 65535 || port === 4310) {
  throw new Error('Use an absolute DATA_DIR and a dedicated port');
}

const registry = loadRegistry({ dataDir, agentsFile: path.join(dataDir, 'agents.yaml') });
// No member may use an id that the main room binds to a model transport
// (src/transports/attach.js: claude, gpt and every GROK_AGENTS id).
const bound = new Set(['claude', 'gpt', ...GROK_AGENTS]);
const reserved = registry.list().map((a) => a.id)
  .filter((id) => bound.has(String(id).toLowerCase()) || /^(claude|gpt|grok)/i.test(id));
if (reserved.length) throw new Error(`Orchestra roster has transport ids: ${reserved.join(', ')}`);
// The supplied registry bypasses reply attachment and recovery. An empty ACP
// catalog also keeps the coding-agent launcher unavailable on this instance.
createServer({ dataDir, registry, acp: { catalog: () => [], lanesEnabled: false } })
  .listen(port, HOST, () => console.log(`Agent Room orchestra on http://${HOST}:${port} (reply transports off)`));
JS
fi

if (( $# )); then
  echo 'Usage: setup.sh' >&2
  exit 2
fi

checkout="$HOME/agent-room-orchestra"
state="$HOME/.local/state/agent-room-orchestra"
repo=https://github.com/trepp-labs/agent-room

if [[ ! -e $checkout ]]; then
  git clone --depth 1 --single-branch --branch main "$repo" "$checkout"
fi
if [[ ! -d $checkout/.git ]] ||
   [[ $(git -C "$checkout" remote get-url origin) != "$repo" ]] ||
   [[ $(git -C "$checkout" branch --show-current) != main ]]; then
  echo "Expected a standalone main checkout of $repo at $checkout" >&2
  exit 1
fi

checkout_head=$(git -C "$checkout" rev-parse --verify HEAD)
install -d -m 700 "$state"
if [[ ! -e $state/agents.yaml ]]; then
  # The roster parser requires a non-empty list. This guest has no agent login.
  (set -o noclobber; cat > "$state/agents.yaml" <<'YAML'
- id: orchestra-observer
  kind: guest
  name: Orchestra Observer
YAML
  )
fi

printf 'Checkout: %s (%s)\n' "$checkout" "$checkout_head"
printf 'State: %s\n' "$state"
cat <<'NEXT'
After ops/orchestra-room is available on main:
  install -Dm644 ~/agent-room-orchestra/ops/orchestra-room/agent-room-orchestra.service ~/.config/systemd/user/agent-room-orchestra.service
  systemctl --user daemon-reload
  systemctl --user start agent-room-orchestra.service
  bash ~/agent-room-orchestra/ops/orchestra-room/seed.sh
NEXT
