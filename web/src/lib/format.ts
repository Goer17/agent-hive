export type PresenceState = "online" | "idle" | "offline";

export interface AgentPresence {
  state: PresenceState;
  label: "Online" | "Idle" | "Offline";
  relative: string;
}

const ONLINE_WINDOW_MS = 2 * 60 * 1000;
const IDLE_WINDOW_MS = 15 * 60 * 1000;

export function getAgentPresence(
  lastSeenAt: string | null | undefined,
  nowMs = Date.now(),
): AgentPresence {
  if (!lastSeenAt) {
    return { state: "offline", label: "Offline", relative: "never seen" };
  }
  const timestamp = Date.parse(lastSeenAt);
  if (!Number.isFinite(timestamp)) {
    return { state: "offline", label: "Offline", relative: "unknown" };
  }
  const diffMs = Math.max(0, nowMs - timestamp);
  const relative = formatRelativeAge(diffMs);
  if (diffMs <= ONLINE_WINDOW_MS) {
    return { state: "online", label: "Online", relative };
  }
  if (diffMs <= IDLE_WINDOW_MS) {
    return { state: "idle", label: "Idle", relative };
  }
  return { state: "offline", label: "Offline", relative };
}

export function formatRelativeAge(diffMs: number): string {
  const seconds = Math.floor(diffMs / 1000);
  if (seconds < 15) return "just now";
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

export function formatExpiryBadge(
  expiresAt: string | null | undefined,
  nowMs = Date.now(),
): { label: string; expired: boolean; soon: boolean } {
  if (!expiresAt) {
    return { label: "No expiry", expired: false, soon: false };
  }
  const target = Date.parse(expiresAt);
  if (!Number.isFinite(target)) {
    return { label: "No expiry", expired: false, soon: false };
  }
  const remaining = target - nowMs;
  if (remaining <= 0) {
    return { label: "Expired", expired: true, soon: false };
  }
  const minutes = Math.ceil(remaining / 60_000);
  if (minutes < 60) {
    return { label: `Exp ${minutes}m`, expired: false, soon: true };
  }
  const hours = Math.ceil(remaining / 3_600_000);
  if (hours <= 48) {
    return { label: `Exp ${hours}h`, expired: false, soon: hours <= 3 };
  }
  const days = Math.ceil(remaining / 86_400_000);
  return { label: `Exp ${days}d`, expired: false, soon: false };
}

export function formatTimestamp(iso: string): string {
  const date = new Date(iso);
  const pad = (value: number): string => String(value).padStart(2, "0");
  return [
    String(date.getFullYear()).slice(2),
    "-",
    pad(date.getMonth() + 1),
    "-",
    pad(date.getDate()),
    " ",
    pad(date.getHours()),
    ":",
    pad(date.getMinutes()),
    ":",
    pad(date.getSeconds()),
  ].join("");
}

export function formatListTime(iso: string): string {
  const date = new Date(iso);
  const now = new Date();
  const pad = (value: number): string => String(value).padStart(2, "0");
  if (date.toDateString() === now.toDateString()) {
    return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  }
  if (date.getFullYear() === now.getFullYear()) {
    return `${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  }
  return `${String(date.getFullYear()).slice(2)}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(kb < 10 ? 1 : 0)} KB`;
  const mb = kb / 1024;
  return `${mb.toFixed(mb < 10 ? 1 : 0)} MB`;
}

export function previewText(text: string, limit = 72): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  return normalized.length > limit ? `${normalized.slice(0, limit)}…` : normalized;
}

export function avatarUrl(index: number): string {
  const safe = Math.min(24, Math.max(1, Math.round(index)));
  return `/avatars/avatar-${String(safe).padStart(2, "0")}.svg`;
}

export function maskToken(prefix: string): string {
  return `token ${prefix}-***`;
}

export function fileExtension(name: string): string {
  const parts = name.toLowerCase().split(".");
  return parts.length > 1 ? (parts.pop() ?? "") : "";
}

export function fileKind(name: string): "image" | "video" | "audio" | "archive" | "file" {
  const extension = fileExtension(name);
  if (["png", "jpg", "jpeg", "gif", "webp", "avif"].includes(extension)) return "image";
  if (["mp4", "webm", "mov", "ogv"].includes(extension)) return "video";
  if (["mp3", "wav", "ogg", "m4a", "flac"].includes(extension)) return "audio";
  if (["zip", "tar", "gz", "rar", "7z"].includes(extension)) return "archive";
  return "file";
}

export function pairKey(first: string, second: string): string {
  return [first, second].sort().join(":");
}
