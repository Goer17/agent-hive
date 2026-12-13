import { Router } from "express";
import { z } from "zod";
import { events } from "../lib/events.js";
import { serverOrigin } from "../lib/http.js";
import { requireBrowserAuth } from "../middleware/auth.js";
import { listAuditEvents, recordRequestAudit } from "../services/audit.service.js";
import {
  sendTestEmail,
  toPublicNotificationSettings,
  updateEmailSettings,
} from "../services/email.service.js";
import {
  addAuthorizedSshKey,
  getPublicSshSettings,
  removeAuthorizedSshKey,
  rotateSshHostKey,
  updateSshSettings,
} from "../services/ssh.service.js";
import { store } from "../store/store.js";

export const settingsRouter = Router();
settingsRouter.use(requireBrowserAuth);

const uploadSettingsSchema = z.object({
  maxFileSizeMb: z.number().int().min(1).max(1024),
});

settingsRouter.get("/uploads", (_request, response) => {
  response.json({ settings: store.data.settings.uploads });
});

settingsRouter.put("/uploads", (request, response) => {
  const body = uploadSettingsSchema.parse(request.body);
  store.data.settings.uploads = body;
  store.save();
  events.emit({ type: "settings", data: {} });
  recordRequestAudit(request, {
    action: "settings.uploads_updated",
    actor: "admin",
    detail: `Updated max upload file size to ${body.maxFileSizeMb} MB.`,
  });
  response.json({ settings: store.data.settings.uploads });
});

const emailSettingsSchema = z.object({
  enabled: z.boolean(),
  email: z.string().trim().max(320).default(""),
  smtpHost: z.string().trim().max(255).default(""),
  smtpPort: z.number().int().min(1).max(65_535).default(587),
  smtpSecure: z.boolean().default(false),
  smtpUser: z.string().trim().max(255).default(""),
  smtpPassword: z.string().max(500).optional(),
  clearPassword: z.boolean().optional(),
  smtpFrom: z.string().trim().max(320).default(""),
  serverUrl: z.string().trim().max(500).default(""),
});

settingsRouter.get("/email", (request, response) => {
  // Auto-detect the server address from the address the browser is using.
  const origin = serverOrigin(request);
  const settings = store.data.settings.notifications;
  if (settings.serverUrl !== origin) {
    settings.serverUrl = origin;
    store.save();
  }
  response.json({ settings: toPublicNotificationSettings(settings) });
});

settingsRouter.put("/email", (request, response) => {
  const body = emailSettingsSchema.parse(request.body);
  // The UI no longer asks for this: use the address the browser is on.
  const settings = updateEmailSettings({ ...body, serverUrl: serverOrigin(request) });
  events.emit({ type: "settings", data: {} });
  recordRequestAudit(request, {
    action: "settings.email_updated",
    actor: "admin",
    detail: `Updated email notification settings (enabled=${settings.enabled}).`,
  });
  response.json({ settings: toPublicNotificationSettings(settings) });
});

settingsRouter.post("/email/test", async (request, response) => {
  const body = emailSettingsSchema.parse(request.body);
  await sendTestEmail({ ...body, serverUrl: serverOrigin(request) }, serverOrigin(request));
  response.json({ sent: true });
});

const sshSettingsSchema = z.object({
  enabled: z.boolean().optional(),
  host: z.string().trim().max(255).optional(),
  port: z.number().int().min(1).max(65_535).optional(),
  externalHost: z.string().trim().max(255).nullable().optional(),
  systemSshEnabled: z.boolean().optional(),
  systemSshPort: z.number().int().min(1).max(65_535).optional(),
  systemSshUser: z.string().trim().max(128).nullable().optional(),
});

const addSshKeySchema = z.object({
  label: z.string().trim().max(120).optional(),
  publicKey: z.string().trim().min(1, "SSH public key is required.").max(16_384),
});

settingsRouter.get("/ssh", (_request, response) => {
  response.json({ ssh: getPublicSshSettings() });
});

settingsRouter.put("/ssh", async (request, response) => {
  const body = sshSettingsSchema.parse(request.body ?? {});
  const ssh = await updateSshSettings(body);
  events.emit({ type: "settings", data: {} });
  const statusDetail = ssh.enabled
    ? ssh.listening
      ? `listening on ${ssh.host}:${ssh.port}`
      : `enabled (${ssh.listenError ?? "not listening"})`
    : "disabled";
  recordRequestAudit(request, {
    action: "ssh.settings_updated",
    actor: "admin",
    detail: `Updated SSH transport settings: ${statusDetail}.`,
  });
  response.json({ ssh });
});

settingsRouter.post("/ssh/keys", (request, response) => {
  const body = addSshKeySchema.parse(request.body ?? {});
  const { key, ssh } = addAuthorizedSshKey(body);
  events.emit({ type: "settings", data: {} });
  recordRequestAudit(request, {
    action: "ssh.key_added",
    actor: "admin",
    detail: `Authorized SSH public key '${key.label}' (${key.fingerprint}).`,
  });
  response.status(201).json({ key, ssh });
});

settingsRouter.delete("/ssh/keys/:id", (request, response) => {
  const { removed, ssh } = removeAuthorizedSshKey(request.params.id);
  events.emit({ type: "settings", data: {} });
  recordRequestAudit(request, {
    action: "ssh.key_removed",
    actor: "admin",
    detail: `Removed authorized SSH public key '${removed.label}' (${removed.fingerprint}).`,
  });
  response.json({ ok: true, ssh });
});

settingsRouter.post("/ssh/rotate-host-key", async (request, response) => {
  const ssh = await rotateSshHostKey();
  events.emit({ type: "settings", data: {} });
  recordRequestAudit(request, {
    action: "ssh.host_key_rotated",
    actor: "admin",
    detail: `Rotated SSH Ed25519 host key (new fingerprint ${ssh.hostKeyFingerprint ?? "unknown"}).`,
  });
  response.json({ ssh });
});

settingsRouter.get("/audit", (_request, response) => {
  response.json({ events: listAuditEvents() });
});
