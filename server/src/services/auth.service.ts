import fs from "node:fs";
import { ACCESS_TOKEN_ENV, ACCESS_TOKEN_FILE, SESSION_COOKIE } from "../config.js";
import { hashMatches, randomToken, sha256 } from "../lib/crypto.js";
import { ensureDataDirectories, store } from "../store/store.js";

let cachedToken: string | null = null;

function enforceFileMode600(filePath: string): void {
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // Ignore chmod failures on filesystems that do not support POSIX modes.
  }
}

function writeAccessTokenFile(token: string): void {
  ensureDataDirectories();
  const tmp = `${ACCESS_TOKEN_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${token}\n`, { mode: 0o600 });
  enforceFileMode600(tmp);
  fs.renameSync(tmp, ACCESS_TOKEN_FILE);
  enforceFileMode600(ACCESS_TOKEN_FILE);
}

export function ensureAccessToken(): string {
  if (cachedToken) return cachedToken;

  ensureDataDirectories();

  if (ACCESS_TOKEN_ENV) {
    cachedToken = ACCESS_TOKEN_ENV;
  } else if (fs.existsSync(ACCESS_TOKEN_FILE)) {
    enforceFileMode600(ACCESS_TOKEN_FILE);
    cachedToken = fs.readFileSync(ACCESS_TOKEN_FILE, "utf8").trim();
  }

  if (!cachedToken) {
    cachedToken = randomToken(32);
    writeAccessTokenFile(cachedToken);
  }

  const tokenHash = sha256(cachedToken);
  if (store.data.accessTokenHash !== tokenHash) {
    store.data.accessTokenHash = tokenHash;
    store.save();
  }

  return cachedToken;
}

export function rotateAccessToken(): string {
  const nextToken = randomToken(32);
  writeAccessTokenFile(nextToken);
  cachedToken = nextToken;
  store.data.accessTokenHash = sha256(nextToken);
  store.save();
  return nextToken;
}

export function verifyAccessToken(token: string | null | undefined): boolean {
  if (!token || !store.data.accessTokenHash) return false;
  return hashMatches(token, store.data.accessTokenHash);
}

export function tokenFromRequest(headers: {
  authorization?: string | undefined;
  cookie?: string | undefined;
}): string | null {
  const authorization = headers.authorization;
  if (authorization?.startsWith("Bearer ")) {
    return authorization.slice("Bearer ".length).trim();
  }

  const cookie = parseCookies(headers.cookie ?? "");
  return cookie[SESSION_COOKIE] ?? null;
}

export function parseCookies(header: string): Record<string, string> {
  const cookies: Record<string, string> = {};
  for (const part of header.split(";")) {
    const separator = part.indexOf("=");
    if (separator === -1) continue;
    const name = part.slice(0, separator).trim();
    const value = part.slice(separator + 1).trim();
    if (!name) continue;
    try {
      cookies[name] = decodeURIComponent(value);
    } catch {
      cookies[name] = value;
    }
  }
  return cookies;
}

export function sessionCookie(token: string, secure = false): string {
  const maxAge = 365 * 24 * 60 * 60;
  const attributes = [
    `${SESSION_COOKIE}=${encodeURIComponent(token)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${maxAge}`,
  ];
  if (secure) attributes.push("Secure");
  return attributes.join("; ");
}

export function clearedSessionCookie(): string {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;
}
