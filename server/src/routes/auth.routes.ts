import { Router } from "express";
import { z } from "zod";
import { HttpError } from "../lib/http.js";
import { requireBrowserAuth } from "../middleware/auth.js";
import {
  checkLoginRateLimit,
  loginFailureLimiter,
  rateLimitKey,
} from "../middleware/rateLimit.js";
import { recordRequestAudit } from "../services/audit.service.js";
import {
  clearedSessionCookie,
  ensureAccessToken,
  rotateAccessToken,
  sessionCookie,
  tokenFromRequest,
  verifyAccessToken,
} from "../services/auth.service.js";

export const authRouter = Router();

const loginSchema = z.object({
  accessToken: z.string().min(1, "Access token is required."),
});

authRouter.post("/login", checkLoginRateLimit, (request, response) => {
  ensureAccessToken();
  const parsed = loginSchema.safeParse(request.body);
  if (!parsed.success) {
    loginFailureLimiter.record(rateLimitKey(request));
    recordRequestAudit(request, {
      action: "auth.login_failed",
      actor: "anonymous",
      detail: "Browser login rejected: missing access token.",
    });
    throw new HttpError(400, parsed.error.issues[0]?.message ?? "Access token is required.");
  }

  if (!verifyAccessToken(parsed.data.accessToken)) {
    loginFailureLimiter.record(rateLimitKey(request));
    recordRequestAudit(request, {
      action: "auth.login_failed",
      actor: "anonymous",
      detail: "Browser login rejected: invalid access token.",
    });
    throw new HttpError(401, "Invalid access token.");
  }

  response.setHeader("Set-Cookie", sessionCookie(parsed.data.accessToken, request.secure));
  recordRequestAudit(request, {
    action: "auth.login",
    actor: "admin",
    detail: "Browser session authenticated.",
  });
  response.json({ authenticated: true });
});

authRouter.get("/status", (request, response) => {
  const authenticated = verifyAccessToken(tokenFromRequest(request.headers));
  response.json({ authenticated });
});

authRouter.post("/logout", (request, response) => {
  const wasAuthenticated = verifyAccessToken(tokenFromRequest(request.headers));
  response.setHeader("Set-Cookie", clearedSessionCookie());
  if (wasAuthenticated) {
    recordRequestAudit(request, {
      action: "auth.logout",
      actor: "admin",
      detail: "Browser session signed out.",
    });
  }
  response.json({ authenticated: false });
});

authRouter.post("/rotate-token", requireBrowserAuth, (request, response) => {
  const token = rotateAccessToken();
  response.setHeader("Set-Cookie", sessionCookie(token, request.secure));
  recordRequestAudit(request, {
    action: "auth.token_rotated",
    actor: "admin",
    detail: "Rotated browser access token and refreshed active session cookie.",
  });
  response.json({ token });
});
