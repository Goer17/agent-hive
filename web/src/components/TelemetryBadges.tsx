import { Globe, Lock } from "lucide-react";
import type { AgentTransport } from "../types";
import { formatTimestamp, getAgentPresence } from "../lib/format";

interface PresenceDotProps {
  lastSeenAt?: string | null;
  nowMs?: number;
  overlay?: boolean;
}

export function PresenceDot({
  lastSeenAt,
  nowMs,
  overlay = false,
}: PresenceDotProps): React.JSX.Element {
  const presence = getAgentPresence(lastSeenAt, nowMs);
  const title = lastSeenAt
    ? `${presence.label} · last seen ${presence.relative} (${formatTimestamp(lastSeenAt)})`
    : "Offline · no activity recorded yet";

  return (
    <span
      className={`presence-dot is-${presence.state}${overlay ? " is-overlay" : ""}`}
      title={title}
      aria-label={presence.label}
    />
  );
}

interface PresencePillProps {
  lastSeenAt?: string | null;
  nowMs?: number;
  showRelative?: boolean;
}

export function PresencePill({
  lastSeenAt,
  nowMs,
  showRelative = false,
}: PresencePillProps): React.JSX.Element {
  const presence = getAgentPresence(lastSeenAt, nowMs);
  const title = lastSeenAt
    ? `${presence.label} · last seen ${presence.relative} (${formatTimestamp(lastSeenAt)})`
    : "Offline · no activity recorded yet";

  return (
    <span className={`presence-pill is-${presence.state}`} title={title}>
      <span className={`presence-dot is-${presence.state}`} aria-hidden="true" />
      <span>{presence.label}</span>
      {showRelative && lastSeenAt ? (
        <span className="presence-relative">· {presence.relative}</span>
      ) : null}
    </span>
  );
}

interface TransportPillProps {
  transport?: AgentTransport | null;
  compact?: boolean;
}

export function TransportPill({
  transport,
  compact = false,
}: TransportPillProps): React.JSX.Element | null {
  if (!transport) return null;
  const isSsh = transport === "ssh";

  return (
    <span
      className={`transport-pill ${isSsh ? "is-ssh" : "is-http"}${compact ? " is-compact" : ""}`}
      title={isSsh ? "Connected via SSH Ed25519 channel" : "Connected via HTTP/HTTPS"}
    >
      {isSsh ? <Lock size={compact ? 8.5 : 9.5} strokeWidth={2.2} /> : <Globe size={compact ? 8.5 : 9.5} strokeWidth={2} />}
      <span>{isSsh ? "SSH" : "HTTP"}</span>
    </span>
  );
}
