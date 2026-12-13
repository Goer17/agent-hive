import crypto from "node:crypto";
import fs from "node:fs";
import { DATA_DIR, MASTER_KEY_FILE } from "../config.js";

export const ENCRYPTED_SECRET_PREFIX = "enc:v1:";

let cachedMasterKey: Buffer | null = null;
let cachedMasterKeyPath: string | null = null;

export function newId(): string {
  return crypto.randomUUID();
}

export function randomToken(bytes = 32): string {
  return crypto.randomBytes(bytes).toString("hex");
}

export function randomSessionPassword(): string {
  return crypto.randomBytes(32).toString("base64url");
}

export function sha256(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

export function hashMatches(value: string, expectedHash: string): boolean {
  const actual = Buffer.from(sha256(value), "hex");
  const expected = Buffer.from(expectedHash, "hex");
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(actual, expected);
}

export function timingSafeStringEqual(left: string, right: string): boolean {
  const leftBuf = Buffer.from(left, "utf8");
  const rightBuf = Buffer.from(right, "utf8");
  if (leftBuf.length !== rightBuf.length) return false;
  return crypto.timingSafeEqual(leftBuf, rightBuf);
}

export function hashSessionPassword(password: string, salt: string): string {
  return crypto.scryptSync(password, salt, 32).toString("hex");
}

export function verifySessionPassword(
  password: string,
  salt: string,
  expectedHash: string,
): boolean {
  const actual = Buffer.from(hashSessionPassword(password, salt), "hex");
  const expected = Buffer.from(expectedHash, "hex");
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(actual, expected);
}

export function randomInt(maxExclusive: number): number {
  return crypto.randomInt(maxExclusive);
}

function enforceMode(targetPath: string, mode: number): void {
  try {
    fs.chmodSync(targetPath, mode);
  } catch {
    // Ignore chmod failures on filesystems that do not support POSIX modes.
  }
}

export function ensureMasterKey(): Buffer {
  if (cachedMasterKey && cachedMasterKeyPath === MASTER_KEY_FILE && fs.existsSync(MASTER_KEY_FILE)) {
    return cachedMasterKey;
  }

  fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
  enforceMode(DATA_DIR, 0o700);

  if (fs.existsSync(MASTER_KEY_FILE)) {
    enforceMode(MASTER_KEY_FILE, 0o600);
    const raw = fs.readFileSync(MASTER_KEY_FILE, "utf8").trim();
    let decoded: Buffer | null = null;
    if (/^[0-9a-fA-F]{64}$/.test(raw)) {
      decoded = Buffer.from(raw, "hex");
    } else if (raw.length > 0) {
      const candidate = Buffer.from(raw, "base64");
      if (candidate.length === 32) decoded = candidate;
    }
    if (!decoded || decoded.length !== 32) {
      throw new Error(`Invalid master key at ${MASTER_KEY_FILE}: expected 32-byte key.`);
    }
    cachedMasterKey = decoded;
    cachedMasterKeyPath = MASTER_KEY_FILE;
    return decoded;
  }

  const generated = crypto.randomBytes(32);
  const tmp = `${MASTER_KEY_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${generated.toString("hex")}\n`, { mode: 0o600 });
  enforceMode(tmp, 0o600);
  fs.renameSync(tmp, MASTER_KEY_FILE);
  enforceMode(MASTER_KEY_FILE, 0o600);

  cachedMasterKey = generated;
  cachedMasterKeyPath = MASTER_KEY_FILE;
  return generated;
}

export function isEncryptedSecret(value: string | null | undefined): boolean {
  return typeof value === "string" && value.startsWith(ENCRYPTED_SECRET_PREFIX);
}

export function encryptSecret(plaintext: string): string {
  if (isEncryptedSecret(plaintext)) return plaintext;
  const key = ensureMasterKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${ENCRYPTED_SECRET_PREFIX}${iv.toString("base64url")}:${tag.toString("base64url")}:${ciphertext.toString("base64url")}`;
}

export function decryptSecret(storedValue: string): string {
  if (!isEncryptedSecret(storedValue)) return storedValue;
  const parts = storedValue.split(":");
  if (parts.length !== 5 || parts[0] !== "enc" || parts[1] !== "v1") {
    throw new Error("Invalid encrypted secret format.");
  }
  const iv = Buffer.from(parts[2] ?? "", "base64url");
  const tag = Buffer.from(parts[3] ?? "", "base64url");
  const ciphertext = Buffer.from(parts[4] ?? "", "base64url");
  if (iv.length !== 12 || tag.length !== 16) {
    throw new Error("Invalid encrypted secret parameters.");
  }
  const decipher = crypto.createDecipheriv("aes-256-gcm", ensureMasterKey(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
}
