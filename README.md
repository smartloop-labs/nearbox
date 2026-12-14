# tapetum

```
    ▄▄▄▀▀▀▀▀▀▀▄   ▀▀█▀▀ ▄▀▀▀▄ █▀▀▀▄ █▀▀▀▀ ▀▀█▀▀ █   █ █▄ ▄█
▄▄▀▀     █  ▄▀      █   █▀▀▀█ █▀▀▀  █▀▀▀    █   █   █ █ ▀ █
  ▀▀▀▄▄▄▄█ ▀        ▀   ▀   ▀ ▀     ▀▀▀▀▀   ▀    ▀▀▀  ▀   ▀
```

Run Docent's agent and models on a cloud GPU, and keep using `docent` on your
own machine as if it were local.

**Website:** [tapetum.dev](https://tapetum.dev)

```
your machine            Luxor sandbox               gpushed GPU box
docent  ──tunnel──▶   always-on relay   ──ssh──▶   Docent agent + models
(the UI)                (cheap, no GPU)              (L4 / A100 / …)
```

`tapetum up` brings everything up and points your local `docent` at the GPU box.
`tapetum down` removes it all again.

The name: the tapetum is the mirror behind a cat's eye that lets it see in
the dark. tapetum is the GPU behind your `docent`: you don't see it, but
it does the heavy lifting.

## Install

```sh
brew install smartloop-labs/tap/tapetum
```

or from source:

```sh
git clone https://github.com/smartloop-labs/tapetum && cd tapetum
npm install && ./bin/tapetum help
```

You also need:
- the [Luxor CLI](https://app.luxor.ai), signed in;
- [Docent](https://smartloop.ai) on this machine.

`tapetum` installs [gpushed](https://gpushed.dev) for you if it's missing.

## Quick start

```sh
tapetum up                      # an A100 by default; or pick: tapetum up l4
docent                       # runs on the GPU box
tapetum                         # dashboard: GPU, traffic, logs; u/s/d keys
tapetum down                    # delete the box and the sandbox
```

## Sign-ins: `tapetum login`

tapetum needs two accounts: **Luxor** (the sandbox) and **gpushed** (the GPU
box; it uses your Smartloop account). Docent's agent on the box needs no
sign-in: it runs local models without one. Sign in from `docent`'s `/login`
only if you want Smartloop's cloud features. `tapetum login` (also run by
`tapetum up`) reuses what you've already set up on this machine and only
prompts for what's missing:

| Credential | Reused if present | Otherwise |
|---|---|---|
| Luxor | `luxor auth token` works, or `LUXOR_API_KEY` is set | `luxor login` |
| gpushed | `~/.gpushed/state/token` | installs gpushed if needed, `gpushed login`, copies the token to the sandbox |

## The dashboard: `tapetum`

Run `tapetum` with no arguments to open the dashboard: one screen of logs
(box agent, tunnel and command output; ↑/↓ or j/k, PgUp/PgDn, g/G to scroll)
under a header with sandbox, box and tunnel state and, at its right, small
live graphs of the box's CPU, GPU, GPU memory and power, and the version. A bar
at the bottom lists the shortcuts (`[u] up  [s] stop …`). Keys run the commands;
their output goes to the logs, and while one runs its newest line shows in
the header:

| Key | Does |
|---|---|
| `u` | up: its steps (sign-ins › sandbox › GPU box › … › docent) show above the logs as they happen |
| `s` | stop (pause; disk kept) |
| `d` | down (asks y/N: deletes box + disk + sandbox) |
| `L` | login (hands the terminal over for browser sign-ins) |
| `f` | reopen the tunnel |
| `p` | pick the GPU plan for the next up from a list (`gpushed plans`: GPU, price, availability); ↑/↓ or j/k, Enter, Esc |
| `q` | quit (`Q` also stops a running command) |

`tapetum up` typed in a terminal opens the dashboard with up running. Piped or scripted,
it prints plain output.

## One command: `tapetum up`

```sh
npm install
./bin/tapetum up                          # also links ~/.local/bin/tapetum
docent                                    # now runs on the GPU box
```

`tapetum up` creates the sandbox if there's none, brings up the gpushed box,
installs Docent there, starts its agent on port 38540, opens a background tunnel
(laptop:38540 → sandbox → box), and points Docent at the box: it writes
`~/.config/docent/agent`, which Docent 1.0.105 and later reads, so plain
`docent` uses the GPU box from any terminal, before the local agent. If the
tunnel is down (reboot, box stopped), Docent reopens it first, starting the
box if needed. For older Docent versions it also installs a `docent` shim in
`~/.local/bin` that does the same through `SMARTLOOP_API_URL`.

- `DOCENT_LOCAL=1 docent` (`TAPETUM_LOCAL=1` for the shim): run local Docent once.
- `tapetum status`: sandbox, box, tunnel, and which Docent runs.
- `tapetum stop`: pause. Local Docent again, `gpushed stop` (disk kept),
  sandbox paused; `tapetum up` resumes it.
- `tapetum down`: remove everything. Deletes the GPU box and its disk,
  terminates the Luxor sandbox (and anything it was still running), closes
  the tunnel, removes Docent's agent file and the `docent` shim, and stops any in-flight
  `tapetum up`. Asks first; `tapetum down -y` skips the prompt.

Each sandbox gets a random name (like `swift-otter-3f2a`; set
`TAPETUM_SANDBOX_NAME` to choose one), shown in `tapetum status` and the
dashboard, so one Luxor account can run many sandboxes side by side.
`tapetum down` terminates only the sandboxes this machine created.

A model that needs sign-in can't be enabled headlessly. Run `/login`, then
`/models`, in `docent` once; both persist on the box's disk.

## Deploy (once, from your laptop)

Prereqs: luxor CLI signed in, gpushed installed + signed in + credit (`gpushed topup`).
No key export is needed when the luxor CLI is signed in: the scripts read
`luxor auth token` automatically (otherwise `export LUXOR_API_KEY=lx_...`).

```sh
npm install
# LUXOR_API_KEY optional — taken from `luxor auth token` if the CLI is signed in
export TAPETUM_REPO=git@github.com:you/tapetum.git   # optional: cloned on the GPU box
export GPUSHED_PLAN=a100                             # the default; or a100-ondemand / l4
npm run deploy
```

The script: creates the sandbox → uploads `scripts/` and your `~/.gpushed`
sign-in state → provisions the sandbox → `gpushed up` → installs Docent on the
box in tmux. `npm run deploy:sandbox-only` stops before the GPU step.

It saves the session ID to `~/.config/tapetum/luxor-session.json`, so `npm run pause`,
`npm run resume`, `npm run status` and `npm run teardown` work afterwards
without any manual key handling.

To finish (or redo) just the GPU half against the saved sandbox, run
`npm run gpu`. It
creates the box, installs Docent, pre-downloads the agent and base models
(`docent agent start`).
Nothing is copied back to your machine: the agent runs as a service on the
box, and your local Docent CLI connects to it through the tunnel
(`tapetum up` / `npm run forward`).

## Daily loop (from any machine)

```sh
luxor sandbox ssh            # 1. into your sandbox
gpushed ssh                  # 2. into the GPU box (auto-starts it if stopped)
tmux attach -t docent        # 3. pick up where you left off
docent                       # first time only: /models
                             #   enable a coding model (it downloads on the box)
# Ctrl-b d to detach — the task keeps running without your machine
```

Or skip the steps entirely: `luxor sandbox ssh agent` — one command that
starts the box if stopped, connects, and attaches the tmux session with
Docent running inside (`agent` also works on the sandbox and on the box).

Push work from the box with `git push`, or copy it down later with
`gpushed cp :tapetum/ ./tapetum/` (run on the sandbox, then pull via luxor).

## Port-forward mode (local Docent, GPU-backed agent)

Like `kubectl port-forward`: the agent + models live on the GPU box; your
local Docent just connects to them.

```sh
npm run gpu       # once: box + Docent + agent (pinned to port 38540)
npm run forward   # holds laptop:38540 -> sandbox:38540 -> box:38540
# second terminal:
SMARTLOOP_API_URL=http://localhost:38540 docent
```

With `SMARTLOOP_API_URL` set, Docent only connects — it never installs or
starts anything locally. First time only: `/models`, then
enable your coding model; it acts on the box's agent and persist on its
disk across stop/start. Files it edits live on the box (`~/tapetum`).

## Saving money between sessions

```sh
gpushed stop           # on the sandbox: GPU billing stops, disk kept (~$0.03/hr)
luxor sandbox pause    # on your laptop: sandbox compute billing stops
# next time: luxor sandbox resume, then the daily loop above
```

## Notes

- **GPU:** an A100 by default. Pick another with `tapetum up <plan>` or `p`
  in the dashboard (`gpushed plans` lists them).
- **Spot reclaims:** plain `a100` is Spot (40–45% cheaper, can be reclaimed with
  30 s notice; disk kept, `gpushed start` resumes). For an unattended overnight
  run use `tapetum up a100-ondemand`.
- **Docent sign-in:** not needed; local models run without one. If you want
  Smartloop's cloud features, `/login` in `docent` once; the session is stored
  on the box's disk and survives stop/start.
- **Secrets:** the deploy copies `~/.gpushed` (API token + box SSH key) into the
  sandbox so it can drive gpushed headlessly. Sandboxes are hardware-isolated
  and wiped on teardown, but treat that sandbox as credential-bearing: don't
  expose ports on it, and `tapetum down` when you're done.
- If `nvidia-smi` fails on a fresh box: `sudo reboot` once (gpushed docs).
- **SSH silent on a fresh box?** GCP recycles IPs: a new box at an old IP has
  a new host key, and the sandbox's `known_hosts` rejects it. `npm run gpu`
  now clears the stale entry automatically; manually:
  `ssh-keygen -R <box-ip>` on the sandbox. `npm run diag` shows a TCP banner
  test + verbose SSH to tell network problems from host-key/auth problems.
