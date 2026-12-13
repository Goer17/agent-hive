import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import ssh2 from "ssh2";
import type { Connection, ParsedKey, ServerChannel, Session, TcpipRequestInfo } from "ssh2";
import { PORT, SSH_HOST_KEY_FILE } from "../config.js";
import { newId } from "../lib/crypto.js";
import { badRequest, conflict, notFound } from "../lib/http.js";
import {
  INTERNAL_SSH_HEADER,
  INTERNAL_SSH_SECRET,
  registerSshTunnelSocket,
} from "../lib/transport.js";
import { ensureDataDirectories, store } from "../store/store.js";
import type {
  AuthorizedSshKeyRecord,
  PublicSshSettings,
  SshSettings,
} from "../types.js";
import { recordAuditEvent } from "./audit.service.js";

const MAX_HIVE_API_HEADER_BYTES = 64 * 1024;
const ALLOWED_HTTP_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"]);
const STRIPPED_REQUEST_HEADERS = new Set([
  "host",
  "connection",
  "keep-alive",
  "transfer-encoding",
  "upgrade",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "cookie",
  "authorization",
  "origin",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  INTERNAL_SSH_HEADER,
]);

interface HostKeyMaterial {
  privateKeyOpenSsh: string;
  publicKeyOpenSsh: string;
  fingerprint: string;
}

let cachedHostKey: HostKeyMaterial | null = null;
let cachedHostKeyPath: string | null = null;
let sshServer: ssh2.Server | null = null;
const activeConnections = new Set<Connection>();
let isListening = false;
let listenError: string | null = null;
let boundHost: string | null = null;
let boundPort: number | null = null;
let activeHttpPort: number = PORT;
let syncQueue: Promise<PublicSshSettings> = Promise.resolve({} as PublicSshSettings);

function enforceFileMode600(filePath: string): void {
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // Ignore chmod failures on filesystems without POSIX modes.
  }
}

function sshWireField(data: Buffer | string): Buffer {
  const buf = typeof data === "string" ? Buffer.from(data, "utf8") : data;
  const header = Buffer.alloc(4);
  header.writeUInt32BE(buf.length, 0);
  return Buffer.concat([header, buf]);
}

function generateOpenSshEd25519PrivateKey(comment = "agent-hive-host"): string {
  const { privateKey } = crypto.generateKeyPairSync("ed25519");
  const jwk = privateKey.export({ format: "jwk" });
  if (!jwk.d || !jwk.x) {
    throw new Error("Failed to export Ed25519 key material.");
  }

  const seed = Buffer.from(jwk.d, "base64url");
  const pubRaw = Buffer.from(jwk.x, "base64url");
  const keyType = "ssh-ed25519";
  const publicBlob = Buffer.concat([sshWireField(keyType), sshWireField(pubRaw)]);
  const checkBytes = crypto.randomBytes(4);

  const privatePayload = Buffer.concat([
    checkBytes,
    checkBytes,
    sshWireField(keyType),
    sshWireField(pubRaw),
    sshWireField(Buffer.concat([seed, pubRaw])),
    sshWireField(comment),
  ]);

  const padLen = (8 - (privatePayload.length % 8)) % 8;
  const padding = Buffer.alloc(padLen);
  for (let index = 0; index < padLen; index += 1) {
    padding[index] = index + 1;
  }

  const opensshContainer = Buffer.concat([
    Buffer.from("openssh-key-v1\0", "utf8"),
    sshWireField("none"),
    sshWireField("none"),
    sshWireField(Buffer.alloc(0)),
    Buffer.from([0, 0, 0, 1]),
    sshWireField(publicBlob),
    sshWireField(Buffer.concat([privatePayload, padding])),
  ]);

  const lines = opensshContainer.toString("base64").match(/.{1,70}/g) ?? [];
  return `-----BEGIN OPENSSH PRIVATE KEY-----\n${lines.join("\n")}\n-----END OPENSSH PRIVATE KEY-----\n`;
}

export function fingerprintForPublicBlob(publicBlob: Buffer): string {
  const digest = crypto.createHash("sha256").update(publicBlob).digest("base64").replace(/=+$/, "");
  return `SHA256:${digest}`;
}

function parseHostKeyMaterial(privateKeyOpenSsh: string): HostKeyMaterial {
  const parsed = ssh2.utils.parseKey(privateKeyOpenSsh);
  if (parsed instanceof Error) {
    throw new Error(`Invalid SSH host key: ${parsed.message}`);
  }
  const publicBlob = parsed.getPublicSSH();
  return {
    privateKeyOpenSsh,
    publicKeyOpenSsh: `${parsed.type} ${publicBlob.toString("base64")}`,
    fingerprint: fingerprintForPublicBlob(publicBlob),
  };
}

function writeHostKeyFile(privateKeyOpenSsh: string): void {
  ensureDataDirectories();
  const tmp = `${SSH_HOST_KEY_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, privateKeyOpenSsh, { mode: 0o600 });
  enforceFileMode600(tmp);
  fs.renameSync(tmp, SSH_HOST_KEY_FILE);
  enforceFileMode600(SSH_HOST_KEY_FILE);
}

export function ensureHostKey(): HostKeyMaterial {
  if (cachedHostKey && cachedHostKeyPath === SSH_HOST_KEY_FILE && fs.existsSync(SSH_HOST_KEY_FILE)) {
    return cachedHostKey;
  }

  ensureDataDirectories();
  if (fs.existsSync(SSH_HOST_KEY_FILE)) {
    enforceFileMode600(SSH_HOST_KEY_FILE);
    const existing = fs.readFileSync(SSH_HOST_KEY_FILE, "utf8");
    cachedHostKey = parseHostKeyMaterial(existing);
    cachedHostKeyPath = SSH_HOST_KEY_FILE;
    return cachedHostKey;
  }

  const generated = generateOpenSshEd25519PrivateKey("agent-hive");
  writeHostKeyFile(generated);
  cachedHostKey = parseHostKeyMaterial(generated);
  cachedHostKeyPath = SSH_HOST_KEY_FILE;
  return cachedHostKey;
}

export function setActiveHttpPort(port: number): void {
  if (Number.isInteger(port) && port > 0 && port <= 65535) {
    activeHttpPort = port;
  }
}

export function getActiveHttpPort(): number {
  return activeHttpPort;
}

export function getPublicSshSettings(): PublicSshSettings {
  const cfg = store.data.settings.ssh;
  let hostKeyFingerprint: string | null = null;
  let hostKeyPublic: string | null = null;
  try {
    const hostKey = ensureHostKey();
    hostKeyFingerprint = hostKey.fingerprint;
    hostKeyPublic = hostKey.publicKeyOpenSsh;
  } catch (error) {
    console.error("Unable to load SSH host key:", error);
  }

  return {
    enabled: cfg.enabled,
    listening: isListening,
    listenError,
    host: cfg.host,
    port: cfg.port,
    externalHost: cfg.externalHost,
    hostKeyFingerprint,
    hostKeyPublic,
    systemSshEnabled: cfg.systemSshEnabled,
    systemSshPort: cfg.systemSshPort,
    systemSshUser: cfg.systemSshUser,
    httpPort: activeHttpPort,
    authorizedKeys: [...cfg.authorizedKeys].sort((left, right) =>
      right.createdAt.localeCompare(left.createdAt),
    ),
  };
}

function normalizeIp(ip: string | undefined): string | null {
  if (!ip) return null;
  return ip.startsWith("::ffff:") ? ip.slice(7) : ip;
}

function validateAgentApiPath(rawPath: string): string | null {
  if (!rawPath || !rawPath.startsWith("/api/agent/")) return null;
  if (/[\x00-\x20\x7f\\]/.test(rawPath)) return null;

  let parsed: URL;
  try {
    parsed = new URL(rawPath, "http://127.0.0.1");
  } catch {
    return null;
  }

  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(parsed.pathname);
  } catch {
    return null;
  }

  if (
    !parsed.pathname.startsWith("/api/agent/") ||
    !decodedPath.startsWith("/api/agent/") ||
    decodedPath.includes("/../") ||
    decodedPath.endsWith("/..") ||
    decodedPath.includes("\\")
  ) {
    return null;
  }

  return `${parsed.pathname}${parsed.search}`;
}

function closeChannelCleanly(channel: ServerChannel, exitCode: number): void {
  const finalize = (): void => {
    try {
      channel.exit(exitCode);
      channel.end();
    } catch {
      try {
        channel.close();
      } catch {
        // Ignore already-closed channel errors.
      }
    }
  };

  try {
    if (channel.writableLength > 0 && !channel.destroyed) {
      channel.write(Buffer.alloc(0), () => finalize());
    } else {
      finalize();
    }
  } catch {
    finalize();
  }
}

function writeFramedJsonResponse(
  channel: ServerChannel,
  status: number,
  payload: Record<string, unknown>,
): void {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  const metaLine = `${JSON.stringify({
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "content-length": String(body.length),
    },
  })}\n`;
  try {
    channel.write(Buffer.from(metaLine, "utf8"));
    channel.write(body);
  } catch {
    // Ignore write failure on broken stream.
  }
  closeChannelCleanly(channel, 0);
}

function handleHiveApiChannel(
  channel: ServerChannel,
  clientIp: string | null,
  actorLabel: string,
): void {
  let headerParsed = false;
  const headerChunks: Buffer[] = [];
  let headerByteCount = 0;
  let stdinEnded = false;
  let finished = false;
  let upstreamReq: http.ClientRequest | null = null;

  const finishWithError = (status: number, message: string): void => {
    if (finished) return;
    finished = true;
    if (upstreamReq && !upstreamReq.destroyed) {
      upstreamReq.destroy();
    }
    writeFramedJsonResponse(channel, status, { error: message });
  };

  const launchUpstreamRequest = (lineBuffer: Buffer, initialBody: Buffer): void => {
    let rawLine = lineBuffer;
    if (rawLine.length > 0 && rawLine[rawLine.length - 1] === 0x0d) {
      rawLine = rawLine.subarray(0, rawLine.length - 1);
    }

    let requestMeta: { method?: unknown; path?: unknown; headers?: unknown };
    try {
      requestMeta = JSON.parse(rawLine.toString("utf8")) as {
        method?: unknown;
        path?: unknown;
        headers?: unknown;
      };
    } catch {
      finishWithError(400, "Invalid hive-api JSON request metadata line.");
      return;
    }

    const method =
      typeof requestMeta.method === "string" ? requestMeta.method.trim().toUpperCase() : "";
    if (!ALLOWED_HTTP_METHODS.has(method)) {
      finishWithError(400, `Unsupported HTTP method: ${method || "(empty)"}.`);
      return;
    }

    const rawPath = typeof requestMeta.path === "string" ? requestMeta.path.trim() : "";
    const safePath = validateAgentApiPath(rawPath);
    if (!safePath) {
      recordAuditEvent({
        action: "ssh.channel_rejected",
        actor: actorLabel,
        transport: "ssh",
        ip: clientIp,
        detail: `Blocked SSH hive-api request outside /api/agent/*: '${rawPath.slice(0, 120)}'.`,
      });
      finishWithError(403, "SSH transport is restricted to /api/agent/* endpoints.");
      return;
    }

    const forwardHeaders: Record<string, string> = {};
    if (requestMeta.headers && typeof requestMeta.headers === "object") {
      for (const [key, value] of Object.entries(requestMeta.headers as Record<string, unknown>)) {
        const lower = key.trim().toLowerCase();
        if (!lower || STRIPPED_REQUEST_HEADERS.has(lower)) continue;
        if (/[\r\n\0]/.test(lower)) continue;
        if (typeof value === "string" && !/[\r\n\0]/.test(value)) {
          forwardHeaders[lower] = value;
        } else if (typeof value === "number" && Number.isFinite(value)) {
          forwardHeaders[lower] = String(value);
        }
      }
    }

    forwardHeaders.host = `127.0.0.1:${activeHttpPort}`;
    forwardHeaders[INTERNAL_SSH_HEADER] = INTERNAL_SSH_SECRET;
    if (clientIp) {
      forwardHeaders["x-forwarded-for"] = clientIp;
    }

    upstreamReq = http.request(
      {
        host: "127.0.0.1",
        port: activeHttpPort,
        method,
        path: safePath,
        headers: forwardHeaders,
      },
      (upstreamRes) => {
        if (finished) {
          upstreamRes.resume();
          return;
        }

        const responseHeaders: Record<string, string> = {};
        for (const [headerName, headerVal] of Object.entries(upstreamRes.headers)) {
          if (headerVal === undefined) continue;
          const lower = headerName.toLowerCase();
          if (lower === "connection" || lower === "transfer-encoding" || lower === "keep-alive") {
            continue;
          }
          responseHeaders[lower] = Array.isArray(headerVal) ? headerVal.join(", ") : headerVal;
        }
        if (!responseHeaders["content-type"]) {
          responseHeaders["content-type"] = "application/octet-stream";
        }

        const responseMeta = `${JSON.stringify({
          status: upstreamRes.statusCode ?? 500,
          headers: responseHeaders,
        })}\n`;

        channel.write(Buffer.from(responseMeta, "utf8"));

        upstreamRes.on("data", (chunk: Buffer) => {
          if (finished) return;
          if (!channel.write(chunk)) {
            upstreamRes.pause();
          }
        });

        channel.on("drain", () => {
          upstreamRes.resume();
        });

        upstreamRes.on("end", () => {
          if (finished) return;
          finished = true;
          closeChannelCleanly(channel, 0);
        });

        upstreamRes.on("error", (error) => {
          if (finished) return;
          finished = true;
          console.error("hive-api upstream response error:", error.message);
          closeChannelCleanly(channel, 1);
        });
      },
    );

    upstreamReq.on("error", (error) => {
      finishWithError(502, `Local Agent Hive HTTP server unreachable: ${error.message}`);
    });

    upstreamReq.on("drain", () => {
      channel.resume();
    });

    const hasNoRequestBody = method === "GET" || method === "HEAD";
    if (!hasNoRequestBody && initialBody.length > 0) {
      if (!upstreamReq.write(initialBody)) {
        channel.pause();
      }
    }

    if (stdinEnded || hasNoRequestBody) {
      upstreamReq.end();
    }
  };

  channel.on("data", (chunk: Buffer) => {
    if (finished) return;

    if (headerParsed) {
      if (upstreamReq && !upstreamReq.writableEnded) {
        if (!upstreamReq.write(chunk)) {
          channel.pause();
        }
      }
      return;
    }

    const newlineIndex = chunk.indexOf(0x0a);
    if (newlineIndex === -1) {
      headerByteCount += chunk.length;
      if (headerByteCount > MAX_HIVE_API_HEADER_BYTES) {
        finishWithError(431, "hive-api request header line exceeds 64 KB limit.");
        return;
      }
      headerChunks.push(chunk);
      return;
    }

    const lineTail = chunk.subarray(0, newlineIndex);
    if (headerByteCount + lineTail.length > MAX_HIVE_API_HEADER_BYTES) {
      finishWithError(431, "hive-api request header line exceeds 64 KB limit.");
      return;
    }

    headerChunks.push(lineTail);
    const fullHeaderLine = Buffer.concat(headerChunks);
    headerChunks.length = 0;
    headerParsed = true;

    const remainingChunk = chunk.subarray(newlineIndex + 1);
    launchUpstreamRequest(fullHeaderLine, remainingChunk);
  });

  const handleStdinEnd = (): void => {
    if (stdinEnded || finished) return;
    stdinEnded = true;

    if (!headerParsed) {
      if (headerByteCount === 0) {
        finishWithError(400, "Empty hive-api request.");
        return;
      }
      const fullHeaderLine = Buffer.concat(headerChunks);
      headerChunks.length = 0;
      headerParsed = true;
      launchUpstreamRequest(fullHeaderLine, Buffer.alloc(0));
      return;
    }

    if (upstreamReq && !upstreamReq.writableEnded) {
      upstreamReq.end();
    }
  };

  channel.on("end", handleStdinEnd);
  channel.on("eof", handleStdinEnd);
  channel.on("close", () => {
    finished = true;
    if (upstreamReq && !upstreamReq.destroyed) {
      upstreamReq.destroy();
    }
  });
  channel.on("error", () => {
    finished = true;
    if (upstreamReq && !upstreamReq.destroyed) {
      upstreamReq.destroy();
    }
  });
}

function handleDirectTcpip(
  accept: () => ServerChannel,
  reject: () => void,
  info: TcpipRequestInfo,
  clientIp: string | null,
  actorLabel: string,
): void {
  const destHost = info.destIP.trim().toLowerCase();
  const isAllowedDestHost =
    destHost === "127.0.0.1" || destHost === "localhost" || destHost === "::1";
  const isAllowedDestPort = info.destPort === activeHttpPort;

  if (!isAllowedDestHost || !isAllowedDestPort) {
    recordAuditEvent({
      action: "ssh.channel_rejected",
      actor: actorLabel,
      transport: "ssh",
      ip: clientIp,
      detail: `Rejected SSH direct-tcpip tunnel to ${info.destIP}:${info.destPort} (only loopback:${activeHttpPort} permitted).`,
    });
    reject();
    return;
  }

  const upstream = net.createConnection({ host: "127.0.0.1", port: activeHttpPort });
  let acceptedChannel: ServerChannel | null = null;

  upstream.once("connect", () => {
    registerSshTunnelSocket(upstream, clientIp ?? "127.0.0.1");
    acceptedChannel = accept();
    acceptedChannel.pipe(upstream);
    upstream.pipe(acceptedChannel);

    acceptedChannel.on("error", () => upstream.destroy());
    acceptedChannel.on("close", () => upstream.destroy());
  });

  upstream.on("error", () => {
    if (!acceptedChannel) {
      try {
        reject();
      } catch {
        // Ignore reject failure if connection already closed.
      }
    } else {
      try {
        acceptedChannel.close();
      } catch {
        // Ignore close failure.
      }
    }
  });

  upstream.on("close", () => {
    if (acceptedChannel) {
      try {
        acceptedChannel.close();
      } catch {
        // Ignore close failure.
      }
    }
  });
}

function attachSessionHandlers(
  session: Session,
  clientIp: string | null,
  actorLabel: string,
): void {
  session.on("pty", (_accept, reject) => {
    recordAuditEvent({
      action: "ssh.channel_rejected",
      actor: actorLabel,
      transport: "ssh",
      ip: clientIp,
      detail: "Rejected SSH pseudo-terminal (pty) allocation request.",
    });
    reject();
  });

  session.on("shell", (accept) => {
    recordAuditEvent({
      action: "ssh.channel_rejected",
      actor: actorLabel,
      transport: "ssh",
      ip: clientIp,
      detail: "Rejected interactive SSH shell session.",
    });
    const channel = accept();
    channel.stderr.write(
      "Interactive shell access is disabled on Agent Hive SSH transport. Use 'hive-api'.\n",
    );
    closeChannelCleanly(channel, 1);
  });

  session.on("sftp", (_accept, reject) => {
    recordAuditEvent({
      action: "ssh.channel_rejected",
      actor: actorLabel,
      transport: "ssh",
      ip: clientIp,
      detail: "Rejected SFTP subsystem request.",
    });
    reject();
  });

  session.on("subsystem", (_accept, reject, info) => {
    recordAuditEvent({
      action: "ssh.channel_rejected",
      actor: actorLabel,
      transport: "ssh",
      ip: clientIp,
      detail: `Rejected SSH subsystem '${info.name}'.`,
    });
    reject();
  });

  session.on("exec", (accept, _reject, info) => {
    const command = info.command.trim();
    if (command !== "hive-api") {
      recordAuditEvent({
        action: "ssh.channel_rejected",
        actor: actorLabel,
        transport: "ssh",
        ip: clientIp,
        detail: `Rejected unsupported SSH exec command '${command.slice(0, 80)}'.`,
      });
      const channel = accept();
      channel.stderr.write(
        "Unsupported command. Agent Hive SSH transport only permits 'hive-api'.\n",
      );
      closeChannelCleanly(channel, 1);
      return;
    }

    const channel = accept();
    handleHiveApiChannel(channel, clientIp, actorLabel);
  });
}

function handleSshConnection(client: Connection, clientIp: string | null): void {
  activeConnections.add(client);
  let actorLabel = "ssh-client";

  client.on("close", () => {
    activeConnections.delete(client);
  });
  client.on("error", () => {
    activeConnections.delete(client);
  });

  client.on("authentication", (ctx) => {
    const username = ctx.username || "unknown";
    if (ctx.method === "none") {
      ctx.reject(["publickey"]);
      return;
    }

    if (ctx.method !== "publickey") {
      recordAuditEvent({
        action: "ssh.auth_failed",
        actor: username,
        transport: "ssh",
        ip: clientIp,
        detail: `Rejected unsupported SSH authentication method '${ctx.method}'.`,
      });
      ctx.reject(["publickey"]);
      return;
    }

    let matchedRecord: AuthorizedSshKeyRecord | null = null;
    let matchedKey: ParsedKey | null = null;

    for (const candidate of store.data.settings.ssh.authorizedKeys) {
      const parsed = ssh2.utils.parseKey(candidate.publicKey);
      if (parsed instanceof Error || parsed.isPrivateKey()) continue;
      const expectedBlob = parsed.getPublicSSH();
      if (
        expectedBlob.length === ctx.key.data.length &&
        crypto.timingSafeEqual(expectedBlob, ctx.key.data)
      ) {
        matchedRecord = candidate;
        matchedKey = parsed;
      }
    }

    if (!matchedRecord || !matchedKey) {
      const offeredFp = fingerprintForPublicBlob(ctx.key.data);
      recordAuditEvent({
        action: "ssh.auth_failed",
        actor: username,
        transport: "ssh",
        ip: clientIp,
        detail: `Rejected unauthorized SSH public key (${offeredFp}).`,
      });
      ctx.reject(["publickey"]);
      return;
    }

    if (!ctx.signature) {
      ctx.accept();
      return;
    }

    const signatureValid =
      Boolean(ctx.blob) &&
      matchedKey.verify(ctx.blob as Buffer, ctx.signature, ctx.hashAlgo) === true;

    if (!signatureValid) {
      recordAuditEvent({
        action: "ssh.auth_failed",
        actor: username,
        transport: "ssh",
        ip: clientIp,
        detail: `SSH signature verification failed for key '${matchedRecord.label}' (${matchedRecord.fingerprint}).`,
      });
      ctx.reject(["publickey"]);
      return;
    }

    matchedRecord.lastUsedAt = new Date().toISOString();
    store.save();
    actorLabel = `key:${matchedRecord.label}`;
    ctx.accept();
  });

  client.on("ready", () => {
    client.on("session", (accept) => {
      const session = accept();
      attachSessionHandlers(session, clientIp, actorLabel);
    });

    client.on("tcpip", (accept, reject, info) => {
      handleDirectTcpip(accept, reject, info, clientIp, actorLabel);
    });

    client.on("request", (_accept, reject) => {
      if (reject) reject();
    });
  });
}

async function stopSshServerInternal(): Promise<void> {
  const existing = sshServer;
  sshServer = null;
  isListening = false;
  boundHost = null;
  boundPort = null;

  for (const conn of activeConnections) {
    try {
      conn.end();
    } catch {
      // Ignore connection close errors.
    }
  }
  activeConnections.clear();

  if (!existing) return;
  await new Promise<void>((resolve) => {
    try {
      existing.close(() => resolve());
    } catch {
      resolve();
    }
  });
}

async function syncSshServerInternal(options: { forceRestart?: boolean } = {}): Promise<PublicSshSettings> {
  const cfg = store.data.settings.ssh;
  const hostKey = ensureHostKey();

  if (!cfg.enabled) {
    await stopSshServerInternal();
    listenError = null;
    return getPublicSshSettings();
  }

  if (
    sshServer &&
    isListening &&
    boundHost === cfg.host &&
    boundPort === cfg.port &&
    !options.forceRestart
  ) {
    return getPublicSshSettings();
  }

  await stopSshServerInternal();
  listenError = null;

  const serverInstance = new ssh2.Server(
    {
      hostKeys: [hostKey.privateKeyOpenSsh],
      ident: "SSH-2.0-AgentHive",
      keepaliveInterval: 20_000,
      keepaliveCountMax: 3,
    },
    (client, info) => {
      handleSshConnection(client, normalizeIp(info.ip));
    },
  );

  await new Promise<void>((resolve) => {
    const onStartupError = (error: Error): void => {
      serverInstance.removeListener("listening", onListening);
      isListening = false;
      listenError = error.message;
      sshServer = null;
      resolve();
    };

    const onListening = (): void => {
      serverInstance.removeListener("error", onStartupError);
      sshServer = serverInstance;
      isListening = true;
      listenError = null;
      const address = serverInstance.address();
      boundHost = cfg.host;
      boundPort = typeof address === "object" && address ? address.port : cfg.port;
      serverInstance.on("error", (runtimeError: Error) => {
        listenError = runtimeError.message;
        isListening = false;
      });
      resolve();
    };

    serverInstance.once("error", onStartupError);
    serverInstance.once("listening", onListening);
    try {
      serverInstance.listen(cfg.port, cfg.host);
    } catch (error) {
      serverInstance.removeListener("error", onStartupError);
      serverInstance.removeListener("listening", onListening);
      isListening = false;
      listenError = error instanceof Error ? error.message : String(error);
      sshServer = null;
      resolve();
    }
  });

  return getPublicSshSettings();
}

export function syncSshServer(options: { forceRestart?: boolean } = {}): Promise<PublicSshSettings> {
  syncQueue = syncQueue
    .catch(() => getPublicSshSettings())
    .then(() => syncSshServerInternal(options));
  return syncQueue;
}

export async function shutdownSshServer(): Promise<void> {
  await syncQueue.catch(() => undefined);
  await stopSshServerInternal();
}

export interface UpdateSshSettingsInput {
  enabled?: boolean;
  host?: string;
  port?: number;
  externalHost?: string | null;
  systemSshEnabled?: boolean;
  systemSshPort?: number;
  systemSshUser?: string | null;
}

function cleanHostOrUser(value: string | null | undefined, fieldLabel: string): string | null {
  if (value === undefined || value === null) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("-") || /\s/.test(trimmed) || /[\x00-\x1f\x7f]/.test(trimmed)) {
    badRequest(`Invalid ${fieldLabel}.`);
  }
  return trimmed;
}

export async function updateSshSettings(input: UpdateSshSettingsInput): Promise<PublicSshSettings> {
  const current: SshSettings = store.data.settings.ssh;

  let nextHost = current.host;
  if (input.host !== undefined) {
    const cleaned = cleanHostOrUser(input.host, "SSH bind host");
    if (!cleaned) badRequest("SSH bind host cannot be empty.");
    nextHost = cleaned;
  }

  const nextExternalHost =
    input.externalHost !== undefined
      ? cleanHostOrUser(input.externalHost, "external SSH host")
      : current.externalHost;

  const nextSystemUser =
    input.systemSshUser !== undefined
      ? cleanHostOrUser(input.systemSshUser, "system SSH user")
      : current.systemSshUser;

  store.data.settings.ssh = {
    ...current,
    enabled: input.enabled ?? current.enabled,
    host: nextHost,
    port: input.port ?? current.port,
    externalHost: nextExternalHost,
    systemSshEnabled: input.systemSshEnabled ?? current.systemSshEnabled,
    systemSshPort: input.systemSshPort ?? current.systemSshPort,
    systemSshUser: nextSystemUser,
  };
  store.save();

  return syncSshServer();
}

export function addAuthorizedSshKey(input: {
  label?: string;
  publicKey: string;
}): { key: AuthorizedSshKeyRecord; ssh: PublicSshSettings } {
  const trimmedKey = input.publicKey.trim();
  if (!trimmedKey) {
    badRequest("SSH public key is required.");
  }
  if (/[\r\n\0]/.test(trimmedKey)) {
    badRequest("SSH public key must be a single-line OpenSSH public key.");
  }

  const parsed = ssh2.utils.parseKey(trimmedKey);
  if (parsed instanceof Error) {
    badRequest(`Invalid OpenSSH public key: ${parsed.message}`);
  }
  if (parsed.isPrivateKey()) {
    badRequest("Refusing to store a private key. Paste an OpenSSH public key (.pub).");
  }

  const publicBlob = parsed.getPublicSSH();
  const fingerprint = fingerprintForPublicBlob(publicBlob);

  const duplicate = store.data.settings.ssh.authorizedKeys.some(
    (existing) => existing.fingerprint === fingerprint,
  );
  if (duplicate) {
    conflict("This SSH public key is already authorized.");
  }

  const comment = parsed.comment?.trim() ?? "";
  const label = (input.label?.trim() || comment).slice(0, 120);
  if (!label) {
    badRequest("A label is required for the SSH public key.");
  }

  const canonicalPublicKey = comment
    ? `${parsed.type} ${publicBlob.toString("base64")} ${comment}`
    : `${parsed.type} ${publicBlob.toString("base64")}`;

  const key: AuthorizedSshKeyRecord = {
    id: newId(),
    label,
    publicKey: canonicalPublicKey,
    fingerprint,
    createdAt: new Date().toISOString(),
    lastUsedAt: null,
  };

  store.data.settings.ssh.authorizedKeys.push(key);
  store.save();

  return { key, ssh: getPublicSshSettings() };
}

export function removeAuthorizedSshKey(keyId: string): {
  removed: AuthorizedSshKeyRecord;
  ssh: PublicSshSettings;
} {
  const existing = store.data.settings.ssh.authorizedKeys.find((item) => item.id === keyId);
  if (!existing) {
    notFound("Authorized SSH key not found.");
  }

  store.data.settings.ssh.authorizedKeys = store.data.settings.ssh.authorizedKeys.filter(
    (item) => item.id !== keyId,
  );
  store.save();

  return { removed: existing, ssh: getPublicSshSettings() };
}

export async function rotateSshHostKey(): Promise<PublicSshSettings> {
  const generated = generateOpenSshEd25519PrivateKey("agent-hive");
  writeHostKeyFile(generated);
  cachedHostKey = parseHostKeyMaterial(generated);
  cachedHostKeyPath = SSH_HOST_KEY_FILE;

  if (store.data.settings.ssh.enabled) {
    return syncSshServer({ forceRestart: true });
  }
  return getPublicSshSettings();
}
