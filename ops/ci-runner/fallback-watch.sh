#!/usr/bin/env bash
# Keep agent-room CI running when the chosen runners are offline.
# Two repo variables, two owners:
#   CI_RUNS_ON   the operator's choice (unset = ["self-hosted","hp-spare"]). This script never writes it.
#   CI_FALLBACK  this script's override. The workflows prefer it while it is set.
# Fallback order: the whole self-hosted pool (free), then GitHub-hosted only if
# ALLOW_HOSTED_FALLBACK=1, which Warren must approve (hosted minutes can cost money).
# Run it every 5 minutes from a machine other than hp-spare. DRY_RUN=1 prints writes instead.
set -euo pipefail

repo="${REPO:-trepp-labs/agent-room}"
pool='["self-hosted","agent-room"]'
hosted='"ubuntu-latest"'
ts() { date -u +%FT%TZ; }
run() { if [ "${DRY_RUN:-0}" = 1 ]; then echo "dry run: $*"; else "$@"; fi; }

# Read a variable: prints its value, prints nothing on a confirmed 404, exits on any other error.
read_var() {
  local out
  if out=$(gh api "repos/$repo/actions/variables/$1" --jq .value 2>&1); then printf '%s' "$out"
  elif grep -q 'HTTP 404' <<<"$out"; then :
  else echo "$(ts) error reading $1: $out" >&2; exit 1; fi
}

# Online runners' label lists, read once. Any API error stops the script, so an error never looks like an outage.
labels=$(gh api "repos/$repo/actions/runners?per_page=100" --paginate \
  --jq '.runners[] | select(.status == "online") | [.labels[].name]') || { echo "$(ts) error reading runners" >&2; exit 1; }

# Count online runners whose labels include every label in the JSON array $1.
online_with() {
  jq -s --argjson want "$1" '($want | map(ascii_downcase)) as $w | [.[] | map(ascii_downcase) | select(. as $have | $w | all(. as $x | $have | index($x)))] | length' <<<"$labels"
}

choice=$(read_var CI_RUNS_ON); choice="${choice:-[\"self-hosted\",\"hp-spare\"]}"
current=$(read_var CI_FALLBACK)

if ! jq -e 'type == "array"' <<<"$choice" >/dev/null; then
  # A plain string choice (for example "ubuntu-latest") is the operator's explicit pick: drop any override.
  want=""
elif [ "$(online_with "$choice")" -gt 0 ]; then
  want=""
elif [ "$(online_with "$pool")" -gt 0 ]; then
  want="$pool"
elif [ "${ALLOW_HOSTED_FALLBACK:-0}" = 1 ]; then
  want="$hosted"
else
  # No opt-in: never keep or create a hosted override. CI waits for a self-hosted runner.
  if [ "$current" = "$hosted" ]; then want=""; else want="$current"; fi
  echo "$(ts) ALERT: no self-hosted runner online and hosted fallback is off; CI is waiting" >&2
fi

if [ "$want" = "$current" ]; then
  echo "$(ts) no change: CI_RUNS_ON=$choice CI_FALLBACK=${current:-unset}"
elif [ -z "$want" ]; then
  run gh variable delete CI_FALLBACK --repo "$repo"
  echo "$(ts) restore: CI_FALLBACK unset (CI_RUNS_ON=$choice)"
else
  run gh variable set CI_FALLBACK --repo "$repo" --body "$want"
  echo "$(ts) fallback: CI_FALLBACK=$want"
fi
