import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Check,
  Copy,
  Eye,
  EyeOff,
  KeyRound,
  Loader2,
  RefreshCw,
  Shield,
} from "lucide-react";
import type { AuditEvent } from "../../types";
import { api, ApiError } from "../../api/client";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { Modal } from "../../components/Modal";
import { TransportPill } from "../../components/TelemetryBadges";
import { copyText } from "../../lib/clipboard";
import { formatTimestamp } from "../../lib/format";
import { useSseEvent } from "../../lib/hooks";
import { toast } from "../../lib/toast";

type AuditFilter = "all" | "auth" | "ssh" | "agents";

const FILTER_OPTIONS: ReadonlyArray<{ id: AuditFilter; label: string }> = [
  { id: "all", label: "All" },
  { id: "auth", label: "Auth" },
  { id: "ssh", label: "SSH" },
  { id: "agents", label: "Agents" },
];

function matchesAuditFilter(event: AuditEvent, filter: AuditFilter): boolean {
  if (filter === "all") return true;
  const action = event.action.toLowerCase();
  if (filter === "ssh") {
    return event.transport === "ssh" || action.includes("ssh");
  }
  if (filter === "auth") {
    return (
      action.startsWith("auth") ||
      action.startsWith("login") ||
      action.startsWith("token") ||
      action.includes("rate_limit") ||
      action.includes("csrf") ||
      action.includes("rotate")
    );
  }
  return (
    action.startsWith("agent") ||
    action.includes("register") ||
    action.startsWith("topology") ||
    action.startsWith("edge")
  );
}

function actionSeverity(action: string): "danger" | "warn" | "ok" | "neutral" {
  const lower = action.toLowerCase();
  if (
    lower.includes("fail") ||
    lower.includes("denied") ||
    lower.includes("reject") ||
    lower.includes("error") ||
    lower.includes("rate_limit") ||
    lower.includes("csrf")
  ) {
    return "danger";
  }
  if (lower.includes("rotate") || lower.includes("delete") || lower.includes("revoke")) {
    return "warn";
  }
  if (
    lower.includes("register") ||
    lower.includes("login") ||
    lower.includes("create") ||
    lower.includes("add") ||
    lower.includes("enable")
  ) {
    return "ok";
  }
  return "neutral";
}

export function SecurityAuditPanel(): React.JSX.Element {
  const [events, setEvents] = useState<AuditEvent[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [filter, setFilter] = useState<AuditFilter>("all");

  const [confirmRotate, setConfirmRotate] = useState(false);
  const [rotating, setRotating] = useState(false);
  const [rotatedToken, setRotatedToken] = useState<string | null>(null);
  const [revealed, setRevealed] = useState(false);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1800);
    return () => window.clearTimeout(timer);
  }, [copied]);

  const loadAudit = useCallback(async (reportError = false, manual = false): Promise<void> => {
    if (manual) setRefreshing(true);
    try {
      setEvents(await api.auditEvents());
    } catch (error) {
      if (reportError) {
        toast(error instanceof ApiError ? error.message : "Unable to load security audit log.");
      }
    } finally {
      setLoading(false);
      if (manual) setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void loadAudit(true);
  }, [loadAudit]);

  useSseEvent((event) => {
    if (event.type === "audit" || event.type === "tokens" || event.type === "settings") {
      void loadAudit(false);
    }
  });

  async function handleRotateAccessToken(): Promise<void> {
    setRotating(true);
    try {
      const result = await api.rotateAccessToken();
      setConfirmRotate(false);
      setRevealed(false);
      setCopied(false);
      setRotatedToken(result.token);
      toast("Browser access token rotated.", "success");
      void loadAudit(false);
    } catch (error) {
      toast(error instanceof ApiError ? error.message : "Unable to rotate access token.");
    } finally {
      setRotating(false);
    }
  }

  const filteredEvents = useMemo(
    () => events.filter((item) => matchesAuditFilter(item, filter)),
    [events, filter],
  );

  return (
    <div id="settings-audit" className="settings-section-block">
      <div className="settings-section-heading">
        <h2>Security &amp; Audit Log</h2>
        <span className="settings-pill is-on">Hardened</span>
      </div>

      {/* Browser Access Token Rotation Card */}
      <section className="settings-card security-rotate-card" aria-label="Browser access token">
        <div className="security-rotate-main">
          <span className="ssh-block-icon">
            <KeyRound size={16} />
          </span>
          <div className="security-rotate-copy">
            <h3>Browser Access Token</h3>
            <p>
              Rotates <code>access-token.txt</code> and invalidates other browser cookies. Your
              active session is refreshed automatically; connected agents are unaffected.
            </p>
          </div>
        </div>
        <button
          type="button"
          className="button button-ghost"
          onClick={() => setConfirmRotate(true)}
        >
          <RefreshCw size={14} />
          Rotate access token
        </button>
      </section>

      {/* Security Audit Log Table */}
      <section className="settings-card audit-card" aria-label="Security audit log">
        <header className="audit-header">
          <div className="audit-title">
            <Shield size={15} />
            <h3>Audit Stream</h3>
            <span className="inline-count">{filteredEvents.length}</span>
          </div>
          <div className="audit-controls">
            <div className="audit-filter-group" role="group" aria-label="Filter audit events">
              {FILTER_OPTIONS.map((option) => (
                <button
                  key={option.id}
                  type="button"
                  className={`audit-filter-pill${filter === option.id ? " is-active" : ""}`}
                  aria-pressed={filter === option.id}
                  onClick={() => setFilter(option.id)}
                >
                  {option.label}
                </button>
              ))}
            </div>
            <button
              type="button"
              className="icon-button"
              aria-label="Refresh audit log"
              title="Refresh audit log"
              onClick={() => void loadAudit(true, true)}
              disabled={refreshing}
            >
              <RefreshCw size={14} className={refreshing ? "spin" : ""} />
            </button>
          </div>
        </header>

        {loading ? (
          <div className="settings-loading">
            <Loader2 size={18} className="spin" />
          </div>
        ) : filteredEvents.length === 0 ? (
          <p className="empty-note">
            {events.length === 0
              ? "No security audit events recorded yet."
              : `No ${filter.toUpperCase()} audit events yet.`}
          </p>
        ) : (
          <div className="audit-table-scroll">
            <table className="audit-table">
              <thead>
                <tr>
                  <th>Time</th>
                  <th>Transport</th>
                  <th>Action</th>
                  <th>Actor</th>
                  <th>IP</th>
                  <th>Detail</th>
                </tr>
              </thead>
              <tbody>
                {filteredEvents.map((item) => {
                  const severity = actionSeverity(item.action);
                  return (
                    <tr key={item.id}>
                      <td className="audit-col-time">
                        <time dateTime={item.createdAt}>{formatTimestamp(item.createdAt)}</time>
                      </td>
                      <td className="audit-col-transport">
                        <TransportPill transport={item.transport} compact />
                      </td>
                      <td className="audit-col-action">
                        <code className={`audit-action-tag is-${severity}`}>{item.action}</code>
                      </td>
                      <td className="audit-col-actor">{item.actor || "system"}</td>
                      <td className="audit-col-ip">{item.ip || "local"}</td>
                      <td className="audit-col-detail">{item.detail}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {confirmRotate ? (
        <ConfirmDialog
          title="Rotate browser access token?"
          description="A new browser login password will be generated and written to access-token.txt. Any other signed-in browsers will be asked to log in again."
          confirmLabel="Rotate token"
          danger={false}
          busy={rotating}
          onConfirm={() => void handleRotateAccessToken()}
          onCancel={() => setConfirmRotate(false)}
        />
      ) : null}

      {rotatedToken ? (
        <Modal
          title="New browser access token"
          onClose={() => setRotatedToken(null)}
          className="modal-small"
        >
          <div className="token-reveal">
            <code>
              {revealed ? rotatedToken : `${rotatedToken.slice(0, 6)}${"•".repeat(22)}`}
            </code>
            <button
              type="button"
              className="icon-button"
              aria-label={revealed ? "Hide access token" : "Reveal access token"}
              title={revealed ? "Hide access token" : "Reveal access token"}
              onClick={() => setRevealed((current) => !current)}
            >
              {revealed ? <EyeOff size={15} /> : <Eye size={15} />}
            </button>
            <button
              type="button"
              className="icon-button"
              aria-label="Copy access token"
              title="Copy access token"
              onClick={() => {
                void copyText(rotatedToken).then((ok) => {
                  if (ok) setCopied(true);
                });
              }}
            >
              {copied ? <Check size={15} /> : <Copy size={15} />}
            </button>
          </div>
          <p className="token-once">
            Only shown once in the browser. Store it in your password manager; it is also persisted
            at <code>&lt;HIVE_DATA_DIR&gt;/access-token.txt</code> (mode 600).
          </p>
          <div className="modal-actions">
            <button
              type="button"
              className="button button-primary"
              onClick={() => setRotatedToken(null)}
            >
              Done
            </button>
          </div>
        </Modal>
      ) : null}
    </div>
  );
}
