#!/usr/bin/env bash
# Runs LOCALLY (on your machine): one command from anywhere to Docent.
#   luxor sandbox ssh  ->  (on sandbox) scripts/agent-sandbox.sh
 (on box) agent  ->  tmux attach to the docent session.
# Requires the luxor CLI on PATH with the sandbox key configured;
# `npm run resume` first if the sandbox was paused (lifecycle.ts).
set -euo pipefail
cd "$(dirname "$0")/.."

if ! command -v luxor >/dev/null 2>&1; then
  echo "luxor CLI not found on PATH." >&2
  exit 1
fi

# Make sure ~/nearbox/scripts are (they're copied there by
# deploy; refresh only if stale/missing so this stays fast).
luxor sandbox ssh "test -x ~/nearbox/scripts/agent-sandbox.sh" 2>/dev/null || \
  luxor sandbox ssh "mkdir -p ~/nearbox"

exec luxor sandbox ssh "exec ~/nearbox/scripts/agent-sandbox.sh"
