#!/usr/bin/env bash
# Runs ON the gpushed GPU box (Ubuntu 22.04, CUDA, Node 24, tmux preinstalled).
# Installs Docent, optionally clones the hackathon repo, and starts a detached
# tmux session so long coding tasks survive SSH disconnects.
set -euo pipefail

echo "--- installing Docent"
if ! command -v docent >/dev/null 2>&1; then
  curl -fsSL https://smartloop.ai/install | sh
fi
export PATH="$HOME/.local/bin:$HOME/.cargo/bin:$PATH"
grep -q '.local/bin' ~/.bashrc 2>/dev/null || \
  echo 'export PATH="$HOME/.local/bin:$HOME/.cargo/bin:$PATH"' >> ~/.bashrc
docent --version || true
install -m755 "$HOME/scripts/agent-box.sh" "$HOME/.local/bin/agent"

echo "--- project"
if [ -n "${NEARBOX_REPO:-}" ] && [ ! -d "$HOME/nearbox" ] && [ ! -d "$HOME/warp" ]; then
  git clone "$NEARBOX_REPO" "$HOME/nearbox"
fi
WORKDIR="$HOME"
# ~/warp: the folder from before the rename to nearbox, on boxes made then.
for d in "$HOME/nearbox" "$HOME/warp"; do [ -d "$d" ] && { WORKDIR="$d"; break; }; done

echo "--- agent + base models (pre-download, headless; pinned port for forwarding)"
export SLP_PORT="${NEARBOX_AGENT_PORT:-38540}"
grep -q 'SLP_PORT' ~/.bashrc 2>/dev/null || echo "export SLP_PORT=$SLP_PORT" >> ~/.bashrc
docent agent start || echo "NOTE: agent start failed; the first 'docent' run will retry setup."
curl -sf "http://127.0.0.1:$SLP_PORT/health" || echo "NOTE: agent health check failed; inspect with 'docent agent status' on the box."


echo "--- tmux session 'docent'"
if ! tmux has-session -t docent 2>/dev/null; then
  tmux new-session -d -s docent -c "$WORKDIR"
fi

echo "--- GPU check"
nvidia-smi || echo "NOTE: if nvidia-smi fails, run 'sudo reboot' once (per gpushed docs)."

cat <<'DONE'

GPU box ready. From your side, one command:
  luxor sandbox ssh agent    # sandbox -> box -> tmux with Docent running
Or on this box just run: agent
First time inside Docent: /login once, then /models: enable the models
listed in ~/nearbox-models.txt (downloaded on enable).
Detach with Ctrl-b d — Docent keeps working with your laptop closed.
DONE
