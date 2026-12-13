#!/usr/bin/env bash
# Runs INSIDE the Luxor sandbox. Makes it the always-on driver's seat:
# tmux + git + jq + Node + the gpushed client. Docent itself runs on the GPU box.
set -euo pipefail

if [ "$(id -u)" -eq 0 ]; then SUDO=""; else SUDO="sudo"; fi

echo "--- apt packages"
$SUDO apt-get update -y
$SUDO apt-get install -y tmux git jq curl rsync ca-certificates

echo "--- Node.js (needed for the luxor/gpushed tooling ecosystem)"
if ! command -v node >/dev/null 2>&1; then
  curl -fsSL https://deb.nodesource.com/setup_24.x | $SUDO bash -
  $SUDO apt-get install -y nodejs
fi
node --version

echo "--- gpushed client"
export PATH="$HOME/.local/bin:$HOME/.cargo/bin:/usr/local/bin:$PATH"
if ! command -v gpushed >/dev/null 2>&1; then
  # The installer normally runs `gpushed init` (browser sign-in). We run it
  # non-interactively; auth state copied from your machine covers sign-in.
  curl -fsSL gpushed.dev/install.sh -o /tmp/gpushed-install.sh
  bash /tmp/gpushed-install.sh </dev/null || true
fi
if ! command -v gpushed >/dev/null 2>&1; then
  echo "ERROR: gpushed client not on PATH after install" >&2
  exit 1
fi

# Persist PATH for interactive `luxor sandbox ssh` sessions.
grep -q '.local/bin' ~/.bashrc 2>/dev/null || \
  echo 'export PATH="$HOME/.local/bin:$HOME/.cargo/bin:/usr/local/bin:$PATH"' >> ~/.bashrc

echo "--- gpushed auth check"
if [ -d "$HOME/.gpushed" ]; then
  gpushed balance || echo "NOTE: if this failed, run 'gpushed login --email' here."
else
  echo "NOTE: no ~/.gpushed state — run 'gpushed login --email' in this sandbox."
fi

echo "--- sandbox ready"
