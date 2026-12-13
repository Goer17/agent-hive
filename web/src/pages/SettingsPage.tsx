import { useCallback, useEffect, useState } from "react";
import { Clock, Hash, Loader2, Moon, Plus, Sun, Trash2 } from "lucide-react";
import type { GeneratedToken, PublicToken } from "../types";
import { api, ApiError } from "../api/client";
import { useNowTick, useSseEvent } from "../lib/hooks";
import { formatExpiryBadge, formatTimestamp, maskToken } from "../lib/format";
import { toast } from "../lib/toast";
import type { ThemeMode } from "../lib/theme";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { TokenModal } from "./settings/TokenModal";
import { EmailSettingsPanel } from "./settings/EmailSettingsPanel";
import { UploadSettingsPanel } from "./settings/UploadSettingsPanel";
import { SshSettingsPanel } from "./settings/SshSettingsPanel";
import { SecurityAuditPanel } from "./settings/SecurityAuditPanel";

interface SettingsPageProps {
  themeMode: ThemeMode;
  onThemeModeChange: (mode: ThemeMode) => void;
}

const themeOptions = [
  { id: "auto", label: "Auto", icon: Clock },
  { id: "light", label: "Light", icon: Sun },
  { id: "dark", label: "Dark", icon: Moon },
] as const satisfies ReadonlyArray<{
  id: ThemeMode;
  label: string;
  icon: typeof Clock;
}>;

const USAGE_LIMIT_OPTIONS: ReadonlyArray<{ label: string; value: number | null }> = [
  { label: "Single-use (1)", value: 1 },
  { label: "5 uses", value: 5 },
  { label: "25 uses", value: 25 },
  { label: "Unlimited", value: null },
];

const EXPIRATION_OPTIONS: ReadonlyArray<{ label: string; hours: number | null }> = [
  { label: "1 hour", hours: 1 },
  { label: "24 hours", hours: 24 },
  { label: "7 days", hours: 168 },
  { label: "Never", hours: null },
];

export function SettingsPage({
  themeMode,
  onThemeModeChange,
}: SettingsPageProps): React.JSX.Element {
  const nowMs = useNowTick(30_000);
  const [tokens, setTokens] = useState<PublicToken[]>([]);
  const [loading, setLoading] = useState(true);
  const [generating, setGenerating] = useState(false);
  const [generated, setGenerated] = useState<GeneratedToken | null>(null);
  const [tokenToDelete, setTokenToDelete] = useState<PublicToken | null>(null);
  const [deletingToken, setDeletingToken] = useState(false);

  const [maxUses, setMaxUses] = useState<number | null>(1);
  const [expiresInHours, setExpiresInHours] = useState<number | null>(24);
  const [noteDraft, setNoteDraft] = useState("");

  const loadTokens = useCallback(async (reportError = false): Promise<void> => {
    try {
      setTokens(await api.tokens());
    } catch (error) {
      if (reportError) {
        toast(error instanceof ApiError ? error.message : "Unable to load tokens.");
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadTokens(true);
  }, [loadTokens]);

  useSseEvent((event) => {
    if (event.type === "tokens" && !generated) void loadTokens();
  });

  async function generate(): Promise<void> {
    setGenerating(true);
    try {
      const created = await api.createToken({
        note: noteDraft.trim(),
        maxUses,
        expiresInHours,
      });
      setNoteDraft("");
      setGenerated(created);
      setTokens((current) => [
        {
          id: created.id,
          prefix: created.prefix,
          note: created.note,
          createdAt: created.createdAt,
          maxUses: created.maxUses ?? maxUses,
          usedCount: created.usedCount ?? 0,
          expiresAt: created.expiresAt ?? null,
        },
        ...current.filter((token) => token.id !== created.id),
      ]);
    } catch (error) {
      toast(error instanceof ApiError ? error.message : "Unable to generate token.");
    } finally {
      setGenerating(false);
    }
  }

  async function removeToken(): Promise<void> {
    if (!tokenToDelete) return;
    setDeletingToken(true);
    try {
      await api.deleteToken(tokenToDelete.id);
      setTokens((current) => current.filter((token) => token.id !== tokenToDelete.id));
      setTokenToDelete(null);
      toast("Token deleted.", "success");
    } catch (error) {
      toast(error instanceof ApiError ? error.message : "Unable to delete token.");
    } finally {
      setDeletingToken(false);
    }
  }

  async function closeGenerated(note: string): Promise<void> {
    const current = generated;
    setGenerated(null);
    if (!current) return;
    if (note.trim() === (current.note ?? "").trim()) {
      await loadTokens();
      return;
    }
    try {
      await api.updateTokenNote(current.id, note);
      await loadTokens();
    } catch (error) {
      toast(error instanceof ApiError ? error.message : "Unable to save token note.");
    }
  }

  return (
    <div className="settings-page">
      <div className="settings-shell">
        <header className="settings-header">
          <div>
            <h1>Settings</h1>
            <p>Control Plane · Transports · Security</p>
          </div>
        </header>

        <section className="settings-card appearance-card" aria-label="Appearance">
          <div className="appearance-copy">
            <h2>Appearance</h2>
            <p>Auto follows local time (07:00–19:00 daylight).</p>
          </div>
          <div className="theme-switch" role="group" aria-label="Theme">
            {themeOptions.map((option) => {
              const Icon = option.icon;
              return (
                <button
                  key={option.id}
                  type="button"
                  className={`theme-option${themeMode === option.id ? " is-active" : ""}`}
                  aria-pressed={themeMode === option.id}
                  onClick={() => onThemeModeChange(option.id)}
                >
                  <Icon size={14} />
                  <span>{option.label}</span>
                </button>
              );
            })}
          </div>
        </section>

        <SshSettingsPanel />

        <div id="settings-tokens" className="settings-section-block">
          <div className="settings-section-heading">
            <h2>Agent Registration Tokens</h2>
            <span className="settings-pill">{tokens.length} active</span>
          </div>

          <section className="settings-card" aria-label="Registration tokens">
            <div className="token-builder">
              <div className="token-builder-controls">
                <div className="token-policy-group">
                  <span className="token-policy-label">
                    <Hash size={10} />
                    Usage limit
                  </span>
                  <div className="policy-pills" role="group" aria-label="Token usage limit">
                    {USAGE_LIMIT_OPTIONS.map((option) => (
                      <button
                        key={option.label}
                        type="button"
                        className={`policy-pill${maxUses === option.value ? " is-active" : ""}`}
                        aria-pressed={maxUses === option.value}
                        onClick={() => setMaxUses(option.value)}
                      >
                        {option.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="token-policy-group">
                  <span className="token-policy-label">
                    <Clock size={10} />
                    Expiration
                  </span>
                  <div className="policy-pills" role="group" aria-label="Token expiration">
                    {EXPIRATION_OPTIONS.map((option) => (
                      <button
                        key={option.label}
                        type="button"
                        className={`policy-pill${expiresInHours === option.hours ? " is-active" : ""}`}
                        aria-pressed={expiresInHours === option.hours}
                        onClick={() => setExpiresInHours(option.hours)}
                      >
                        {option.label}
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              <div className="token-builder-submit">
                <input
                  className="token-alias-input"
                  value={noteDraft}
                  onChange={(event) => setNoteDraft(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      void generate();
                    }
                  }}
                  placeholder="Optional token alias (e.g. gpu-cluster-04)"
                  aria-label="Optional token alias"
                  maxLength={200}
                />
                <button
                  type="button"
                  className="button button-primary"
                  onClick={() => void generate()}
                  disabled={generating}
                >
                  {generating ? <Loader2 size={15} className="spin" /> : <Plus size={15} />}
                  Generate token
                </button>
              </div>
            </div>

            {loading ? (
              <div className="settings-loading">
                <Loader2 size={18} className="spin" />
              </div>
            ) : tokens.length === 0 ? (
              <p className="empty-note">No registration tokens yet.</p>
            ) : (
              <div className="token-list">
                {tokens.map((token) => {
                  const usedCount = token.usedCount ?? 0;
                  const limit = token.maxUses ?? null;
                  const exhausted = limit !== null && usedCount >= limit;
                  const usageLabel =
                    limit !== null ? `${usedCount}/${limit}` : usedCount > 0 ? `${usedCount}/∞` : "∞";
                  const expiry = formatExpiryBadge(token.expiresAt, nowMs);

                  return (
                    <article
                      key={token.id}
                      className={`token-row${exhausted || expiry.expired ? " is-inactive" : ""}`}
                    >
                      <div className="token-row-main">
                        <div className="token-row-title">
                          <span className="token-note">{token.note || "No alias"}</span>
                          <span
                            className={`token-stat-badge${exhausted ? " is-exhausted" : ""}`}
                            title={
                              limit !== null
                                ? `Used ${usedCount} of ${limit} allowed registrations`
                                : `Used ${usedCount} times (unlimited)`
                            }
                          >
                            {exhausted ? `Exhausted (${usageLabel})` : `Uses ${usageLabel}`}
                          </span>
                          <span
                            className={`token-stat-badge${
                              expiry.expired ? " is-expired" : expiry.soon ? " is-soon" : ""
                            }`}
                            title={
                              token.expiresAt
                                ? `Expires at ${formatTimestamp(token.expiresAt)}`
                                : "Never expires"
                            }
                          >
                            {expiry.label}
                          </span>
                        </div>
                        <code className="token-mask">{maskToken(token.prefix)}</code>
                      </div>
                      <div className="token-row-side">
                        <time className="token-date" dateTime={token.createdAt}>
                          {formatTimestamp(token.createdAt)}
                        </time>
                        <button
                          type="button"
                          className="icon-button icon-button-small token-delete"
                          aria-label={`Delete token ${token.note || token.prefix}`}
                          title="Delete token"
                          onClick={() => setTokenToDelete(token)}
                        >
                          <Trash2 size={13} />
                        </button>
                      </div>
                    </article>
                  );
                })}
              </div>
            )}
          </section>
        </div>

        <UploadSettingsPanel />

        <EmailSettingsPanel />

        <SecurityAuditPanel />
      </div>

      {generated ? (
        <TokenModal token={generated} onClose={(note) => void closeGenerated(note)} />
      ) : null}

      {tokenToDelete ? (
        <ConfirmDialog
          title="Delete token?"
          description={`Future registrations with ${
            tokenToDelete.note ? `"${tokenToDelete.note}"` : maskToken(tokenToDelete.prefix)
          } will be rejected. Existing agents stay connected.`}
          confirmLabel="Delete"
          busy={deletingToken}
          onConfirm={() => void removeToken()}
          onCancel={() => setTokenToDelete(null)}
        />
      ) : null}
    </div>
  );
}
