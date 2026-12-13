#!/usr/bin/env python3
"""Transport and JSON helpers for the agent-hive shell scripts."""

import base64
import json
import mimetypes
import os
import re
import subprocess
import sys
import threading
import urllib.error
import urllib.parse
import urllib.request
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import BinaryIO, Dict, List, Optional, Tuple

# Enforce owner-only file and directory creation with zero race window.
os.umask(0o077)

PAGE_LIMIT = 200
STREAM_CHUNK_SIZE = 65536

SAFE_USER_RE = re.compile(r"^[A-Za-z0-9._][A-Za-z0-9._-]{0,127}$")
SAFE_DNS_HOST_RE = re.compile(r"^[A-Za-z0-9._][A-Za-z0-9._-]{0,252}$")
SAFE_IPV6_HOST_RE = re.compile(r"^[0-9A-Fa-f:][0-9A-Fa-f:.%_A-Za-z-]{1,100}$")
PORT_STR_RE = re.compile(r"^[1-9][0-9]{0,4}$")

MD_IMAGE_RE = re.compile(
    r"!\[([^\]]*)\]\(\s*(<[^>]+>|[^)\s]+)(\s+(?:\"[^\"]*\"|'[^']*'))?\s*\)"
)


def fail(message: str, code: int = 1) -> None:
    print(f"error: {message}", file=sys.stderr)
    raise SystemExit(code)


def read_json():
    try:
        return json.load(sys.stdin)
    except json.JSONDecodeError:
        fail("server returned an invalid JSON response")


def human_size(size: int) -> str:
    if size < 1024:
        return f"{size} B"
    kb = size / 1024
    if kb < 1024:
        return f"{kb:.1f} KB" if kb < 10 else f"{kb:.0f} KB"
    mb = kb / 1024
    return f"{mb:.1f} MB" if mb < 10 else f"{mb:.0f} MB"


def parse_timestamp(value: str) -> str:
    normalized = value.strip()
    try:
        if normalized.endswith("Z"):
            normalized = normalized[:-1] + "+0000"
        if "." in normalized:
            parsed = datetime.strptime(normalized, "%Y-%m-%dT%H:%M:%S.%f%z")
        else:
            parsed = datetime.strptime(normalized, "%Y-%m-%dT%H:%M:%S%z")
        return parsed.astimezone().strftime("%y-%m-%d %H:%M:%S")
    except ValueError:
        return value


def parse_port_value(raw: str, label: str) -> int:
    value = raw.strip()
    if not PORT_STR_RE.match(value):
        fail(f"invalid {label}: {raw}")
    port = int(value)
    if port < 1 or port > 65535:
        fail(f"invalid {label}: {raw} (must be between 1 and 65535)")
    return port


def parse_endpoint(raw_url: str) -> Dict[str, object]:
    """Parse and strictly validate AGENT_HIVE_URL against option injection."""
    if not raw_url or not raw_url.strip():
        fail("missing AGENT_HIVE_URL; export the Agent Hive server URL")
    url = raw_url.strip()
    if any(ord(ch) < 32 or ord(ch) == 127 or ch.isspace() for ch in url):
        fail("invalid server URL: whitespace and control characters are not allowed")

    if "://" not in url:
        fail("server URL must start with http://, https://, ssh://, or ssh+tunnel://")

    scheme_part = url.split("://", 1)[0].lower()
    if scheme_part not in ("http", "https", "ssh", "ssh+tunnel"):
        fail("server URL must start with http://, https://, ssh://, or ssh+tunnel://")

    parsed = urllib.parse.urlsplit(url)
    netloc = parsed.netloc
    if not netloc or netloc.startswith("-") or netloc.startswith("@"):
        fail("invalid server URL: missing or malformed host")

    try:
        explicit_port = parsed.port
    except ValueError:
        fail("invalid port in server URL")
    if explicit_port is not None and (explicit_port < 1 or explicit_port > 65535):
        fail("invalid port in server URL (must be between 1 and 65535)")

    if scheme_part in ("http", "https"):
        host = parsed.hostname or ""
        if not host or host.startswith("-"):
            fail("invalid host in server URL")
        normalized = url.rstrip("/")
        if normalized.endswith("://"):
            fail("invalid host in server URL")
        return {
            "scheme": scheme_part,
            "is_ssh": False,
            "normalized": normalized,
            "host": host,
            "port": explicit_port,
        }

    # SSH transports: ssh:// and ssh+tunnel://
    if parsed.fragment:
        fail("SSH server URL must not include a #fragment")
    if parsed.path not in ("", "/"):
        fail("SSH server URL must not include a path")

    if "@" in netloc:
        userinfo, hostport = netloc.split("@", 1)
        if "@" in hostport or not userinfo:
            fail("invalid user@host syntax in SSH server URL")
        if ":" in userinfo or parsed.password is not None:
            fail("SSH server URL must not include a password; use SSH key authentication")
        user = parsed.username or ""
        if not user:
            fail("invalid SSH user in server URL")
    else:
        hostport = netloc
        user = "hive" if scheme_part == "ssh" else ""

    if not hostport or hostport.startswith("-") or hostport.endswith(":"):
        fail("invalid SSH host in server URL")

    if user:
        if user.startswith("-") or not SAFE_USER_RE.match(user):
            fail(f"invalid SSH user in server URL: {user}")

    host = parsed.hostname or ""
    if not host or host.startswith("-"):
        fail("invalid SSH host in server URL")

    if hostport.startswith("["):
        if ":" not in host or not SAFE_IPV6_HOST_RE.match(host):
            fail(f"invalid IPv6 SSH host in server URL: {host}")
    else:
        if ":" in host or not SAFE_DNS_HOST_RE.match(host):
            fail(f"invalid SSH host in server URL: {host}")

    default_port = 2222 if scheme_part == "ssh" else 22
    port = explicit_port if explicit_port is not None else default_port

    remote_port: Optional[int] = None
    if scheme_part == "ssh":
        if parsed.query:
            fail("ssh:// URL does not accept query parameters (use ssh+tunnel:// for ?remote_port=...)")
    else:
        query_Port: Optional[int] = None
        if parsed.query:
            pairs = urllib.parse.parse_qsl(parsed.query, keep_blank_values=True)
            seen_keys = set()
            for key, val in pairs:
                if key != "remote_port" or key in seen_keys:
                    fail("unsupported query parameter in ssh+tunnel:// URL (only remote_port is supported)")
                seen_keys.add(key)
                query_Port = parse_port_value(val, "remote_port")
        if query_Port is not None:
            remote_port = query_Port
        else:
            env_remote = os.environ.get("AGENT_HIVE_REMOTE_PORT", "").strip()
            if env_remote:
                remote_port = parse_port_value(env_remote, "AGENT_HIVE_REMOTE_PORT")
            else:
                remote_port = 3000

    normalized = f"{scheme_part}://{netloc}" + (f"?{parsed.query}" if parsed.query else "")
    return {
        "scheme": scheme_part,
        "is_ssh": True,
        "normalized": normalized,
        "user": user,
        "host": host,
        "port": port,
        "remote_port": remote_port,
    }


def resolve_ssh_key(raw_path: str, warn_perms: bool = False) -> str:
    cleaned = raw_path.strip()
    if not cleaned:
        fail("SSH key path is empty")
    if cleaned.startswith("-"):
        fail(f"invalid SSH key path: {cleaned}")
    expanded = os.path.abspath(os.path.expanduser(cleaned))
    if expanded.startswith("-"):
        fail(f"invalid SSH key path: {cleaned}")
    if not os.path.exists(expanded):
        fail(f"SSH key file not found: {cleaned}")
    if not os.path.isfile(expanded):
        fail(f"SSH key path is not a regular file: {cleaned}")
    if not os.access(expanded, os.R_OK):
        fail(f"SSH key file is not readable: {cleaned}")
    if warn_perms:
        try:
            mode = os.stat(expanded).st_mode
            if (mode & 0o077) != 0:
                print(
                    f"warning: {cleaned} is accessible by other users; chmod 600 is recommended",
                    file=sys.stderr,
                )
        except OSError:
            pass
    return expanded


def resolve_known_hosts_option() -> str:
    raw = os.environ.get("AGENT_HIVE_SSH_KNOWN_HOSTS", "").strip()
    if raw:
        if raw.startswith("-"):
            fail(f"invalid AGENT_HIVE_SSH_KNOWN_HOSTS path: {raw}")
        known_hosts = os.path.abspath(os.path.expanduser(raw))
    else:
        home = os.environ.get("HOME", "").strip()
        if home:
            known_hosts = os.path.join(home, ".agent-hive", "known_hosts")
        else:
            state_dir = os.environ.get("HIVE_STATE_DIR", "").strip() or "/tmp"
            known_hosts = os.path.join(state_dir, f"agent-hive-known_hosts-{os.getuid()}")

    if '"' in known_hosts or "\n" in known_hosts or "\r" in known_hosts:
        fail("invalid AGENT_HIVE_SSH_KNOWN_HOSTS path")

    parent = Path(known_hosts).parent
    try:
        parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    except OSError as exc:
        fail(f"unable to create SSH known_hosts directory {parent}: {exc}")

    if any(ch.isspace() for ch in known_hosts):
        return f'UserKnownHostsFile="{known_hosts}"'
    return f"UserKnownHostsFile={known_hosts}"


def resolve_strict_host_key_checking() -> str:
    raw = os.environ.get("AGENT_HIVE_SSH_STRICT", "").strip().lower()
    if raw in ("yes", "true", "1"):
        return "yes"
    if raw in ("", "no", "false", "0", "accept-new"):
        return "accept-new"
    fail(f"invalid AGENT_HIVE_SSH_STRICT value: {raw} (use 'yes' or unset for accept-new)")
    return "accept-new"


def build_tunnel_remote_command(remote_port: int) -> str:
    """Build a self-contained remote Python 3 loopback bridge matching hive-api framing."""
    bridge_source = f"""import http.client, json, sys
port = {int(remote_port)}
line = sys.stdin.buffer.readline()
if not line:
    sys.stderr.write("hive-tunnel: empty request\\n")
    raise SystemExit(1)
req = json.loads(line.decode("utf-8"))
method = str(req.get("method") or "GET").upper()
path = str(req.get("path") or "")
if not path.startswith("/api/agent/"):
    meta = json.dumps({{"status": 403, "headers": {{"content-type": "application/json"}}}}, separators=(",", ":")).encode("utf-8") + b"\\n"
    sys.stdout.buffer.write(meta + b'{{"error":"SSH transport only permits /api/agent/* paths."}}')
    sys.stdout.buffer.flush()
    raise SystemExit(0)
raw_headers = req.get("headers") or {{}}
headers = {{str(k): str(v) for k, v in raw_headers.items()}}
headers["Connection"] = "close"
has_len = any(k.lower() == "content-length" for k in headers)
if method in ("GET", "HEAD"):
    body = None
elif has_len:
    body = sys.stdin.buffer
else:
    body = sys.stdin.buffer.read()
    headers["Content-Length"] = str(len(body))
try:
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=120)
    conn.request(method, path, body=body, headers=headers)
    resp = conn.getresponse()
except Exception as exc:
    sys.stderr.write(f"hive-tunnel: unable to reach 127.0.0.1:{{port}}: {{exc}}\\n")
    raise SystemExit(1)
ctype = resp.getheader("Content-Type") or "application/octet-stream"
meta = json.dumps({{"status": resp.status, "headers": {{"content-type": ctype}}}}, separators=(",", ":")).encode("utf-8") + b"\\n"
sys.stdout.buffer.write(meta)
while True:
    chunk = resp.read(65536)
    if not chunk:
        break
    sys.stdout.buffer.write(chunk)
sys.stdout.buffer.flush()
conn.close()
"""
    encoded = base64.b64encode(bridge_source.encode("utf-8")).decode("ascii")
    return f"python3 -c 'import base64;exec(base64.b64decode(\"{encoded}\"))'"


def build_ssh_command(endpoint: Dict[str, object]) -> List[str]:
    strict_mode = resolve_strict_host_key_checking()
    known_hosts_opt = resolve_known_hosts_option()

    ssh_key_env = os.environ.get("AGENT_HIVE_SSH_KEY", "").strip()
    ssh_key_path = resolve_ssh_key(ssh_key_env) if ssh_key_env else ""

    user = str(endpoint.get("user") or "")
    host = str(endpoint["host"])
    port = int(endpoint["port"])  # type: ignore[arg-type]

    if user.startswith("-") or host.startswith("-"):
        fail("refusing SSH target starting with '-'")

    destination = f"{user}@{host}" if user else host
    if destination.startswith("-"):
        fail("refusing SSH target starting with '-'")

    if endpoint["scheme"] == "ssh":
        remote_cmd = "hive-api"
    else:
        remote_port = int(endpoint["remote_port"])  # type: ignore[arg-type]
        remote_cmd = build_tunnel_remote_command(remote_port)

    cmd = [
        "ssh",
        "-T",
        "-o",
        "BatchMode=yes",
        "-o",
        "ConnectTimeout=15",
        "-o",
        f"StrictHostKeyChecking={strict_mode}",
        "-o",
        known_hosts_opt,
    ]
    if ssh_key_path:
        cmd.extend(["-i", ssh_key_path, "-o", "IdentitiesOnly=yes"])
    cmd.extend(["-p", str(port), destination, remote_cmd])
    return cmd


def escape_multipart_param(value: str) -> str:
    cleaned = value.replace("\r", " ").replace("\n", " ")
    return cleaned.replace("\\", "\\\\").replace('"', '\\"')


class MultipartPayload:
    """Streams multipart/form-data fields and binary files with exact Content-Length."""

    def __init__(self, fields: List[Tuple[str, str]], files: List[Tuple[str, str]]) -> None:
        self.boundary = f"----HiveFormBoundary{uuid.uuid4().hex}"
        self.content_type = f"multipart/form-data; boundary={self.boundary}"
        self._segments: List[Tuple[str, object]] = []
        total = 0

        for name, value in fields:
            header = (
                f"--{self.boundary}\r\n"
                f'Content-Disposition: form-data; name="{escape_multipart_param(name)}"\r\n'
                f"\r\n"
            ).encode("utf-8")
            body = value.encode("utf-8")
            part = header + body + b"\r\n"
            self._segments.append(("bytes", part))
            total += len(part)

        for field_name, file_path in files:
            path_obj = Path(file_path)
            if not path_obj.is_file():
                fail(f"file not found: {file_path}")
            file_size = path_obj.stat().st_size
            filename = path_obj.name
            guessed_mime, _ = mimetypes.guess_type(filename)
            mime_type = guessed_mime or "application/octet-stream"
            header = (
                f"--{self.boundary}\r\n"
                f'Content-Disposition: form-data; name="{escape_multipart_param(field_name)}"; '
                f'filename="{escape_multipart_param(filename)}"\r\n'
                f"Content-Type: {mime_type}\r\n"
                f"\r\n"
            ).encode("utf-8")
            self._segments.append(("bytes", header))
            self._segments.append(("file", (file_path, file_size)))
            self._segments.append(("bytes", b"\r\n"))
            total += len(header) + file_size + 2

        closing = f"--{self.boundary}--\r\n".encode("utf-8")
        self._segments.append(("bytes", closing))
        total += len(closing)
        self.content_length = total

    def write_to(self, sink: BinaryIO) -> None:
        for kind, item in self._segments:
            if kind == "bytes":
                sink.write(item)  # type: ignore[arg-type]
            else:
                file_path, expected_size = item  # type: ignore[misc]
                remaining = int(expected_size)
                with open(str(file_path), "rb") as handle:
                    while remaining > 0:
                        chunk = handle.read(min(STREAM_CHUNK_SIZE, remaining))
                        if not chunk:
                            raise OSError(f"file truncated while uploading: {file_path}")
                        sink.write(chunk)
                        remaining -= len(chunk)


class SshTransportError(Exception):
    """Raised when an SSH hive-api exchange fails at the transport or framing layer."""


def format_ssh_stderr(stderr_bytes: bytes) -> str:
    text = stderr_bytes.decode("utf-8", errors="replace").strip()
    if not text:
        return ""
    lines = [
        line.strip()
        for line in text.splitlines()
        if line.strip() and not line.strip().startswith("Warning: Permanently added ")
    ]
    summary = "; ".join(lines) if lines else text.splitlines()[0].strip()
    return summary[:300]


def ssh_exchange(
    server_url: str,
    method: str,
    path: str,
    *,
    auth: bool = True,
    headers: Optional[Dict[str, str]] = None,
    body_bytes: Optional[bytes] = None,
    multipart: Optional[MultipartPayload] = None,
    output_file: Optional[Path] = None,
) -> Tuple[int, Dict[str, str], bytes]:
    """Execute one hive-api request over ssh:// or ssh+tunnel://."""
    if not path.startswith("/api/agent/"):
        raise SshTransportError(f"refusing non-agent API path over SSH: {path}")

    endpoint = parse_endpoint(server_url)
    if not endpoint.get("is_ssh"):
        raise SshTransportError(f"not an SSH URL: {server_url}")

    req_headers: Dict[str, str] = {}
    if headers:
        req_headers.update(headers)
    if auth:
        req_headers["X-Hive-Session-Id"] = os.environ.get("HIVE_SESSION_ID", "")
        req_headers["X-Hive-Session-Pwd"] = os.environ.get("HIVE_SESSION_PWD", "")

    if multipart is not None:
        req_headers["Content-Type"] = multipart.content_type
        req_headers["Content-Length"] = str(multipart.content_length)
    elif body_bytes is not None:
        req_headers.setdefault("Content-Type", "application/json")
        req_headers["Content-Length"] = str(len(body_bytes))

    frame_meta = (
        json.dumps(
            {
                "method": method.upper(),
                "path": path,
                "headers": req_headers,
            },
            separators=(",", ":"),
        ).encode("utf-8")
        + b"\n"
    )

    ssh_cmd = build_ssh_command(endpoint)
    try:
        proc = subprocess.Popen(
            ssh_cmd,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
    except OSError as exc:
        raise SshTransportError(f"unable to execute ssh: {exc}") from exc

    stderr_chunks: List[bytes] = []

    def drain_stderr() -> None:
        assert proc.stderr is not None
        while True:
            chunk = proc.stderr.read(16384)
            if not chunk:
                break
            stderr_chunks.append(chunk)

    stderr_thread = threading.Thread(target=drain_stderr, daemon=True)
    stderr_thread.start()

    assert proc.stdin is not None
    assert proc.stdout is not None

    try:
        proc.stdin.write(frame_meta)
        if multipart is not None:
            multipart.write_to(proc.stdin)
        elif body_bytes is not None and len(body_bytes) > 0:
            proc.stdin.write(body_bytes)
        proc.stdin.flush()
    except (BrokenPipeError, OSError):
        # The remote side may have closed early (e.g. auth failure or 413 response);
        # continue reading stdout/stderr for the actual status or SSH error.
        pass
    finally:
        try:
            proc.stdin.close()
        except OSError:
            pass

    meta_line = proc.stdout.readline()
    meta_obj = None
    if meta_line:
        try:
            parsed_meta = json.loads(meta_line.decode("utf-8"))
            if isinstance(parsed_meta, dict) and isinstance(parsed_meta.get("status"), int):
                meta_obj = parsed_meta
        except (UnicodeDecodeError, json.JSONDecodeError):
            meta_obj = None

    collected_bytes = b""
    if meta_obj is not None:
        if output_file is not None:
            output_file.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
            with open(output_file, "wb") as out_handle:
                while True:
                    chunk = proc.stdout.read(STREAM_CHUNK_SIZE)
                    if not chunk:
                        break
                    out_handle.write(chunk)
            os.chmod(output_file, 0o600)
        else:
            chunks: List[bytes] = []
            while True:
                chunk = proc.stdout.read(STREAM_CHUNK_SIZE)
                if not chunk:
                    break
                chunks.append(chunk)
            collected_bytes = b"".join(chunks)
    else:
        # Drain any remaining unexpected stdout before waiting.
        while proc.stdout.read(STREAM_CHUNK_SIZE):
            pass

    proc.stdout.close()
    returncode = proc.wait()
    stderr_thread.join(timeout=5)
    stderr_summary = format_ssh_stderr(b"".join(stderr_chunks))

    if meta_obj is None:
        detail = f" ({stderr_summary})" if stderr_summary else ""
        raise SshTransportError(f"unable to reach {server_url}{detail}")

    if returncode != 0:
        if output_file is not None:
            try:
                output_file.unlink()
            except OSError:
                pass
        detail = f" ({stderr_summary})" if stderr_summary else f" (ssh exit {returncode})"
        raise SshTransportError(f"unable to reach {server_url}{detail}")

    status_code = int(meta_obj["status"])
    raw_resp_headers = meta_obj.get("headers") or {}
    resp_headers = (
        {str(k).lower(): str(v) for k, v in raw_resp_headers.items()}
        if isinstance(raw_resp_headers, dict)
        else {}
    )
    return status_code, resp_headers, collected_bytes


def cmd_normalize_url(raw_url: str) -> None:
    endpoint = parse_endpoint(raw_url)
    print(str(endpoint["normalized"]))


def cmd_resolve_ssh_key(args: List[str]) -> None:
    warn_perms = False
    remaining: List[str] = []
    for item in args:
        if item == "--warn-perms":
            warn_perms = True
        else:
            remaining.append(item)
    if len(remaining) != 1:
        fail("usage: resolve-ssh-key [--warn-perms] PATH")
    print(resolve_ssh_key(remaining[0], warn_perms=warn_perms))


def cmd_ssh_request(args: List[str]) -> None:
    server_url = os.environ.get("AGENT_HIVE_URL", "")
    method = "GET"
    path = ""
    output_path = ""
    auth = True
    json_body: Optional[bytes] = None
    use_multipart = False
    form_fields: List[Tuple[str, str]] = []
    form_files: List[Tuple[str, str]] = []

    idx = 0
    while idx < len(args):
        arg = args[idx]
        if arg == "--no-auth":
            auth = False
            idx += 1
        elif arg == "--json-stdin":
            json_body = sys.stdin.buffer.read()
            idx += 1
        elif arg in (
            "--url",
            "--method",
            "--path",
            "--output",
            "--json-env",
            "--form-env",
            "--form-string",
            "--form-file",
        ):
            if idx + 1 >= len(args):
                fail(f"{arg} requires a value")
            val = args[idx + 1]
            idx += 2
            if arg == "--url":
                server_url = val
            elif arg == "--method":
                method = val.upper()
            elif arg == "--path":
                path = val
            elif arg == "--output":
                output_path = val
            elif arg == "--json-env":
                json_body = os.environ.get(val, "").encode("utf-8")
            elif arg == "--form-env":
                if "=" not in val:
                    fail("--form-env expects FIELD=ENV_VAR")
                field_name, env_name = val.split("=", 1)
                use_multipart = True
                form_fields.append((field_name, os.environ.get(env_name, "")))
            elif arg == "--form-string":
                if "=" not in val:
                    fail("--form-string expects FIELD=VALUE")
                field_name, field_val = val.split("=", 1)
                use_multipart = True
                form_fields.append((field_name, field_val))
            elif arg == "--form-file":
                if "=" not in val:
                    fail("--form-file expects FIELD=FILE_PATH")
                field_name, file_path = val.split("=", 1)
                use_multipart = True
                form_files.append((field_name, file_path))
        else:
            fail(f"unknown ssh-request option: {arg}")

    if not server_url:
        fail("missing server URL for ssh-request")
    if not path:
        fail("missing --path for ssh-request")
    if not output_path:
        fail("missing --output for ssh-request")

    multipart_payload = MultipartPayload(form_fields, form_files) if use_multipart else None
    try:
        status, _headers, _body = ssh_exchange(
            server_url,
            method,
            path,
            auth=auth,
            body_bytes=json_body,
            multipart=multipart_payload,
            output_file=Path(output_path),
        )
    except SshTransportError as exc:
        fail(str(exc))

    print(status)


def cmd_get(key: str) -> None:
    data = read_json()
    value = data.get(key)
    if value is None:
        raise SystemExit(1)
    if isinstance(value, (dict, list)):
        print(json.dumps(value))
    else:
        print(value)


def cmd_make_register_json() -> None:
    payload = {
        "token": os.environ.get("HIVE_TOKEN", ""),
        "workspace": os.environ.get("HIVE_WORKSPACE", "."),
        "task": os.environ.get("HIVE_TASK", ""),
        "harness": os.environ.get("HIVE_HARNESS", ""),
        "host": os.environ.get("HIVE_HOST", ""),
    }
    print(json.dumps(payload, separators=(",", ":")))


def cmd_make_credentials() -> None:
    response = read_json()
    credentials = {
        "session_id": response.get("session_id"),
        "session_pwd": response.get("session_pwd"),
        "name": response.get("name"),
        "host": response.get("host") or os.environ.get("HIVE_HOST", ""),
        "workspace": response.get("workspace") or os.environ.get("HIVE_WORKSPACE", "."),
        "task": response.get("task", ""),
        "harness": response.get("harness") or os.environ.get("HIVE_HARNESS", ""),
        "server_url": os.environ.get("AGENT_HIVE_URL", ""),
        "registered_at": datetime.now(timezone.utc).isoformat(),
        "format": 1,
    }
    ssh_key = os.environ.get("HIVE_SSH_KEY", "").strip()
    if ssh_key:
        credentials["ssh_key"] = ssh_key
    remote_port = os.environ.get("HIVE_REMOTE_PORT", "").strip()
    if remote_port:
        credentials["remote_port"] = remote_port
    for key in ("session_id", "session_pwd", "name"):
        if not credentials[key]:
            fail(f"registration response is missing {key}")
    print(json.dumps(credentials, separators=(",", ":")))


def cmd_last_message_id() -> None:
    data = read_json()
    messages = data.get("messages") or []
    if messages:
        print(messages[-1].get("id", ""))


def cmd_has_messages() -> None:
    data = read_json()
    messages = data.get("messages") or []
    raise SystemExit(0 if messages else 1)


def cmd_filter_unread() -> None:
    data = read_json()
    output = dict(data)
    output["messages"] = [
        message
        for message in (data.get("messages") or [])
        if not message.get("read") and is_incoming_message(message)
    ]
    print(json.dumps(output, separators=(",", ":")))


def is_incoming_message(message: dict) -> bool:
    """True when the message was sent *to* this agent (not by it)."""
    sender = message.get("from") or {}
    role = sender.get("role")
    if role == "user":
        return True
    if role != "agent":
        return False
    sender_id = str(sender.get("agent_id") or "")
    self_id = os.environ.get("HIVE_SESSION_ID", "")
    return bool(sender_id) and sender_id != self_id


def unread_incoming_ids(messages) -> set[str]:
    return {
        str(message.get("id"))
        for message in messages
        if message.get("id") and not message.get("read") and is_incoming_message(message)
    }


def read_seen_ids(path: str) -> set[str]:
    if not path:
        return set()
    try:
        text = Path(path).read_text(encoding="utf-8")
    except OSError:
        return set()
    return {line.strip() for line in text.splitlines() if line.strip()}


def cmd_filter_unseen() -> None:
    """Keep only unread incoming messages whose ids wait_msg.sh never printed."""
    data = read_json()
    seen = read_seen_ids(os.environ.get("HIVE_WAIT_SEEN_FILE", ""))
    output = dict(data)
    output["messages"] = [
        message
        for message in (data.get("messages") or [])
        if message.get("id")
        and not message.get("read")
        and is_incoming_message(message)
        and str(message.get("id")) not in seen
    ]
    print(json.dumps(output, separators=(",", ":")))


def cmd_update_seen() -> None:
    """Replace the wait-seen file with the current unread incoming ids."""
    data = read_json()
    path = os.environ.get("HIVE_WAIT_SEEN_FILE", "")
    if not path:
        fail("HIVE_WAIT_SEEN_FILE is required")
    ids = sorted(unread_incoming_ids(data.get("messages") or []))
    target = Path(path)
    target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    tmp = target.with_name(target.name + ".tmp")
    tmp.write_text("\n".join(ids) + ("\n" if ids else ""), encoding="utf-8")
    os.chmod(tmp, 0o600)
    os.replace(tmp, target)


def md_image_destination(match: re.Match) -> str:
    destination = match.group(2)
    if destination.startswith("<") and destination.endswith(">"):
        destination = destination[1:-1]
    return destination


def is_remote_image(destination: str) -> bool:
    return destination.lower().startswith(("http://", "https://"))


def cmd_md_image_paths() -> None:
    """Print unique absolute paths and http(s) URLs from markdown image links."""
    text = sys.stdin.read()
    seen = set()
    for match in MD_IMAGE_RE.finditer(text):
        destination = md_image_destination(match)
        if not destination.startswith("/") and not is_remote_image(destination):
            continue
        if destination not in seen:
            seen.add(destination)
            print(destination)


def cmd_md_replace_images() -> None:
    """Rewrite absolute markdown image paths using the path-to-url map file."""
    text = sys.stdin.read()
    map_path = os.environ.get("HIVE_IMAGE_MAP_FILE", "")
    mapping = {}
    if map_path:
        try:
            mapping = json.loads(Path(map_path).read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            fail(f"unable to read image map: {map_path}")

    def replace(match: re.Match) -> str:
        destination = md_image_destination(match)
        url = mapping.get(destination)
        if not url:
            return match.group(0)
        alt = match.group(1)
        title = match.group(3) or ""
        return f"![{alt}]({url}{title})"

    print(MD_IMAGE_RE.sub(replace, text), end="")


def cmd_md_add_image() -> None:
    """Record path -> url in the JSON map used by md-replace-images."""
    if len(sys.argv) != 5:
        fail("usage: md-add-image MAP_FILE PATH URL")
    map_path, key, value = sys.argv[2], sys.argv[3], sys.argv[4]
    try:
        mapping = json.loads(Path(map_path).read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        mapping = {}
    mapping[key] = value
    Path(map_path).write_text(json.dumps(mapping, separators=(",", ":")), encoding="utf-8")


def agent_get(path: str):
    """GET an agent API path over HTTP(S) or SSH; never raises on 4xx."""
    server_url = os.environ.get("AGENT_HIVE_URL", "").strip()
    endpoint = parse_endpoint(server_url)
    if endpoint.get("is_ssh"):
        try:
            status, _headers, body_bytes = ssh_exchange(
                str(endpoint["normalized"]),
                "GET",
                path,
                auth=True,
            )
        except SshTransportError as exc:
            fail(str(exc))
        try:
            payload = json.loads(body_bytes.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            payload = {}
        return status, payload

    base_url = str(endpoint["normalized"])
    request = urllib.request.Request(
        f"{base_url}{path}",
        headers={
            "X-Hive-Session-Id": os.environ.get("HIVE_SESSION_ID", ""),
            "X-Hive-Session-Pwd": os.environ.get("HIVE_SESSION_PWD", ""),
        },
    )
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            return response.status, json.loads(response.read().decode("utf-8"))
    except urllib.error.HTTPError as error:
        try:
            payload = json.loads(error.read().decode("utf-8"))
        except (json.JSONDecodeError, OSError, UnicodeDecodeError):
            payload = {}
        return error.code, payload
    except (urllib.error.URLError, OSError):
        fail(f"unable to reach {base_url}")


def cmd_fetch_unread() -> None:
    """Page forward from the stored cursor and print every message since then.

    `after=<message id>` returns the messages that follow a known id, so a
    listener can walk forward in PAGE_LIMIT chunks instead of silently dropping
    anything older than a `last=N` window. The cursor is only moved by the
    caller (HIVE_FETCH_CURSOR_OUT) once the batch was actually handled.
    """
    target = os.environ.get("HIVE_FETCH_TARGET", "user")
    cursor_file = os.environ.get("HIVE_FETCH_CURSOR_FILE", "")
    cursor_out = os.environ.get("HIVE_FETCH_CURSOR_OUT", "")
    bootstrap = int(os.environ.get("HIVE_FETCH_BOOTSTRAP", "200") or 200)
    quoted = urllib.parse.quote(target, safe="")

    cursor = ""
    if cursor_file and os.path.exists(cursor_file):
        try:
            cursor = Path(cursor_file).read_text(encoding="utf-8").strip()
        except OSError:
            cursor = ""

    contact = None
    messages = []
    paged = False

    if cursor:
        next_cursor = cursor
        while True:
            status, data = agent_get(
                f"/api/agent/messages?with={quoted}&after={urllib.parse.quote(next_cursor, safe='')}"
            )
            if status == 400:
                # The cursor message is gone (conversation cleared, store reset).
                # Start over from the newest window instead of failing the call.
                cursor = ""
                messages = []
                break
            if status != 200:
                fail(f"request failed (HTTP {status}): {data.get('error', 'unknown error')}")
            contact = data.get("contact") or contact
            page = data.get("messages") or []
            messages.extend(page)
            paged = True
            if len(page) < PAGE_LIMIT:
                break
            next_cursor = str(page[-1].get("id") or "")
            if not next_cursor:
                break

    if not paged:
        status, data = agent_get(f"/api/agent/messages?with={quoted}&last={bootstrap}")
        if status != 200:
            fail(f"request failed (HTTP {status}): {data.get('error', 'unknown error')}")
        contact = data.get("contact")
        messages = data.get("messages") or []

    print(json.dumps({"contact": contact, "messages": messages}, separators=(",", ":")))

    newest = str((messages[-1] or {}).get("id") or "") if messages else ""
    if cursor_out and newest:
        try:
            Path(cursor_out).write_text(newest, encoding="utf-8")
            os.chmod(cursor_out, 0o600)
        except OSError:
            fail(f"unable to write cursor file: {cursor_out}")


def cmd_make_read_json() -> None:
    data = read_json()
    ids = [
        str(message.get("id", ""))
        for message in (data.get("messages") or [])
        if message.get("id")
    ]
    target = os.environ.get("HIVE_TARGET", "user")
    chunk = int(os.environ.get("HIVE_READ_CHUNK", "0") or 0)
    # The read endpoint accepts at most 200 ids per call, and paging can surface
    # far more than that in one batch, so emit one payload per chunk.
    size = chunk if chunk > 0 else max(len(ids), 1)
    payloads = [
        {"with": target, "ids": ids[start:start + size]}
        for start in range(0, len(ids), size)
    ] or [{"with": target, "ids": []}]
    for payload in payloads:
        print(json.dumps(payload, separators=(",", ":")))


def cmd_render_unread() -> None:
    data = read_json()
    count = int(data.get("unread_count") or 0)
    latest = data.get("latest") or {}
    noun = "message" if count == 1 else "messages"
    if not latest:
        print(f"{count} unread {noun}.")
        return
    sender = (latest.get("from") or {}).get("name", "unknown")
    timestamp = parse_timestamp(str(latest.get("created_at", "")))
    print(f"{count} unread {noun}. Latest from {sender} at {timestamp}.")


def cmd_render_unread_list() -> None:
    """Render the per-conversation unread list returned by POST /agent/messages."""
    data = read_json()
    unread = data.get("unread") or {}
    count = int(unread.get("count") or 0)
    conversations = unread.get("conversations") or []
    if count <= 0 or not isinstance(conversations, list):
        return
    noun = "message" if count == 1 else "messages"
    print(f"{count} unread {noun}:")
    for item in conversations:
        if not isinstance(item, dict):
            continue
        number = int(item.get("count") or 0)
        if number <= 0:
            continue
        name = str(item.get("name") or item.get("target") or "unknown")
        print(f"  {name}: {number}")


def cmd_has_contact(target: str) -> None:
    data = read_json()
    contacts = data.get("contacts") or []
    if not any(item.get("session_id") == target for item in contacts):
        raise SystemExit(1)


def cmd_contact_ids() -> None:
    data = read_json()
    for contact in data.get("contacts") or []:
        session_id = str(contact.get("session_id") or "")
        if session_id and session_id != "user":
            print(session_id)


def cmd_render_contacts() -> None:
    data = read_json()
    contacts = data.get("contacts") or []
    rows = [("SESSION_ID", "NAME", "TASK")]
    for contact in contacts:
        rows.append(
            (
                str(contact.get("session_id", "")),
                str(contact.get("name", "")),
                str(contact.get("task", "-") or "-"),
            )
        )
    widths = [max(len(row[index]) for row in rows) for index in range(3)]
    for row in rows:
        print(
            f"{row[0].ljust(widths[0])}  "
            f"{row[1].ljust(widths[1])}  "
            f"{row[2]}"
        )


def safe_file_name(name: str) -> str:
    cleaned = Path(name.replace("\\", "/")).name
    cleaned = re.sub(r"[^A-Za-z0-9._ -]", "_", cleaned).strip()
    return (cleaned or "file")[:180]


def agent_file_path(file: dict) -> str:
    raw_url = str(file.get("url") or "").strip()
    if raw_url.startswith("/api/agent/files/"):
        return raw_url
    if raw_url.startswith("/api/files/"):
        return "/api/agent/files/" + raw_url[len("/api/files/"):]
    raw_id = str(file.get("id") or "").strip()
    if raw_id:
        return f"/api/agent/files/{urllib.parse.quote(raw_id, safe='')}"
    return raw_url


def download_file(file: dict, inbox: Path, server_url: str) -> str:
    inbox.mkdir(parents=True, exist_ok=True, mode=0o700)
    message_id = str(file.get("_message_id", ""))[:8]
    file_id = str(file.get("id", ""))[:8]
    name = safe_file_name(str(file.get("name", "file")))
    stem = f"{message_id}-{file_id}-" if file_id else f"{message_id}-"
    destination = inbox / f"{stem}{name}"
    if destination.exists():
        return str(destination)

    api_path = agent_file_path(file)
    if not api_path or not api_path.startswith("/api/agent/"):
        return f"download failed: invalid file URL ({api_path or 'empty'})"

    tmp_dest = inbox / f".{destination.name}.part.{os.getpid()}"
    endpoint = parse_endpoint(server_url)

    if endpoint.get("is_ssh"):
        try:
            status, _headers, _unused = ssh_exchange(
                str(endpoint["normalized"]),
                "GET",
                api_path,
                auth=True,
                output_file=tmp_dest,
            )
            if status < 200 or status >= 300:
                error_msg = f"HTTP {status}"
                try:
                    err_data = json.loads(tmp_dest.read_text(encoding="utf-8"))
                    if isinstance(err_data, dict) and err_data.get("error"):
                        error_msg = str(err_data["error"])
                except (OSError, UnicodeDecodeError, json.JSONDecodeError):
                    pass
                try:
                    tmp_dest.unlink()
                except OSError:
                    pass
                return f"download failed: {error_msg}"
            os.chmod(tmp_dest, 0o600)
            os.replace(tmp_dest, destination)
            return str(destination)
        except (SshTransportError, OSError) as error:
            try:
                tmp_dest.unlink()
            except OSError:
                pass
            return f"download failed: {error}"

    url = f"{endpoint['normalized']}{api_path}"
    request = urllib.request.Request(
        url,
        headers={
            "X-Hive-Session-Id": os.environ.get("HIVE_SESSION_ID", ""),
            "X-Hive-Session-Pwd": os.environ.get("HIVE_SESSION_PWD", ""),
        },
    )
    try:
        with urllib.request.urlopen(request, timeout=60) as response:
            with open(tmp_dest, "wb") as out_handle:
                while True:
                    chunk = response.read(STREAM_CHUNK_SIZE)
                    if not chunk:
                        break
                    out_handle.write(chunk)
        os.chmod(tmp_dest, 0o600)
        os.replace(tmp_dest, destination)
        return str(destination)
    except (urllib.error.URLError, OSError) as error:
        try:
            tmp_dest.unlink()
        except OSError:
            pass
        return f"download failed: {error}"


def cmd_render_messages() -> None:
    data = read_json()
    messages = data.get("messages") or []
    inbox = Path(os.environ.get("HIVE_INBOX_DIR", "inbox"))
    server_url = os.environ.get("AGENT_HIVE_URL", "").strip()
    if not messages:
        print("No messages.")
        return

    for message in messages:
        timestamp = parse_timestamp(str(message.get("created_at", "")))
        sender = message.get("from", {}).get("name", "unknown")
        print(f"[{timestamp}] {sender}:")
        text = str(message.get("text", ""))
        if text:
            for line in text.splitlines() or [""]:
                print(f"  {line}")
        attachments = message.get("files")
        if not isinstance(attachments, list):
            attachments = [message["file"]] if message.get("file") else []
        for attachment in attachments:
            file_info = dict(attachment)
            file_info["_message_id"] = message.get("id", "")
            destination = download_file(file_info, inbox, server_url)
            print(
                f"  [file] {attachment.get('name', 'file')} "
                f"({human_size(int(attachment.get('size', 0)))}) -> {destination}"
            )
        print()


def main() -> None:
    if len(sys.argv) < 2:
        fail("missing command")
    command = sys.argv[1]
    if command == "get" and len(sys.argv) == 3:
        cmd_get(sys.argv[2])
    elif command == "normalize-url" and len(sys.argv) == 3:
        cmd_normalize_url(sys.argv[2])
    elif command == "resolve-ssh-key":
        cmd_resolve_ssh_key(sys.argv[2:])
    elif command == "ssh-request":
        cmd_ssh_request(sys.argv[2:])
    elif command == "make-register-json":
        cmd_make_register_json()
    elif command == "make-credentials":
        cmd_make_credentials()
    elif command == "last-message-id":
        cmd_last_message_id()
    elif command == "has-messages":
        cmd_has_messages()
    elif command == "filter-unread":
        cmd_filter_unread()
    elif command == "filter-unseen":
        cmd_filter_unseen()
    elif command == "update-seen":
        cmd_update_seen()
    elif command == "md-image-paths":
        cmd_md_image_paths()
    elif command == "md-replace-images":
        cmd_md_replace_images()
    elif command == "md-add-image":
        cmd_md_add_image()
    elif command == "fetch-unread":
        cmd_fetch_unread()
    elif command == "make-read-json":
        cmd_make_read_json()
    elif command == "render-unread":
        cmd_render_unread()
    elif command == "render-unread-list":
        cmd_render_unread_list()
    elif command == "has-contact" and len(sys.argv) == 3:
        cmd_has_contact(sys.argv[2])
    elif command == "contact-ids":
        cmd_contact_ids()
    elif command == "render-contacts":
        cmd_render_contacts()
    elif command == "render-messages":
        cmd_render_messages()
    else:
        fail(f"unknown command: {' '.join(sys.argv[1:])}")


if __name__ == "__main__":
    main()
