#!/usr/bin/env bash
# Runs ON the GPU box as `agent`: attach the docent tmux session,
# creating it with Docent already running inside if it doesn't exist.
set -euo pipefail
export PATH="$HOME/.local/bin:$HOME/.cargo/bin:$PATH"
export SLP_PORT="${SLP_PORT:-38540}"
WORKDIR="$HOME"
# ~/warp: the folder from before the rename to nearbox, on boxes made then.
for d in "$HOME/nearbox" "$HOME/warp"; do [ -d "$d" ] && { WORKDIR="$d"; break; }; done
exec tmux new-session -A -s docent -c "$WORKDIR" docent
