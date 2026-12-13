#!/usr/bin/env bash
# Runs ON the GPU box as `agent`: attach the docent tmux session,
# creating it with Docent already running inside if it doesn't exist.
set -euo pipefail
export PATH="$HOME/.local/bin:$HOME/.cargo/bin:$PATH"
export SLP_PORT="${SLP_PORT:-38540}"
WORKDIR="$HOME"
[ -d "$HOME/tapetum" ] && WORKDIR="$HOME/tapetum"
exec tmux new-session -A -s docent -c "$WORKDIR" docent
