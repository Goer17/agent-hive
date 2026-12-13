import type { NextFunction, Request, Response } from "express";
import { verifySessionPassword } from "../lib/crypto.js";
import { events } from "../lib/events.js";
import { HttpError, unauthorized } from "../lib/http.js";
import { requestTransport } from "../lib/transport.js";
import { recordRequestAudit } from "../services/audit.service.js";
import { tokenFromRequest, verifyAccessToken } from "../services/auth.service.js";
import { store } from "../store/store.js";
import type { AgentRecord } from "../types.js";
import { agentAuthFailureLimiter, rateLimitKey } from "./rateLimit.js";

export type AgentRequest = Request & { agent: AgentRecord };

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const lastPersistedPresence = new Map<string, number>();

export function csrfOriginCheck(
  request: Request,
  response: Response,
  next: NextFunction,
): void {
  if (SAFE_METHODS.has(request.method.toUpperCase())) {
    next();
    return;
  }

  if (!request.path.startsWith("/api")) {
    next();
    return;
  }

  if (request.path === "/api/agent" || request.path.startsWith("/api/agent/")) {
    next();
    return;
  }

  const origin = request.get("origin");
  if (!origin) {
    next();
    return;
  }

  let originHost: string;
  try {
    originHost = new URL(origin).host.toLowerCase();
  } catch {
    recordRequestAudit(request, {
      action: "auth.csrf_blocked",
      actor: "browser",
      detail: `Blocked ${request.method} ${request.path} with malformed Origin header.`,
    });
    response.status(403).json({ error: "Cross-origin request blocked." });
    return;
  }

  const rawHost = (request.get("host") ?? "").split(",")[0]?.trim().toLowerCase() ?? "";
  const forwardedHost =
    (request.get("x-forwarded-host") ?? "").split(",")[0]?.trim().toLowerCase() ?? "";
  const matches =
    (Boolean(rawHost) && originHost === rawHost) ||
    (Boolean(forwardedHost) && originHost === forwardedHost);

  if (!matches) {
    recordRequestAudit(request, {
      action: "auth.csrf_blocked",
      actor: "browser",
      detail: `Blocked cross-origin ${request.method} ${request.path} from Origin ${originHost}.`,
    });
    response.status(403).json({ error: "Cross-origin request blocked." });
    return;
  }

  next();
}

export function requireBrowserAuth(
  request: Request,
  _response: Response,
  next: NextFunction,
): void {
  const token = tokenFromRequest(request.headers);
  if (!verifyAccessToken(token)) {
    next(new HttpError(401, "Authentication required."));
    return;
  }
  next();
}

export function requireAgentAuth(
  request: Request,
  response: Response,
  next: NextFunction,
): void {
  const ipKey = rateLimitKey(request);
  const limitStatus = agentAuthFailureLimiter.check(ipKey);
  if (!limitStatus.allowed) {
    response.setHeader("Retry-After", String(limitStatus.retryAfterSeconds));
    recordRequestAudit(request, {
      action: "auth.rate_limited",
      actor: "agent",
      detail: `Agent session auth rate limit exceeded (${limitStatus.retryAfterSeconds}s retry-after).`,
    });
    response.status(429).json({
      error: `Too many failed authentication attempts. Try again in ${limitStatus.retryAfterSeconds} seconds.`,
    });
    return;
  }

  const sessionId = request.header("x-hive-session-id");
  const sessionPassword = request.header("x-hive-session-pwd");

  if (!sessionId || !sessionPassword) {
    agentAuthFailureLimiter.record(ipKey);
    recordRequestAudit(request, {
      action: "agent.auth_failed",
      actor: sessionId ?? "anonymous",
      detail: "Missing agent session credentials.",
    });
    next(unauthorized("Missing agent credentials."));
    return;
  }

  const agent = store.data.agents.find((candidate) => candidate.sessionId === sessionId);
  if (!agent || !verifySessionPassword(sessionPassword, agent.sessionPwdSalt, agent.sessionPwdHash)) {
    agentAuthFailureLimiter.record(ipKey);
    recordRequestAudit(request, {
      action: "agent.auth_failed",
      actor: agent?.name ?? sessionId,
      detail: "Invalid agent session credentials.",
    });
    next(unauthorized("Invalid agent credentials."));
    return;
  }

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const transport = requestTransport(request);
  const transportChanged = agent.lastTransport !== transport;

  agent.lastSeenAt = nowIso;
  agent.lastTransport = transport;

  const lastPersisted = lastPersistedPresence.get(agent.sessionId) ?? 0;
  if (transportChanged || nowMs - lastPersisted >= 2_000) {
    lastPersistedPresence.set(agent.sessionId, nowMs);
    store.save();
    events.emit({ type: "agents", data: {} });
    if (transportChanged) {
      events.emit({ type: "topology", data: {} });
    }
  }

  (request as AgentRequest).agent = agent;
  next();
}
