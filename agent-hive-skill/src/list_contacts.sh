#!/usr/bin/env bash
set -euo pipefail
umask 077

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/common.sh
source "$SCRIPT_DIR/lib/common.sh"

usage() {
  cat <<'EOF'
Usage: list_contacts.sh

List the user and every agent connected to this session over HTTP(S) or SSH.

Environment:
  HIVE_SESSION_ID      Registered session id
  HIVE_SESSION_PWD     Session password
  AGENT_HIVE_URL       Optional endpoint override (https://, ssh://, ssh+tunnel://)
  AGENT_HIVE_SSH_KEY   Optional SSH private key override
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    -h|--help)
      usage
      exit 0
      ;;
    *)
      die "unknown argument: $1"
      ;;
  esac
done

load_session
body="$(api_get "/api/agent/contacts")"
printf '%s' "$body" | python3 "$HIVE_PY" render-contacts
