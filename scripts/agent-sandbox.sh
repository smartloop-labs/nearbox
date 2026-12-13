#!/usr/bin/env bash
# Runs ON the Luxor sandbox as `agent`: one command from sandbox to Docent.
# Starts a stopped box, finds its current IP, ssh's in with a tty and
# attaches the tmux session with Docent running inside.
set -euo pipefail
export PATH="$HOME/.local/bin:$PATH"
gpushed ssh true >/dev/null 2>&1 || true   # auto-starts a stopped box
ip=$(gpushed status | grep -oE '([0-9]{1,3}\.){3}[0-9]{1,3}' | head -1)
if [ -z "$ip" ]; then
  echo "Could not read the box IP from 'gpushed status'." >&2
  exit 1
fi
exec ssh -t -o StrictHostKeyChecking=accept-new \
  -i "$HOME/.gpushed/state/box_ssh_key" "boxuser@$ip" agent
