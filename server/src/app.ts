import crypto from "node:crypto";
import express from "express";
import fs from "node:fs";
import path from "node:path";
import multer from "multer";
import { ZodError } from "zod";
import { REPO_ROOT, WEB_DIST_DIR } from "./config.js";
import { maxFileSizeMb } from "./store/store.js";
import { HttpError } from "./lib/http.js";
import { csrfOriginCheck } from "./middleware/auth.js";
import { authRouter } from "./routes/auth.routes.js";
import { agentsRouter } from "./routes/agents.routes.js";
import { agentApiRouter } from "./routes/agentApi.routes.js";
import { topologyRouter } from "./routes/topology.routes.js";
import { categoriesRouter } from "./routes/categories.routes.js";
import { tokensRouter } from "./routes/tokens.routes.js";
import { settingsRouter } from "./routes/settings.routes.js";
import { filesRouter } from "./routes/files.routes.js";
import { eventsRouter } from "./routes/events.routes.js";

const DEFAULT_THEME_SCRIPT_HASH = "'sha256-CK4JE292SkuzIb1+hrZwVbi+l/3kgZ77JA9gapBrusI='";

function inlineScriptHashes(): string[] {
  const hashes = new Set<string>([DEFAULT_THEME_SCRIPT_HASH]);
  for (const htmlPath of [
    path.join(WEB_DIST_DIR, "index.html"),
    path.join(REPO_ROOT, "web", "index.html"),
  ]) {
    if (!fs.existsSync(htmlPath)) continue;
    try {
      const html = fs.readFileSync(htmlPath, "utf8");
      for (const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
        const attrs = match[1] ?? "";
        const scriptBody = match[2] ?? "";
        if (/\bsrc\s*=/i.test(attrs) || !scriptBody.trim()) continue;
        const digest = crypto.createHash("sha256").update(scriptBody, "utf8").digest("base64");
        hashes.add(`'sha256-${digest}'`);
      }
    } catch {
      // Keep the pinned theme bootstrap hash if index.html is unreadable.
    }
  }
  return [...hashes];
}

function buildAppCsp(): string {
  return [
    "default-src 'self'",
    `script-src 'self' ${inlineScriptHashes().join(" ")}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https: http:",
    "media-src 'self' data: blob:",
    "font-src 'self' data:",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "frame-ancestors 'none'",
    "form-action 'self'",
  ].join("; ");
}

const PERMISSIONS_POLICY =
  "camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()";

export function createApp(): express.Express {
  const app = express();
  const appCsp = buildAppCsp();
  app.disable("x-powered-by");
  app.set("trust proxy", true);

  app.use((request, response, next) => {
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("X-Frame-Options", "DENY");
    response.setHeader("Referrer-Policy", "no-referrer");
    response.setHeader("Cross-Origin-Opener-Policy", "same-origin");
    response.setHeader("Permissions-Policy", PERMISSIONS_POLICY);
    response.setHeader("Content-Security-Policy", appCsp);
    if (request.secure) {
      response.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
    }
    if (request.path.startsWith("/api")) {
      response.setHeader("Cache-Control", "no-store");
    }
    next();
  });

  app.use(csrfOriginCheck);
  app.use(express.json({ limit: "1mb" }));

  app.use((request, response, next) => {
    const startedAt = Date.now();
    response.on("finish", () => {
      if (request.path.startsWith("/api")) {
        console.log(
          `${request.method} ${request.path} ${response.statusCode} ${Date.now() - startedAt}ms`,
        );
      }
    });
    next();
  });

  app.use("/api/auth", authRouter);
  app.use("/api/agents", agentsRouter);
  app.use("/api/topology", topologyRouter);
  app.use("/api/categories", categoriesRouter);
  app.use("/api/tokens", tokensRouter);
  app.use("/api/settings", settingsRouter);
  app.use("/api/files", filesRouter);
  app.use("/api/events", eventsRouter);
  app.use("/api/agent", agentApiRouter);

  app.use("/api", (_request, response) => {
    response.status(404).json({ error: "Not found." });
  });

  if (fs.existsSync(WEB_DIST_DIR)) {
    app.use(express.static(WEB_DIST_DIR, { index: false, maxAge: "1h" }));
    app.use((request, response, next) => {
      if (request.method !== "GET" || request.path.startsWith("/api")) {
        next();
        return;
      }
      response.sendFile(path.join(WEB_DIST_DIR, "index.html"));
    });
  }

  app.use(
    (
      error: unknown,
      _request: express.Request,
      response: express.Response,
      _next: express.NextFunction,
    ) => {
      if (error instanceof ZodError) {
        const first = error.issues[0];
        response.status(400).json({ error: first?.message ?? "Invalid request." });
        return;
      }

      if (error instanceof multer.MulterError) {
        if (error.code === "LIMIT_FILE_SIZE") {
          response.status(413).json({ error: `File exceeds the ${maxFileSizeMb()} MB limit.` });
          return;
        }
        response.status(400).json({ error: error.message });
        return;
      }

      if (error instanceof HttpError) {
        response.status(error.status).json({ error: error.message });
        return;
      }

      console.error(error);
      response.status(500).json({ error: "Internal server error." });
    },
  );

  return app;
}
