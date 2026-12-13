import { Router } from "express";
import { z } from "zod";
import { events } from "../lib/events.js";
import { requireBrowserAuth } from "../middleware/auth.js";
import { recordRequestAudit } from "../services/audit.service.js";
import {
  createToken,
  deleteToken,
  listTokens,
  publicToken,
  updateTokenNote,
} from "../services/tokens.service.js";

export const tokensRouter = Router();
tokensRouter.use(requireBrowserAuth);

tokensRouter.get("/", (_request, response) => {
  response.json({ tokens: listTokens() });
});

const createTokenSchema = z.object({
  note: z.string().max(200).optional(),
  maxUses: z.number().int().min(1).max(1_000_000).nullable().optional(),
  expiresInHours: z.number().positive().max(24 * 365 * 10).nullable().optional(),
});

const noteSchema = z.object({
  note: z.string().max(200).optional(),
});

tokensRouter.post("/", (request, response) => {
  const body = createTokenSchema.parse(request.body ?? {});
  const { record, token } = createToken({
    note: body.note ?? "",
    maxUses: body.maxUses ?? null,
    expiresInHours: body.expiresInHours ?? null,
  });
  events.emit({ type: "tokens", data: {} });
  const limitLabel = record.maxUses === null ? "unlimited" : `maxUses=${record.maxUses}`;
  const expiryLabel = record.expiresAt ? `expires=${record.expiresAt}` : "no-expiry";
  recordRequestAudit(request, {
    action: "token.created",
    actor: "admin",
    detail: `Created registration token ${record.prefix}-*** (${limitLabel}, ${expiryLabel}).`,
  });
  response.status(201).json({
    token,
    ...publicToken(record),
  });
});

tokensRouter.patch("/:id", (request, response) => {
  const body = noteSchema.parse(request.body ?? {});
  const token = updateTokenNote(request.params.id, body.note ?? "");
  events.emit({ type: "tokens", data: {} });
  response.json({ token: publicToken(token) });
});

tokensRouter.delete("/:id", (request, response) => {
  const deleted = deleteToken(request.params.id);
  events.emit({ type: "tokens", data: {} });
  recordRequestAudit(request, {
    action: "token.deleted",
    actor: "admin",
    detail: `Revoked registration token ${deleted.prefix}-***.`,
  });
  response.json({ deleted: true });
});
