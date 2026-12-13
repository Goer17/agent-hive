import type { NextFunction, Request, Response } from "express";
import { clientIpFromRequest } from "../lib/transport.js";
import { recordRequestAudit } from "../services/audit.service.js";

export interface RateLimitResult {
  allowed: boolean;
  retryAfterSeconds: number;
  remaining: number;
}

export class SlidingWindowRateLimiter {
  readonly windowMs: number;
  readonly max: number;
  private readonly buckets = new Map<string, number[]>();

  constructor(options: { windowMs: number; max: number }) {
    this.windowMs = options.windowMs;
    this.max = options.max;
  }

  private prune(key: string, now: number): number[] {
    const existing = this.buckets.get(key);
    if (!existing || existing.length === 0) return [];
    const cutoff = now - this.windowMs;
    let firstValid = 0;
    while (firstValid < existing.length && (existing[firstValid] ?? 0) <= cutoff) {
      firstValid += 1;
    }
    if (firstValid === existing.length) {
      this.buckets.delete(key);
      return [];
    }
    if (firstValid > 0) {
      const pruned = existing.slice(firstValid);
      this.buckets.set(key, pruned);
      return pruned;
    }
    return existing;
  }

  check(key: string, now: number = Date.now()): RateLimitResult {
    const timestamps = this.prune(key, now);
    if (timestamps.length >= this.max) {
      const oldest = timestamps[0] ?? now;
      const retryAfterSeconds = Math.max(1, Math.ceil((oldest + this.windowMs - now) / 1000));
      return { allowed: false, retryAfterSeconds, remaining: 0 };
    }
    return {
      allowed: true,
      retryAfterSeconds: 0,
      remaining: Math.max(0, this.max - timestamps.length),
    };
  }

  record(key: string, now: number = Date.now()): void {
    const timestamps = this.prune(key, now);
    timestamps.push(now);
    this.buckets.set(key, timestamps);
    if (this.buckets.size > 10_000) {
      this.sweep(now);
    }
  }

  consume(key: string, now: number = Date.now()): RateLimitResult {
    const status = this.check(key, now);
    if (!status.allowed) return status;
    this.record(key, now);
    return {
      allowed: true,
      retryAfterSeconds: 0,
      remaining: Math.max(0, status.remaining - 1),
    };
  }

  sweep(now: number = Date.now()): void {
    for (const key of this.buckets.keys()) {
      this.prune(key, now);
    }
  }

  reset(): void {
    this.buckets.clear();
  }
}

const FIFTEEN_MINUTES_MS = 15 * 60 * 1000;

export const loginFailureLimiter = new SlidingWindowRateLimiter({
  windowMs: FIFTEEN_MINUTES_MS,
  max: 10,
});

export const agentRegisterLimiter = new SlidingWindowRateLimiter({
  windowMs: FIFTEEN_MINUTES_MS,
  max: 20,
});

export const agentAuthFailureLimiter = new SlidingWindowRateLimiter({
  windowMs: FIFTEEN_MINUTES_MS,
  max: 30,
});

export function rateLimitKey(request: Request): string {
  return clientIpFromRequest(request) ?? "unknown";
}

export function checkLoginRateLimit(
  request: Request,
  response: Response,
  next: NextFunction,
): void {
  const key = rateLimitKey(request);
  const result = loginFailureLimiter.check(key);
  if (!result.allowed) {
    response.setHeader("Retry-After", String(result.retryAfterSeconds));
    recordRequestAudit(request, {
      action: "auth.rate_limited",
      actor: "anonymous",
      detail: `Login rate limit exceeded (${result.retryAfterSeconds}s retry-after).`,
    });
    response.status(429).json({
      error: `Too many failed login attempts. Try again in ${result.retryAfterSeconds} seconds.`,
    });
    return;
  }
  next();
}

export function rateLimitAgentRegister(
  request: Request,
  response: Response,
  next: NextFunction,
): void {
  const key = rateLimitKey(request);
  const result = agentRegisterLimiter.consume(key);
  if (!result.allowed) {
    response.setHeader("Retry-After", String(result.retryAfterSeconds));
    recordRequestAudit(request, {
      action: "auth.rate_limited",
      actor: "anonymous",
      detail: `Agent registration rate limit exceeded (${result.retryAfterSeconds}s retry-after).`,
    });
    response.status(429).json({
      error: `Too many registration attempts. Try again in ${result.retryAfterSeconds} seconds.`,
    });
    return;
  }
  next();
}

export function resetAllRateLimiters(): void {
  loginFailureLimiter.reset();
  agentRegisterLimiter.reset();
  agentAuthFailureLimiter.reset();
}
