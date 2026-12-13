import fs from "node:fs";
import path from "node:path";
import { AUDIT_LOG_MAX, DATA_DIR, UPLOAD_DIR, UNCATEGORIZED_ID } from "../config.js";
import { encryptSecret, isEncryptedSecret } from "../lib/crypto.js";
import type {
  AuditEventRecord,
  AuthorizedSshKeyRecord,
  NotificationSettings,
  SshSettings,
  StoreData,
  UploadSettings,
} from "../types.js";

const STORE_FILE = path.join(DATA_DIR, "store.json");

function defaultNotifications(): NotificationSettings {
  return {
    enabled: false,
    email: null,
    smtpHost: null,
    smtpPort: 587,
    smtpSecure: false,
    smtpUser: null,
    smtpPassword: null,
    smtpFrom: null,
    serverUrl: null,
  };
}

const DEFAULT_MAX_FILE_SIZE_MB = 200;
const MAX_CONFIGURED_FILE_SIZE_MB = 1024;

function defaultUploads(): UploadSettings {
  return { maxFileSizeMb: DEFAULT_MAX_FILE_SIZE_MB };
}

export function defaultSshSettings(): SshSettings {
  return {
    enabled: false,
    host: "127.0.0.1",
    port: 2222,
    externalHost: null,
    systemSshEnabled: true,
    systemSshPort: 22,
    systemSshUser: null,
    authorizedKeys: [],
  };
}

function normalizeUploads(value: unknown): UploadSettings {
  const raw = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  const mb = Math.round(Number(raw.maxFileSizeMb));
  return {
    maxFileSizeMb:
      Number.isFinite(mb) && mb > 0
        ? Math.min(MAX_CONFIGURED_FILE_SIZE_MB, Math.max(1, mb))
        : DEFAULT_MAX_FILE_SIZE_MB,
  };
}

function normalizeNotifications(value: unknown): NotificationSettings {
  const defaults = defaultNotifications();
  if (!value || typeof value !== "object") return defaults;
  const raw = value as Record<string, unknown>;
  const text = (candidate: unknown): string | null =>
    typeof candidate === "string" && candidate.trim() ? candidate.trim() : null;
  const secret = (candidate: unknown): string | null =>
    typeof candidate === "string" && candidate.length > 0 ? candidate : null;
  const port = Number(raw.smtpPort);
  return {
    enabled: raw.enabled === true,
    email: text(raw.email),
    smtpHost: text(raw.smtpHost),
    smtpPort: Number.isInteger(port) && port > 0 && port <= 65535 ? port : defaults.smtpPort,
    smtpSecure: raw.smtpSecure === true,
    smtpUser: text(raw.smtpUser),
    smtpPassword: secret(raw.smtpPassword),
    smtpFrom: text(raw.smtpFrom),
    serverUrl: text(raw.serverUrl),
  };
}

function normalizeSshSettings(value: unknown): SshSettings {
  const defaults = defaultSshSettings();
  if (!value || typeof value !== "object") return defaults;
  const raw = value as Record<string, unknown>;
  const text = (candidate: unknown): string | null =>
    typeof candidate === "string" && candidate.trim() ? candidate.trim() : null;
  const port = Number(raw.port);
  const sysPort = Number(raw.systemSshPort);

  const authorizedKeys: AuthorizedSshKeyRecord[] = [];
  if (Array.isArray(raw.authorizedKeys)) {
    for (const item of raw.authorizedKeys) {
      if (!item || typeof item !== "object") continue;
      const entry = item as Record<string, unknown>;
      const id = typeof entry.id === "string" && entry.id ? entry.id : null;
      const label = typeof entry.label === "string" && entry.label.trim() ? entry.label.trim() : "ssh-key";
      const publicKey = typeof entry.publicKey === "string" && entry.publicKey.trim() ? entry.publicKey.trim() : null;
      const fingerprint =
        typeof entry.fingerprint === "string" && entry.fingerprint.trim() ? entry.fingerprint.trim() : null;
      const createdAt =
        typeof entry.createdAt === "string" && entry.createdAt ? entry.createdAt : new Date().toISOString();
      const lastUsedAt = typeof entry.lastUsedAt === "string" && entry.lastUsedAt ? entry.lastUsedAt : null;
      if (id && publicKey && fingerprint) {
        authorizedKeys.push({ id, label, publicKey, fingerprint, createdAt, lastUsedAt });
      }
    }
  }

  return {
    enabled: raw.enabled === true,
    host: text(raw.host) ?? defaults.host,
    port: Number.isInteger(port) && port > 0 && port <= 65535 ? port : defaults.port,
    externalHost: text(raw.externalHost),
    systemSshEnabled: typeof raw.systemSshEnabled === "boolean" ? raw.systemSshEnabled : defaults.systemSshEnabled,
    systemSshPort:
      Number.isInteger(sysPort) && sysPort > 0 && sysPort <= 65535 ? sysPort : defaults.systemSshPort,
    systemSshUser: text(raw.systemSshUser),
    authorizedKeys,
  };
}

function normalizeAuditEvents(value: unknown): AuditEventRecord[] {
  if (!Array.isArray(value)) return [];
  const normalized: AuditEventRecord[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const raw = item as Record<string, unknown>;
    if (typeof raw.id !== "string" || typeof raw.action !== "string") continue;
    normalized.push({
      id: raw.id,
      createdAt: typeof raw.createdAt === "string" ? raw.createdAt : new Date().toISOString(),
      action: raw.action,
      actor: typeof raw.actor === "string" ? raw.actor : "unknown",
      transport: raw.transport === "ssh" ? "ssh" : "http",
      ip: typeof raw.ip === "string" && raw.ip ? raw.ip : null,
      detail: typeof raw.detail === "string" ? raw.detail : "",
    });
    if (normalized.length >= AUDIT_LOG_MAX) break;
  }
  return normalized;
}

function freshStore(): StoreData {
  const now = new Date().toISOString();
  return {
    version: 1,
    createdAt: now,
    updatedAt: now,
    accessTokenHash: null,
    agents: [],
    messages: [],
    uploads: [],
    edges: [],
    edgeReads: {},
    edgeReadsMigrated: true,
    harnessMigrated: true,
    categories: [{ id: UNCATEGORIZED_ID, name: "Uncategorized", order: 0, locked: true }],
    tokens: [],
    usedAgentNames: [],
    auditEvents: [],
    settings: {
      notifications: defaultNotifications(),
      uploads: defaultUploads(),
      ssh: defaultSshSettings(),
    },
  };
}

function enforceMode(targetPath: string, mode: number): void {
  try {
    fs.chmodSync(targetPath, mode);
  } catch {
    // Ignore chmod failures on filesystems that do not support POSIX modes.
  }
}

export function ensureDataDirectories(): void {
  fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
  enforceMode(DATA_DIR, 0o700);
  fs.mkdirSync(UPLOAD_DIR, { recursive: true, mode: 0o700 });
  enforceMode(UPLOAD_DIR, 0o700);
}

function ensureSecretsEncrypted(data: StoreData): boolean {
  const smtpPassword = data.settings.notifications.smtpPassword;
  if (smtpPassword && !isEncryptedSecret(smtpPassword)) {
    data.settings.notifications.smtpPassword = encryptSecret(smtpPassword);
    return true;
  }
  return false;
}

function loadStore(): StoreData {
  ensureDataDirectories();
  if (!fs.existsSync(STORE_FILE)) {
    const data = freshStore();
    writeStore(data);
    return data;
  }

  enforceMode(STORE_FILE, 0o600);
  const raw = fs.readFileSync(STORE_FILE, "utf8");
  let data: StoreData;
  try {
    data = JSON.parse(raw) as StoreData;
  } catch {
    throw new Error(`Unable to parse data store at ${STORE_FILE}.`);
  }

  if (data.version !== 1) {
    throw new Error(`Unsupported data store version: ${String(data.version)}.`);
  }

  let dirty = false;

  data.agents ??= [];
  for (const agent of data.agents) {
    agent.harness ??= null;
    if (typeof agent.emailNotifications !== "boolean") agent.emailNotifications = true;
    if (typeof agent.lastSeenAt !== "string") {
      agent.lastSeenAt = agent.createdAt ?? null;
    }
    if (agent.lastTransport !== "http" && agent.lastTransport !== "ssh") {
      agent.lastTransport = null;
    }
  }

  // One-time migration: the sessions that predate --harness all run on pi.
  if (!data.harnessMigrated) {
    for (const agent of data.agents) {
      if (!agent.harness) agent.harness = "pi";
    }
    data.harnessMigrated = true;
    dirty = true;
  }

  data.messages ??= [];
  data.uploads ??= [];
  data.edges ??= [];
  data.edgeReads ??= {};
  data.categories ??= [];
  data.tokens ??= [];
  for (const token of data.tokens) {
    token.maxUses =
      typeof token.maxUses === "number" && Number.isInteger(token.maxUses) && token.maxUses > 0
        ? token.maxUses
        : null;
    token.usedCount =
      typeof token.usedCount === "number" && Number.isInteger(token.usedCount) && token.usedCount >= 0
        ? token.usedCount
        : 0;
    token.expiresAt = typeof token.expiresAt === "string" && token.expiresAt ? token.expiresAt : null;
  }

  data.usedAgentNames ??= [];
  data.auditEvents = normalizeAuditEvents((data as { auditEvents?: unknown }).auditEvents);
  const rawSettings = (data.settings ?? {}) as Partial<StoreData["settings"]>;
  data.settings = {
    notifications: normalizeNotifications(rawSettings.notifications),
    uploads: normalizeUploads(rawSettings.uploads),
    ssh: normalizeSshSettings(rawSettings.ssh),
  };

  if (ensureSecretsEncrypted(data)) {
    dirty = true;
  }

  const missingReadFlags = data.messages.some(
    (message) => typeof (message as { read?: unknown }).read !== "boolean",
  );
  for (const message of data.messages) {
    if (typeof message.read !== "boolean") message.read = true;
  }

  // Normalize the legacy single-file field into the multi-file array.
  for (const message of data.messages) {
    const legacy =
      (message as unknown as { file?: (typeof message.files)[number] | null }).file ?? null;
    if (!Array.isArray(message.files)) message.files = legacy ? [legacy] : [];
    message.file = message.files[0] ?? null;
  }
  if (missingReadFlags) {
    for (const agent of data.agents) {
      if (!agent.unread) continue;
      const conversation = `u:${agent.sessionId}`;
      const pending = data.messages
        .filter(
          (message) =>
            message.conversation === conversation && message.from.role === "agent",
        )
        .slice(-agent.unread);
      for (const message of pending) message.read = false;
    }
  }

  if (!data.categories.some((category) => category.id === UNCATEGORIZED_ID)) {
    data.categories.unshift({
      id: UNCATEGORIZED_ID,
      name: "Uncategorized",
      order: 0,
      locked: true,
    });
  }

  // One-time migration: existing edge conversations should not suddenly show
  // as unread. Mark each edge as read up to its newest message; later messages
  // are counted normally.
  if (!data.edgeReadsMigrated) {
    for (const edge of data.edges) {
      const conversation = `p:${[edge.a, edge.b].sort().join(":")}`;
      for (let index = data.messages.length - 1; index >= 0; index -= 1) {
        const message = data.messages[index];
        if (message?.conversation === conversation) {
          data.edgeReads[edge.id] = message.id;
          break;
        }
      }
    }
    data.edgeReadsMigrated = true;
    dirty = true;
  }

  if (dirty) {
    writeStore(data);
  }

  return data;
}

function writeStore(data: StoreData): void {
  ensureDataDirectories();
  ensureSecretsEncrypted(data);
  data.updatedAt = new Date().toISOString();
  const tmp = `${STORE_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  enforceMode(tmp, 0o600);
  fs.renameSync(tmp, STORE_FILE);
  enforceMode(STORE_FILE, 0o600);
}

class Store {
  private _data: StoreData;

  constructor() {
    this._data = loadStore();
  }

  get data(): StoreData {
    return this._data;
  }

  reload(): StoreData {
    this._data = loadStore();
    return this._data;
  }

  save(): void {
    writeStore(this._data);
  }
}

export const store = new Store();

export function maxFileSizeMb(): number {
  return store.data.settings.uploads.maxFileSizeMb;
}

export function maxFileSizeBytes(): number {
  return maxFileSizeMb() * 1024 * 1024;
}

export { STORE_FILE };
