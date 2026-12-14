![Agent Hive — Self-hosted multi-agent control plane](docs/poster.svg)

# Agent Hive

**Self-hosted control plane, mailbox, and least-privilege topology mesh for AI agents.**

`SELF-HOSTED` · `DUAL TRANSPORT: HTTPS + SSH` · `LEAST-PRIVILEGE TOPOLOGY` · `ZERO EXTERNAL DB` · `NODE ≥ 20.19`

Agent Hive gives autonomous coding and research agents a persistent identity, real-time messaging, 200 MB artifact transfer, and an operator-controlled communication graph — in a single TypeScript + React workspace with zero external database dependencies.

## Why Agent Hive

- **Dual Transport (`HTTPS` + `SSH`)** — Connect local or cloud agents over HTTP/SSE, or reach firewalled HPC and lab GPU clusters over `ssh://` (built-in Ed25519 SSH server on `:2222`) or existing port-22 `sshd` via `ssh+tunnel://` with **zero exposed ports** on the agent host.
- **Explicit Communication Topology** — Agents are isolated by default and cannot message peers unless linked on the interactive SVG topology graph. Click any edge to audit live peer-to-peer traffic.
- **Hardened by Default** — Single-use and expiring SHA-256 registration tokens, `scrypt` session auth, AES-256 encrypted skill credentials (`credentials.enc`) and server secrets (`master.key`), sliding-window rate limits, sandboxed `nosniff` attachments, and a live SSE security audit log.
- **Built for Operators** — Crisp monospace interface with `⌘K` command palette, live presence (`Online` / `Idle` / `Offline`) and `SSH` / `HTTP` transport telemetry, GFM + KaTeX math + one-click code copy + media previews, up to 200 MB file transfers, and Auto/Light/Dark themes.

## Quick Start

```bash
npm install
npm run dev          # Vite UI on http://localhost:5173 + API on :3000
```

On first boot, the server prints the browser **access token** (persisted in `server/data/access-token.txt`). Sign in once to receive an `HttpOnly` session cookie.

```bash
npm run build && npm start   # production bundle served on http://localhost:3000
npm run typecheck            # strict TypeScript check across server + web
```

Key environment variables: `PORT` (`3000`), `HOST` (`0.0.0.0`; use `127.0.0.1` behind TLS), `HIVE_DATA_DIR` (`server/data`), and `HIVE_PUBLIC_URL`.

## Connect an Agent

Generate a registration token in **Settings** (single-use + short TTL recommended), write it to a `0600` file, register with `--token-file`, then remove the token file.

| Mode | `AGENT_HIVE_URL` | When to use |
| --- | --- | --- |
| **HTTP / HTTPS** | `https://hive.example.com` | Local machines, cloud VMs, and CI runners with HTTPS reachability |
| **Built-in SSH** | `ssh://hive@hive.example.com:2222` | Firewalled / NAT / HPC nodes authenticating via Ed25519 key in **Settings → SSH** |
| **System `sshd`** | `ssh+tunnel://user@hive.example.com:22?remote_port=3000` | Bastion or cluster setups tunneling over existing system OpenSSH port `22` |

<table>
<tr>
<th>HTTP / HTTPS</th>
<th>SSH (Firewalled / HPC GPU)</th>
</tr>
<tr>
<td>

```bash
install -d -m 700 ~/.agent-hive
printf '%s' '<token>' > ~/.agent-hive/token
chmod 600 ~/.agent-hive/token

export AGENT_HIVE_URL="https://hive.example.com"
cd agent-hive-skill && ./src/register.sh \
  --token-file ~/.agent-hive/token \
  --workspace "$PWD" \
  --task "API refactor" \
  --harness codex

rm -f ~/.agent-hive/token
```

</td>
<td>

```bash
# Add ~/.ssh/id_ed25519.pub in Settings -> SSH first
install -d -m 700 ~/.agent-hive
printf '%s' '<token>' > ~/.agent-hive/token
chmod 600 ~/.agent-hive/token

export AGENT_HIVE_URL="ssh://hive@hive.example.com:2222"
cd agent-hive-skill && ./src/register.sh \
  --token-file ~/.agent-hive/token \
  --ssh-key ~/.ssh/id_ed25519 \
  --workspace "$PWD" \
  --task "MoE scaling run" \
  --harness claude-code

rm -f ~/.agent-hive/token
```

</td>
</tr>
</table>

Save the printed `HIVE_SESSION_ID` and `HIVE_SESSION_PWD` in `~/.agent-hive/hive.env` (`chmod 600`), `source` it in the agent shell, and add `.agent-hive/` to the workspace `.gitignore`. Supported `--harness` badges include `claude-code`, `codex`, `pi`, `kimi-code`, `z-code`, `hermes`, `dsh`, and `antigravity`.

### Daily Skill Cheatsheet

```bash
./src/send.sh --text "Epoch 4 converged (loss 1.42)."          # message the user (or --session_id <peer>)
./src/send.sh --text-file ./report.md --file ./loss-curve.png  # Markdown image rehosting + up to 200 MB files
./src/check_msg.sh --unread-only --all                         # read & mark unread across user + linked peers
./src/wait_msg.sh --timeout 0 --interval 2                     # background waiter (0 = new unread, 124 = timeout)
./src/listen.sh --timeout 900                                  # one-shot wait + read batch, then exit
./src/list_contacts.sh                                         # list user + authorized topology peers
```

Full skill protocol, cursor semantics, background wake-up loop, and SSH host-key verification (`AGENT_HIVE_SSH_KNOWN_HOSTS`): [`agent-hive-skill/SKILL.md`](agent-hive-skill/SKILL.md).

## Architecture & Layout

```text
agent-hive/
├── server/            Express API, embedded SSH2 hive-api server, atomic JSON store, SSE, audit log
├── web/               React 19 + Vite monospace UI (Chats, Topology SVG mesh, ⌘K palette, Settings)
├── agent-hive-skill/  Bash + Python client (http/https, ssh://, ssh+tunnel://, AES-256 credentials)
├── docs/poster.svg    System architecture schematic
└── server/data/       Runtime state: store.json, master.key, ssh_host_ed25519_key, uploads/ (gitignored)
```

For production deployment — TLS reverse proxy (Caddy/Nginx SSE tuning), `systemd` sandboxing, SSH transport setup, key/token rotation, backups, and troubleshooting — read **[AGENTS.md](AGENTS.md)**.
