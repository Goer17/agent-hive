#!/usr/bin/env bash
# Shared helpers for the agent-hive skill (HTTP/HTTPS + SSH transports).
set -euo pipefail
umask 077

COMMON_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HIVE_SRC_DIR="$(cd "$COMMON_DIR/.." && pwd)"
HIVE_SKILL_DIR="$(cd "$HIVE_SRC_DIR/.." && pwd)"
HIVE_PY="$HIVE_SRC_DIR/lib/hive.py"
MAX_FILE_SIZE=209715200

# Optional local overrides. The server URL comes from AGENT_HIVE_URL.
if [[ -f "$HIVE_SKILL_DIR/.env" ]]; then
  # shellcheck disable=SC1091
  source "$HIVE_SKILL_DIR/.env"
fi

die() {
  printf 'error: %s\n' "$*" >&2
  exit 1
}

require_cmd() {
  command -v "$1" >/dev/null 2>&1 || die "missing required command: $1"
}

is_ssh_url() {
  case "${1:-}" in
    ssh://*|ssh+tunnel://*) return 0 ;;
    *) return 1 ;;
  esac
}

require_common() {
  require_cmd python3
  require_cmd openssl
}

require_transport() {
  local url="$1"
  if is_ssh_url "$url"; then
    require_cmd ssh
  else
    require_cmd curl
  fi
}

json_field() {
  local key="$1"
  local json="$2"
  printf '%s' "$json" | python3 "$HIVE_PY" get "$key"
}

response_error() {
  local body="$1"
  local status="$2"
  local message=""
  message="$(json_field error "$body" 2>/dev/null || true)"
  printf '%s' "${message:-Request failed (HTTP $status).}"
}

normalize_server_url() {
  local url="$1"
  python3 "$HIVE_PY" normalize-url "$url"
}

resolve_ssh_key_path() {
  python3 "$HIVE_PY" resolve-ssh-key "$@"
}

find_session_dir() {
  if [[ -n "${HIVE_SESSION_DIR:-}" ]]; then
    [[ -f "$HIVE_SESSION_DIR/credentials.enc" ]] ||
      die "no credentials.enc in HIVE_SESSION_DIR"
    printf '%s' "$HIVE_SESSION_DIR"
    return
  fi

  local state_dir="${HIVE_STATE_DIR:-${HOME:-}/.agent-hive-sessions}"
  if [[ -n "${HIVE_STATE_DIR:-}${HOME:-}" && -f "$state_dir/$HIVE_SESSION_ID" ]]; then
    local registered_workspace
    registered_workspace="$(cat "$state_dir/$HIVE_SESSION_ID" 2>/dev/null || true)"
    if [[ -n "$registered_workspace" && -f "$registered_workspace/.agent-hive/$HIVE_SESSION_ID/credentials.enc" ]]; then
      printf '%s' "$registered_workspace/.agent-hive/$HIVE_SESSION_ID"
      return
    fi
  fi

  if [[ -n "${HIVE_WORKSPACE:-}" ]]; then
    if [[ -f "$HIVE_WORKSPACE/.agent-hive/$HIVE_SESSION_ID/credentials.enc" ]]; then
      printf '%s' "$HIVE_WORKSPACE/.agent-hive/$HIVE_SESSION_ID"
      return
    fi
  fi

  local dir="$PWD"
  while true; do
    if [[ -f "$dir/.agent-hive/$HIVE_SESSION_ID/credentials.enc" ]]; then
      printf '%s' "$dir/.agent-hive/$HIVE_SESSION_ID"
      return
    fi
    if [[ "$dir" == "/" ]]; then
      break
    fi
    dir="$(dirname "$dir")"
  done

  die "session directory not found for $HIVE_SESSION_ID; run from the agent workspace or set HIVE_WORKSPACE"
}

require_session_env() {
  [[ -n "${HIVE_SESSION_ID:-}" ]] || die "missing environment variable: HIVE_SESSION_ID"
  [[ -n "${HIVE_SESSION_PWD:-}" ]] || die "missing environment variable: HIVE_SESSION_PWD"
}

load_session() {
  require_common
  require_session_env

  local session_dir credentials configured_url configured_id configured_ssh_key configured_remote_port requested_url credentials_tmp
  session_dir="$(find_session_dir)"
  export HIVE_CRED_KEY="${HIVE_SESSION_ID}:${HIVE_SESSION_PWD}"
  credentials_tmp="$(mktemp)"

  if ! openssl enc -d -aes-256-cbc -salt -pbkdf2 -iter 100000 -md sha256 -base64 -A \
    -in "$session_dir/credentials.enc" -out "$credentials_tmp" \
    -pass env:HIVE_CRED_KEY 2>/dev/null; then
    rm -f "$credentials_tmp"
    die "unable to decrypt session credentials; check HIVE_SESSION_ID and HIVE_SESSION_PWD"
  fi
  credentials="$(cat "$credentials_tmp")"
  rm -f "$credentials_tmp"
  unset HIVE_CRED_KEY
  session_dir="$(cd "$session_dir" && pwd -P)"

  configured_id="$(json_field session_id "$credentials" 2>/dev/null || true)"
  [[ "$configured_id" == "$HIVE_SESSION_ID" ]] ||
    die "session credentials do not match HIVE_SESSION_ID"

  configured_remote_port="$(json_field remote_port "$credentials" 2>/dev/null || true)"
  if [[ -z "${AGENT_HIVE_REMOTE_PORT:-}" && -n "$configured_remote_port" ]]; then
    export AGENT_HIVE_REMOTE_PORT="$configured_remote_port"
  fi

  configured_url="$(json_field server_url "$credentials" 2>/dev/null || true)"
  requested_url="${AGENT_HIVE_URL:-$configured_url}"
  [[ -n "$requested_url" ]] ||
    die "missing AGENT_HIVE_URL; export the Agent Hive server URL"
  SERVER_URL="$(normalize_server_url "$requested_url")"
  require_transport "$SERVER_URL"

  configured_ssh_key="$(json_field ssh_key "$credentials" 2>/dev/null || true)"
  local effective_ssh_key="${AGENT_HIVE_SSH_KEY:-$configured_ssh_key}"
  if [[ -n "$effective_ssh_key" ]]; then
    if is_ssh_url "$SERVER_URL"; then
      AGENT_HIVE_SSH_KEY="$(resolve_ssh_key_path "$effective_ssh_key")"
    else
      AGENT_HIVE_SSH_KEY="$effective_ssh_key"
    fi
    export AGENT_HIVE_SSH_KEY
  fi

  SESSION_DIR="$session_dir"
  CREDENTIALS_JSON="$credentials"
  export HIVE_INBOX_DIR="$SESSION_DIR/inbox"
  export AGENT_HIVE_URL="$SERVER_URL"
}

api_post_unauth_json() {
  local server_url="$1"
  local path="$2"
  local payload="$3"
  local out_file="$4"
  local status

  if is_ssh_url "$server_url"; then
    status="$(
      HIVE_REQ_JSON="$payload" \
      python3 "$HIVE_PY" ssh-request \
        --no-auth \
        --url "$server_url" \
        --method POST \
        --path "$path" \
        --json-env HIVE_REQ_JSON \
        --output "$out_file"
    )" || exit 1
    printf '%s' "$status"
    return 0
  fi

  if ! status="$(
    curl -sS -o "$out_file" -w '%{http_code}' \
      --connect-timeout 10 \
      -X POST "$server_url$path" \
      -H "Content-Type: application/json" \
      --data-binary "$payload"
  )"; then
    die "unable to reach $server_url"
  fi
  printf '%s' "$status"
}

api_post_json() {
  local path="$1"
  local payload="$2"
  local tmp status body
  tmp="$(mktemp)"

  if is_ssh_url "$SERVER_URL"; then
    if ! status="$(
      HIVE_REQ_JSON="$payload" \
      python3 "$HIVE_PY" ssh-request \
        --url "$SERVER_URL" \
        --method POST \
        --path "$path" \
        --json-env HIVE_REQ_JSON \
        --output "$tmp"
    )"; then
      rm -f "$tmp"
      exit 1
    fi
  else
    if ! status="$(
      curl -sS -o "$tmp" -w '%{http_code}' \
        -X POST \
        -H "Content-Type: application/json" \
        -H "X-Hive-Session-Id: $HIVE_SESSION_ID" \
        -H "X-Hive-Session-Pwd: $HIVE_SESSION_PWD" \
        -d "$payload" \
        "$SERVER_URL$path"
    )"; then
      rm -f "$tmp"
      die "unable to reach $SERVER_URL"
    fi
  fi

  body="$(cat "$tmp")"
  rm -f "$tmp"

  if [[ "$status" -lt 200 || "$status" -ge 300 ]]; then
    die "$(response_error "$body" "$status")"
  fi
  printf '%s' "$body"
}

api_get() {
  local path="$1"
  local tmp status body
  tmp="$(mktemp)"

  if is_ssh_url "$SERVER_URL"; then
    if ! status="$(
      python3 "$HIVE_PY" ssh-request \
        --url "$SERVER_URL" \
        --method GET \
        --path "$path" \
        --output "$tmp"
    )"; then
      rm -f "$tmp"
      exit 1
    fi
  else
    if ! status="$(
      curl -sS -o "$tmp" -w '%{http_code}' \
        -H "X-Hive-Session-Id: $HIVE_SESSION_ID" \
        -H "X-Hive-Session-Pwd: $HIVE_SESSION_PWD" \
        "$SERVER_URL$path"
    )"; then
      rm -f "$tmp"
      die "unable to reach $SERVER_URL"
    fi
  fi

  body="$(cat "$tmp")"
  rm -f "$tmp"

  if [[ "$status" -lt 200 || "$status" -ge 300 ]]; then
    die "$(response_error "$body" "$status")"
  fi
  printf '%s' "$body"
}

# Backward-compatible aliases used across the skill scripts.
http_post_json() {
  api_post_json "$@"
}

http_get() {
  api_get "$@"
}

api_upload_single_file() {
  local path="$1"
  local field_name="$2"
  local file_path="$3"
  local out_file="$4"
  local status

  if is_ssh_url "$SERVER_URL"; then
    status="$(
      python3 "$HIVE_PY" ssh-request \
        --url "$SERVER_URL" \
        --method POST \
        --path "$path" \
        --form-file "${field_name}=${file_path}" \
        --output "$out_file"
    )" || exit 1
    printf '%s' "$status"
    return 0
  fi

  if ! status="$(
    curl -sS -o "$out_file" -w '%{http_code}' \
      --connect-timeout 10 \
      -X POST \
      -H "X-Hive-Session-Id: $HIVE_SESSION_ID" \
      -H "X-Hive-Session-Pwd: $HIVE_SESSION_PWD" \
      -F "${field_name}=@${file_path}" \
      "$SERVER_URL$path"
  )"; then
    die "unable to reach $SERVER_URL"
  fi
  printf '%s' "$status"
}

api_send_message() {
  local target="$1"
  local has_text="$2"
  local text="$3"
  local out_file="$4"
  shift 4
  local attached_files=("$@")
  local status attached_file

  if is_ssh_url "$SERVER_URL"; then
    local ssh_args=(
      --url "$SERVER_URL"
      --method POST
      --path "/api/agent/messages"
      --output "$out_file"
      --form-env "to=HIVE_SEND_TO"
    )
    if [[ "$has_text" == "1" ]]; then
      ssh_args+=(--form-env "text=HIVE_SEND_TEXT")
    fi
    for attached_file in ${attached_files[@]+"${attached_files[@]}"}; do
      ssh_args+=(--form-file "files=${attached_file}")
    done
    status="$(
      HIVE_SEND_TO="$target" \
      HIVE_SEND_TEXT="$text" \
      python3 "$HIVE_PY" ssh-request "${ssh_args[@]}"
    )" || exit 1
    printf '%s' "$status"
    return 0
  fi

  local curl_args=(
    -sS
    -o "$out_file"
    -w '%{http_code}'
    --connect-timeout 10
    -X POST
    -H "X-Hive-Session-Id: $HIVE_SESSION_ID"
    -H "X-Hive-Session-Pwd: $HIVE_SESSION_PWD"
    --form-string "to=$target"
  )
  if [[ "$has_text" == "1" ]]; then
    curl_args+=(--form-string "text=$text")
  fi
  for attached_file in ${attached_files[@]+"${attached_files[@]}"}; do
    curl_args+=(-F "files=@${attached_file}")
  done
  if ! status="$(curl "${curl_args[@]}" "$SERVER_URL/api/agent/messages")"; then
    die "unable to reach $SERVER_URL"
  fi
  printf '%s' "$status"
}

assert_contact() {
  local target="$1"
  if [[ "$target" == "user" ]]; then
    return 0
  fi
  [[ "$target" != "$HIVE_SESSION_ID" ]] || die "cannot target the current session"

  local contacts
  contacts="$(api_get "/api/agent/contacts")"
  if ! printf '%s' "$contacts" | python3 "$HIVE_PY" has-contact "$target"; then
    die "contact not found: $target"
  fi
}
