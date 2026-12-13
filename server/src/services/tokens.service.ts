import { hashMatches, newId, randomToken, sha256 } from "../lib/crypto.js";
import { notFound } from "../lib/http.js";
import { store } from "../store/store.js";
import type { TokenRecord } from "../types.js";

export interface PublicToken {
  id: string;
  prefix: string;
  note: string;
  createdAt: string;
  maxUses: number | null;
  usedCount: number;
  expiresAt: string | null;
}

export interface CreateTokenOptions {
  note?: string;
  maxUses?: number | null;
  expiresInHours?: number | null;
}

export function publicToken(token: TokenRecord): PublicToken {
  return {
    id: token.id,
    prefix: token.prefix,
    note: token.note,
    createdAt: token.createdAt,
    maxUses: token.maxUses ?? null,
    usedCount: token.usedCount ?? 0,
    expiresAt: token.expiresAt ?? null,
  };
}

export function listTokens(): PublicToken[] {
  return [...store.data.tokens]
    .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
    .map(publicToken);
}

export function createToken(
  input: string | CreateTokenOptions = {},
): { record: TokenRecord; token: string } {
  const options: CreateTokenOptions = typeof input === "string" ? { note: input } : input;
  const token = randomToken(32);
  const nowMs = Date.now();
  const maxUses =
    typeof options.maxUses === "number" && Number.isInteger(options.maxUses) && options.maxUses > 0
      ? options.maxUses
      : null;
  const expiresAt =
    typeof options.expiresInHours === "number" &&
    Number.isFinite(options.expiresInHours) &&
    options.expiresInHours > 0
      ? new Date(nowMs + options.expiresInHours * 3_600_000).toISOString()
      : null;

  const record: TokenRecord = {
    id: newId(),
    tokenHash: sha256(token),
    prefix: token.slice(0, 8),
    note: (options.note ?? "").trim().slice(0, 200),
    createdAt: new Date(nowMs).toISOString(),
    maxUses,
    usedCount: 0,
    expiresAt,
  };
  store.data.tokens.push(record);
  store.save();
  return { record, token };
}

export function updateTokenNote(tokenId: string, note: string): TokenRecord {
  const token = store.data.tokens.find((item) => item.id === tokenId);
  if (!token) notFound("Token not found.");
  token.note = note.trim().slice(0, 200);
  store.save();
  return token;
}

export function deleteToken(tokenId: string): TokenRecord {
  const token = store.data.tokens.find((item) => item.id === tokenId);
  if (!token) notFound("Token not found.");
  store.data.tokens = store.data.tokens.filter((item) => item.id !== tokenId);
  store.save();
  return token;
}

export function verifyAgentToken(token: string): TokenRecord | null {
  const nowMs = Date.now();
  for (const record of store.data.tokens) {
    if (!hashMatches(token, record.tokenHash)) continue;
    if (record.expiresAt && Date.parse(record.expiresAt) <= nowMs) return null;
    if (record.maxUses !== null && record.usedCount >= record.maxUses) return null;
    return record;
  }
  return null;
}

export type ConsumeTokenResult =
  | { ok: true; record: TokenRecord }
  | { ok: false; error: string };

export function consumeAgentToken(token: string): ConsumeTokenResult {
  let matched: TokenRecord | null = null;
  for (const record of store.data.tokens) {
    if (hashMatches(token, record.tokenHash)) {
      matched = record;
    }
  }

  if (!matched) {
    return { ok: false, error: "Invalid registration token." };
  }

  if (matched.expiresAt && Date.parse(matched.expiresAt) <= Date.now()) {
    return { ok: false, error: "Registration token has expired." };
  }

  if (matched.maxUses !== null && matched.usedCount >= matched.maxUses) {
    return { ok: false, error: "Registration token has reached its maximum usage limit." };
  }

  matched.usedCount += 1;
  store.save();
  return { ok: true, record: matched };
}
