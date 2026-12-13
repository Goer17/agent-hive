import type { Request } from "express";
import { AUDIT_LOG_MAX } from "../config.js";
import { newId } from "../lib/crypto.js";
import { events } from "../lib/events.js";
import { clientIpFromRequest, requestTransport } from "../lib/transport.js";
import { store } from "../store/store.js";
import type { AuditEventRecord, TransportKind } from "../types.js";

export interface RecordAuditInput {
  action: string;
  actor: string;
  transport?: TransportKind;
  ip?: string | null;
  detail: string;
}

export function recordAuditEvent(input: RecordAuditInput): AuditEventRecord {
  const event: AuditEventRecord = {
    id: newId(),
    createdAt: new Date().toISOString(),
    action: input.action,
    actor: input.actor,
    transport: input.transport ?? "http",
    ip: input.ip ?? null,
    detail: input.detail,
  };

  store.data.auditEvents.unshift(event);
  if (store.data.auditEvents.length > AUDIT_LOG_MAX) {
    store.data.auditEvents.length = AUDIT_LOG_MAX;
  }
  store.save();

  events.emit({
    type: "audit",
    data: { event },
  });

  return event;
}

export function recordRequestAudit(
  request: Request,
  input: { action: string; actor: string; detail: string },
): AuditEventRecord {
  return recordAuditEvent({
    action: input.action,
    actor: input.actor,
    transport: requestTransport(request),
    ip: clientIpFromRequest(request),
    detail: input.detail,
  });
}

export function listAuditEvents(): AuditEventRecord[] {
  return [...store.data.auditEvents].sort((left, right) =>
    right.createdAt.localeCompare(left.createdAt),
  );
}
