#!/usr/bin/env bash
set -euo pipefail
umask 077

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/common.sh
source "$SCRIPT_DIR/lib/common.sh"

usage() {
  cat <<'EOF'
Usage: register.sh (--token TOKEN | --token-file PATH) [--workspace PATH] --task TASK [--harness NAME] [--ssh-key PATH]

Register this agent session with the Agent Hive server over HTTP(S) or SSH.
The workspace defaults to the current directory. Encrypted credentials are
written to <workspace>/.agent-hive/<session_id>/credentials.enc (mode 600).

Pass the registration token with exactly one of:
  --token TOKEN        Token value on the command line (visible in ps/history).
  --token-file PATH    File holding the token; the file is read and not echoed.
                       Preferred: it keeps the token out of `ps` and shell
                       history. Delete the file once registration succeeds.

Optional SSH flag:
  --ssh-key PATH       Private key used for ssh:// or ssh+tunnel:// URLs.
                       Persisted in credentials.enc; AGENT_HIVE_SSH_KEY in the
                       environment takes precedence on subsequent commands.

Supported AGENT_HIVE_URL schemes:
  https://host[:port]                         HTTPS / HTTP transport
  ssh://[user@]host[:port]                    Built-in Agent Hive SSH (default hive@host:2222)
  ssh+tunnel://[user@]host[:port][?remote_port=3000]
                                              System OpenSSH loopback bridge (default port 22)

Environment:
  AGENT_HIVE_URL              Agent Hive server URL (required)
  AGENT_HIVE_SSH_KEY          SSH private key path (overrides stored ssh_key)
  AGENT_HIVE_SSH_KNOWN_HOSTS  SSH known_hosts path (default: ~/.agent-hive/known_hosts)
  AGENT_HIVE_SSH_STRICT       Set to "yes" to require pre-populated known_hosts
  AGENT_HIVE_REMOTE_PORT      Loopback HTTP port for ssh+tunnel:// (default: 3000)
  HIVE_HOST                   Host name reported to the server (default: hostname)
EOF
}

token=""
token_file=""
workspace="."
task=""
harness=""
ssh_key=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --token)
      [[ $# -ge 2 ]] || die "--token requires a value"
      token="$2"
      shift 2
      ;;
    --token-file)
      [[ $# -ge 2 ]] || die "--token-file requires a value"
      token_file="$2"
      shift 2
      ;;
    --workspace)
      [[ $# -ge 2 ]] || die "--workspace requires a value"
      workspace="$2"
      shift 2
      ;;
    --task)
      [[ $# -ge 2 ]] || die "--task requires a value"
      task="$2"
      shift 2
      ;;
    --harness)
      [[ $# -ge 2 ]] || die "--harness requires a value"
      harness="$2"
      shift 2
      ;;
    --ssh-key)
      [[ $# -ge 2 ]] || die "--ssh-key requires a value"
      [[ -n "$2" ]] || die "--ssh-key requires a value"
      ssh_key="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      die "unknown argument: $1"
      ;;
  esac
done

require_common
require_cmd hostname

[[ -n "$token" || -n "$token_file" ]] || die "missing --token or --token-file"
[[ -z "$token" || -z "$token_file" ]] || die "--token and --token-file are mutually exclusive"
[[ -n "$task" ]] || die "missing --task"
[[ -d "$workspace" ]] || die "workspace does not exist: $workspace"
[[ -n "${AGENT_HIVE_URL:-}" ]] || die "missing environment variable: AGENT_HIVE_URL"

if [[ -n "$token_file" ]]; then
  [[ -e "$token_file" ]] || die "token file not found: $token_file"
  [[ -f "$token_file" ]] || die "token file is not a regular file: $token_file"
  [[ -r "$token_file" ]] || die "token file is not readable: $token_file"
  if python3 -c 'import os, sys; sys.exit(0 if (os.stat(sys.argv[1]).st_mode & 0o077) else 1)' "$token_file" 2>/dev/null; then
    printf 'warning: %s is readable by other users; chmod 600 is recommended\n' "$token_file" >&2
  fi
  # Strip line endings and surrounding whitespace so a trailing newline is fine.
  token="$(tr -d '\r\n' <"$token_file")"
  token="${token#"${token%%[![:space:]]*}"}"
  token="${token%"${token##*[![:space:]]}"}"
  [[ -n "$token" ]] || die "token file is empty: $token_file"
fi

workspace="$(cd -- "$workspace" && pwd -P)"
server_url="$(normalize_server_url "$AGENT_HIVE_URL")"
require_transport "$server_url"

resolved_ssh_key=""
if [[ -n "${AGENT_HIVE_SSH_KEY:-}" && -n "$ssh_key" ]]; then
  # Environment AGENT_HIVE_SSH_KEY takes precedence if both are set; still validate --ssh-key.
  _checked_cli_key="$(resolve_ssh_key_path --warn-perms "$ssh_key")"
  resolved_ssh_key="$(resolve_ssh_key_path --warn-perms "$AGENT_HIVE_SSH_KEY")"
elif [[ -n "$ssh_key" ]]; then
  resolved_ssh_key="$(resolve_ssh_key_path --warn-perms "$ssh_key")"
elif [[ -n "${AGENT_HIVE_SSH_KEY:-}" ]]; then
  resolved_ssh_key="$(resolve_ssh_key_path --warn-perms "$AGENT_HIVE_SSH_KEY")"
fi

if [[ -n "$resolved_ssh_key" ]]; then
  export AGENT_HIVE_SSH_KEY="$resolved_ssh_key"
fi

host="${HIVE_HOST:-$(hostname)}"

payload="$(
  HIVE_TOKEN="$token" \
  HIVE_WORKSPACE="$workspace" \
  HIVE_TASK="$task" \
  HIVE_HARNESS="$harness" \
  HIVE_HOST="$host" \
  python3 "$HIVE_PY" make-register-json
)"

response_file="$(mktemp)"
credentials_tmp=""
trap 'rm -f "$response_file" ${credentials_tmp:+"$credentials_tmp"}' EXIT

status="$(api_post_unauth_json "$server_url" "/api/agent/register" "$payload" "$response_file")"

response="$(cat "$response_file")"
if [[ "$status" -lt 200 || "$status" -ge 300 ]]; then
  die "$(response_error "$response" "$status")"
fi

session_id="$(json_field session_id "$response" 2>/dev/null || true)"
session_pwd="$(json_field session_pwd "$response" 2>/dev/null || true)"
name="$(json_field name "$response" 2>/dev/null || true)"
returned_workspace="$(json_field workspace "$response" 2>/dev/null || true)"

[[ -n "$session_id" ]] || die "registration response is missing session_id"
[[ -n "$session_pwd" ]] || die "registration response is missing session_pwd"
[[ -n "$name" ]] || die "registration response is missing name"
workspace="${returned_workspace:-$workspace}"

session_dir="$workspace/.agent-hive/$session_id"
mkdir -p "$session_dir"
chmod 700 "$workspace/.agent-hive" "$session_dir"

# Persist --ssh-key (if passed) or AGENT_HIVE_SSH_KEY inside credentials.enc.
persisted_ssh_key=""
if [[ -n "$ssh_key" ]]; then
  persisted_ssh_key="$(resolve_ssh_key_path "$ssh_key")"
elif [[ -n "$resolved_ssh_key" ]]; then
  persisted_ssh_key="$resolved_ssh_key"
fi

credentials="$(
  AGENT_HIVE_URL="$server_url" \
  HIVE_HOST="$host" \
  HIVE_SSH_KEY="$persisted_ssh_key" \
  HIVE_REMOTE_PORT="${AGENT_HIVE_REMOTE_PORT:-}" \
  python3 "$HIVE_PY" make-credentials <<<"$response"
)"

credentials_tmp="$(mktemp)"
printf '%s' "$credentials" >"$credentials_tmp"

if ! HIVE_CRED_KEY="$session_id:$session_pwd" openssl enc \
  -aes-256-cbc -salt -pbkdf2 -iter 100000 -md sha256 -base64 -A \
  -in "$credentials_tmp" -out "$session_dir/credentials.enc" \
  -pass env:HIVE_CRED_KEY 2>/dev/null; then
  die "failed to encrypt session credentials"
fi

chmod 600 "$session_dir/credentials.enc"
mkdir -p "$session_dir/inbox"
chmod 700 "$session_dir/inbox"
rm -f "$credentials_tmp"
credentials_tmp=""

state_dir="${HIVE_STATE_DIR:-${HOME:-}/.agent-hive-sessions}"
if [[ -n "${HIVE_STATE_DIR:-}${HOME:-}" ]]; then
  mkdir -p "$state_dir" 2>/dev/null || true
  chmod 700 "$state_dir" 2>/dev/null || true
  printf '%s\n' "$workspace" >"$state_dir/$session_id" 2>/dev/null || true
  chmod 600 "$state_dir/$session_id" 2>/dev/null || true
fi

printf 'Registered %s\n' "$name"
printf 'session_id=%s\n' "$session_id"
printf 'session_pwd=%s\n' "$session_pwd"
printf 'name=%s\n' "$name"
printf 'workspace=%s\n' "$workspace"
printf 'server=%s\n' "$server_url"
printf '\nExport these values for subsequent commands:\n'
printf '  export HIVE_SESSION_ID=%q\n' "$session_id"
printf '  export HIVE_SESSION_PWD=%q\n' "$session_pwd"
