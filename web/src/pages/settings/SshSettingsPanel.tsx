import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  Check,
  Copy,
  Globe,
  KeyRound,
  Loader2,
  Lock,
  Plus,
  RefreshCw,
  Save,
  Server,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import type { AuthorizedSshKey, PublicSshSettings, SshSettingsInput } from "../../types";
import { api, ApiError } from "../../api/client";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { copyText } from "../../lib/clipboard";
import { formatTimestamp } from "../../lib/format";
import { useSseEvent } from "../../lib/hooks";
import { toast } from "../../lib/toast";

type OnboardingTab = "builtin-ssh" | "system-ssh" | "http";

interface SshFormState {
  enabled: boolean;
  host: string;
  port: string;
  externalHost: string;
  systemSshEnabled: boolean;
  systemSshPort: string;
  systemSshUser: string;
}

const DEFAULT_FORM: SshFormState = {
  enabled: false,
  host: "127.0.0.1",
  port: "2222",
  externalHost: "",
  systemSshEnabled: true,
  systemSshPort: "22",
  systemSshUser: "",
};

function formFromSettings(ssh: PublicSshSettings): SshFormState {
  return {
    enabled: ssh.enabled,
    host: ssh.host || "127.0.0.1",
    port: String(ssh.port || 2222),
    externalHost: ssh.externalHost ?? "",
    systemSshEnabled: ssh.systemSshEnabled,
    systemSshPort: String(ssh.systemSshPort || 22),
    systemSshUser: ssh.systemSshUser ?? "",
  };
}

function keyAlgorithm(publicKey: string): string {
  const [algo = "ssh-key"] = publicKey.trim().split(/\s+/);
  return algo;
}

function buildOnboardingSnippet(
  tab: OnboardingTab,
  ssh: PublicSshSettings | null,
  form: SshFormState,
): { url: string; snippet: string; note: string } {
  const fallbackHost = window.location.hostname || "127.0.0.1";
  const publicHost = form.externalHost.trim() || ssh?.externalHost || fallbackHost;
  const builtinPort = Number.parseInt(form.port, 10) || ssh?.port || 2222;
  const sysPort = Number.parseInt(form.systemSshPort, 10) || ssh?.systemSshPort || 22;
  const sysUser = form.systemSshUser.trim() || ssh?.systemSshUser || "<ssh-user>";
  const httpPort = ssh?.httpPort || 3000;

  if (tab === "builtin-ssh") {
    const portPart = builtinPort === 2222 ? ":2222" : `:${builtinPort}`;
    const url = `ssh://hive@${publicHost}${portPart}`;
    const snippet = [
      "mkdir -p ~/.agent-hive && chmod 700 ~/.agent-hive",
      "printf '%s' '<registration-token>' > ~/.agent-hive/register.token",
      "chmod 600 ~/.agent-hive/register.token",
      "",
      `export AGENT_HIVE_URL="${url}"`,
      'export AGENT_HIVE_SSH_KEY="$HOME/.ssh/id_ed25519"',
      "./src/register.sh \\",
      "  --token-file ~/.agent-hive/register.token \\",
      '  --workspace "$PWD" \\',
      '  --task "HPC research worker" \\',
      "  --harness claude-code",
      "rm -f ~/.agent-hive/register.token",
    ].join("\n");
    const note = ssh?.listening
      ? `Direct Ed25519hive-api channel active on :${ssh.port}. Add the agent's public key above before registering.`
        .replace("Ed25519hive-api", "Ed25519 hive-api")
      : "Enable the Built-in SSH Server and authorize the agent's Ed25519 public key above before connecting.";
    return { url, snippet, note };
  }

  if (tab === "system-ssh") {
    const portPart = sysPort !== 22 ? `:${sysPort}` : "";
    const queryPart = `?remote_port=${httpPort}`;
    const url = `ssh+tunnel://${sysUser}@${publicHost}${portPart}${queryPart}`;
    const snippet = [
      "mkdir -p ~/.agent-hive && chmod 700 ~/.agent-hive",
      "printf '%s' '<registration-token>' > ~/.agent-hive/register.token",
      "chmod 600 ~/.agent-hive/register.token",
      "",
      `export AGENT_HIVE_URL="${url}"`,
      "./src/register.sh \\",
      "  --token-file ~/.agent-hive/register.token \\",
      '  --workspace "$PWD" \\',
      '  --task "Bastion cluster agent" \\',
      "  --harness codex",
      "rm -f ~/.agent-hive/register.token",
    ].join("\n");
    return {
      url,
      snippet,
      note: `Bridges through existing host OpenSSH sshd (port ${sysPort}) directly into loopback 127.0.0.1:${httpPort}.`,
    };
  }

  const url = window.location.origin;
  const snippet = [
    "mkdir -p ~/.agent-hive && chmod 700 ~/.agent-hive",
    "printf '%s' '<registration-token>' > ~/.agent-hive/register.token",
    "chmod 600 ~/.agent-hive/register.token",
    "",
    `export AGENT_HIVE_URL="${url}"`,
    "./src/register.sh \\",
    "  --token-file ~/.agent-hive/register.token \\",
    '  --workspace "$PWD" \\',
    '  --task "Production service agent" \\',
    "  --harness pi",
    "rm -f ~/.agent-hive/register.token",
  ].join("\n");
  return {
    url,
    snippet,
    note: "Standard HTTPS / HTTP transport via curl. Zero extra SSH key configuration required.",
  };
}

export function SshSettingsPanel(): React.JSX.Element {
  const [ssh, setSsh] = useState<PublicSshSettings | null>(null);
  const [form, setForm] = useState<SshFormState>(DEFAULT_FORM);
  const [dirty, setDirty] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  const [addingKey, setAddingKey] = useState(false);
  const [keyLabel, setKeyLabel] = useState("");
  const [keyPublic, setKeyPublic] = useState("");
  const [submittingKey, setSubmittingKey] = useState(false);
  const [keyToDelete, setKeyToDelete] = useState<AuthorizedSshKey | null>(null);
  const [deletingKey, setDeletingKey] = useState(false);

  const [confirmRotateHostKey, setConfirmRotateHostKey] = useState(false);
  const [rotatingHostKey, setRotatingHostKey] = useState(false);

  const [onboardingTab, setOnboardingTab] = useState<OnboardingTab>("builtin-ssh");
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;

  const markCopied = useCallback((id: string, text: string) => {
    void copyText(text).then((ok) => {
      if (!ok) return;
      setCopiedId(id);
    });
  }, []);

  useEffect(() => {
    if (!copiedId) return;
    const timer = window.setTimeout(() => setCopiedId(null), 1800);
    return () => window.clearTimeout(timer);
  }, [copiedId]);

  const loadSsh = useCallback(async (reportError = false, syncForm = false): Promise<void> => {
    try {
      const next = await api.sshSettings();
      setSsh(next);
      if (syncForm || !dirtyRef.current) {
        setForm(formFromSettings(next));
        setDirty(false);
      }
    } catch (error) {
      if (reportError) {
        toast(error instanceof ApiError ? error.message : "Unable to load SSH settings.");
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadSsh(true, true);
  }, [loadSsh]);

  useSseEvent((event) => {
    if (event.type === "settings") {
      void loadSsh(false, false);
    }
  });

  function updateField<K extends keyof SshFormState>(key: K, value: SshFormState[K]): void {
    setForm((current) => ({ ...current, [key]: value }));
    setDirty(true);
  }

  async function saveTransport(): Promise<void> {
    const port = Number.parseInt(form.port, 10);
    const systemSshPort = Number.parseInt(form.systemSshPort, 10);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      toast("Built-in SSH port must be between 1 and 65535.");
      return;
    }
    if (!Number.isInteger(systemSshPort) || systemSshPort < 1 || systemSshPort > 65535) {
      toast("System OpenSSH port must be between 1 and 65535.");
      return;
    }
    const host = form.host.trim() || "127.0.0.1";
    const payload: SshSettingsInput = {
      enabled: form.enabled,
      host,
      port,
      externalHost: form.externalHost.trim() || null,
      systemSshEnabled: form.systemSshEnabled,
      systemSshPort,
      systemSshUser: form.systemSshUser.trim() || null,
    };

    setSaving(true);
    try {
      const next = await api.updateSshSettings(payload);
      setSsh(next);
      setForm(formFromSettings(next));
      setDirty(false);
      if (next.enabled && next.listenError) {
        toast(`SSH saved with listener error: ${next.listenError}`);
      } else {
        toast(
          next.listening
            ? `Built-in SSH listening on ${next.host}:${next.port}.`
            : "Transport configuration saved.",
          "success",
        );
      }
    } catch (error) {
      toast(error instanceof ApiError ? error.message : "Unable to save SSH settings.");
    } finally {
      setSaving(false);
    }
  }

  async function submitNewKey(event: React.FormEvent): Promise<void> {
    event.preventDefault();
    const label = keyLabel.trim();
    const publicKey = keyPublic.trim();
    if (!publicKey) {
      toast("Paste an OpenSSH public key (ssh-ed25519 or ssh-rsa).");
      return;
    }
    setSubmittingKey(true);
    try {
      const result = await api.addSshKey({
        label: label || "agent-key",
        publicKey,
      });
      setSsh(result.ssh);
      setKeyLabel("");
      setKeyPublic("");
      setAddingKey(false);
      toast(`Authorized SSH key "${result.key.label}".`, "success");
    } catch (error) {
      toast(error instanceof ApiError ? error.message : "Unable to add SSH public key.");
    } finally {
      setSubmittingKey(false);
    }
  }

  async function confirmDeleteKey(): Promise<void> {
    if (!keyToDelete) return;
    setDeletingKey(true);
    try {
      const result = await api.deleteSshKey(keyToDelete.id);
      setSsh(result.ssh);
      toast(`Removed SSH key "${keyToDelete.label}".`, "success");
      setKeyToDelete(null);
    } catch (error) {
      toast(error instanceof ApiError ? error.message : "Unable to delete SSH key.");
    } finally {
      setDeletingKey(false);
    }
  }

  async function rotateHostKey(): Promise<void> {
    setRotatingHostKey(true);
    try {
      const next = await api.rotateSshHostKey();
      setSsh(next);
      setConfirmRotateHostKey(false);
      toast("Ed25519 server host key rotated.", "success");
    } catch (error) {
      toast(error instanceof ApiError ? error.message : "Unable to rotate SSH host key.");
    } finally {
      setRotatingHostKey(false);
    }
  }

  const onboarding = buildOnboardingSnippet(onboardingTab, ssh, form);

  const sshStatus = (() => {
    if (!ssh) return { kind: "standby" as const, text: "SSH Standby" };
    if (ssh.enabled && ssh.listenError) {
      return { kind: "error" as const, text: "SSH Error" };
    }
    if (ssh.enabled && ssh.listening) {
      return { kind: "listening" as const, text: `SSH Listening :${ssh.port}` };
    }
    return { kind: "standby" as const, text: "SSH Standby" };
  })();

  return (
    <div id="settings-ssh" className="settings-section-block">
      <div className="settings-section-heading">
        <div>
          <h2>SSH &amp; Dual-Transport</h2>
        </div>
        <div className="transport-status-cluster">
          <span className="status-badge is-http-active">
            <Globe size={11} />
            <span>HTTP Active{ssh?.httpPort ? ` :${ssh.httpPort}` : ""}</span>
          </span>
          <span className={`status-badge is-ssh-${sshStatus.kind}`}>
            <span className="status-badge-dot" aria-hidden="true" />
            <span>{sshStatus.text}</span>
          </span>
        </div>
      </div>

      <section className="settings-card ssh-panel-card" aria-label="SSH and Dual-Transport">
        {loading ? (
          <div className="settings-loading">
            <Loader2 size={18} className="spin" />
          </div>
        ) : (
          <>
            {ssh?.listenError ? (
              <div className="ssh-error-banner" role="alert">
                <AlertTriangle size={15} />
                <div>
                  <strong>SSH listener failed on {ssh.host}:{ssh.port}</strong>
                  <span>{ssh.listenError}</span>
                </div>
              </div>
            ) : null}

            {/* 1. Built-in SSH Server + System OpenSSH Tunnel Configuration */}
            <div className="ssh-block">
              <div className="ssh-block-head">
                <span className="ssh-block-icon">
                  <Terminal size={16} />
                </span>
                <div className="ssh-block-copy">
                  <h3>Built-in Ed25519 SSH Transport</h3>
                  <p>
                    Embedded zero-shell SSH2 server executing <code>hive-api</code> frames directly
                    for firewalled HPC and remote cluster agents.
                  </p>
                </div>
                <label className="ssh-toggle">
                  <input
                    type="checkbox"
                    checked={form.enabled}
                    onChange={(event) => updateField("enabled", event.target.checked)}
                  />
                  <span>{form.enabled ? "Enabled" : "Disabled"}</span>
                </label>
              </div>

              <div className="ssh-grid-3">
                <label className="ssh-field">
                  <span>Bind host</span>
                  <input
                    value={form.host}
                    onChange={(event) => updateField("host", event.target.value)}
                    placeholder="127.0.0.1 or 0.0.0.0"
                    autoComplete="off"
                  />
                </label>
                <label className="ssh-field">
                  <span>SSH port</span>
                  <input
                    inputMode="numeric"
                    value={form.port}
                    onChange={(event) => updateField("port", event.target.value)}
                    placeholder="2222"
                    autoComplete="off"
                  />
                </label>
                <label className="ssh-field">
                  <span>Public / external host (optional)</span>
                  <input
                    value={form.externalHost}
                    onChange={(event) => updateField("externalHost", event.target.value)}
                    placeholder="hive.example.com"
                    autoComplete="off"
                  />
                </label>
              </div>

              <div className="ssh-divider" />

              <div className="ssh-subhead">
                <div className="ssh-subhead-copy">
                  <Server size={13} />
                  <div>
                    <h4>System OpenSSH (<code>sshd</code>) Loopback Tunnel</h4>
                    <p>
                      For port-22 bastion setups where agents connect over host <code>sshd</code>{" "}
                      via <code>ssh+tunnel://</code>.
                    </p>
                  </div>
                </div>
                <label className="ssh-toggle">
                  <input
                    type="checkbox"
                    checked={form.systemSshEnabled}
                    onChange={(event) => updateField("systemSshEnabled", event.target.checked)}
                  />
                  <span>{form.systemSshEnabled ? "Enabled" : "Disabled"}</span>
                </label>
              </div>

              {form.systemSshEnabled ? (
                <div className="ssh-grid-2">
                  <label className="ssh-field">
                    <span>System sshd port</span>
                    <input
                      inputMode="numeric"
                      value={form.systemSshPort}
                      onChange={(event) => updateField("systemSshPort", event.target.value)}
                      placeholder="22"
                      autoComplete="off"
                    />
                  </label>
                  <label className="ssh-field">
                    <span>SSH tunnel user (optional)</span>
                    <input
                      value={form.systemSshUser}
                      onChange={(event) => updateField("systemSshUser", event.target.value)}
                      placeholder="hive or ubuntu"
                      autoComplete="off"
                    />
                  </label>
                </div>
              ) : null}

              <div className="ssh-save-bar">
                <span className="ssh-save-hint">
                  {dirty
                    ? "Unsaved transport changes."
                    : ssh?.listening
                      ? `Active listener bound to ${ssh.host}:${ssh.port}`
                      : "Changes take effect immediately without restarting Node."}
                </span>
                <button
                  type="button"
                  className="button button-primary"
                  onClick={() => void saveTransport()}
                  disabled={saving}
                >
                  {saving ? <Loader2 size={14} className="spin" /> : <Save size={14} />}
                  Save transport
                </button>
              </div>
            </div>

            {/* 2. Ed25519 Server Host Key */}
            <div className="ssh-block">
              <div className="ssh-keycard-head">
                <div className="ssh-subhead-copy">
                  <Lock size={14} />
                  <div>
                    <h4>Ed25519 Server Host Key</h4>
                    <p>Pinned by agents via TOFU on first connect (<code>~/.agent-hive/known_hosts</code>).</p>
                  </div>
                </div>
                <div className="ssh-hostkey-actions">
                  {ssh?.hostKeyPublic ? (
                    <button
                      type="button"
                      className="button button-ghost button-compact"
                      onClick={() => markCopied("host-pub", ssh.hostKeyPublic ?? "")}
                    >
                      {copiedId === "host-pub" ? <Check size={13} /> : <Copy size={13} />}
                      {copiedId === "host-pub" ? "Copied" : "Copy public key"}
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="button button-ghost button-compact"
                    onClick={() => setConfirmRotateHostKey(true)}
                  >
                    <RefreshCw size={13} />
                    Rotate host key
                  </button>
                </div>
              </div>

              <div className="hostkey-box">
                <div className="hostkey-row">
                  <span className="hostkey-label">FINGERPRINT</span>
                  <code className="hostkey-fp">
                    {ssh?.hostKeyFingerprint || "Generated automatically when SSH starts"}
                  </code>
                  {ssh?.hostKeyFingerprint ? (
                    <button
                      type="button"
                      className="icon-button icon-button-small"
                      title="Copy fingerprint"
                      aria-label="Copy host key fingerprint"
                      onClick={() => markCopied("host-fp", ssh.hostKeyFingerprint ?? "")}
                    >
                      {copiedId === "host-fp" ? <Check size={12} /> : <Copy size={12} />}
                    </button>
                  ) : null}
                </div>
                {ssh?.hostKeyPublic ? (
                  <div className="hostkey-row is-pubkey">
                    <span className="hostkey-label">PUBLIC KEY</span>
                    <code className="hostkey-pub" title={ssh.hostKeyPublic}>
                      {ssh.hostKeyPublic}
                    </code>
                  </div>
                ) : null}
              </div>
            </div>

            {/* 3. Authorized SSH Keys */}
            <div className="ssh-block">
              <div className="ssh-keycard-head">
                <div className="ssh-subhead-copy">
                  <KeyRound size={14} />
                  <div>
                    <h4>
                      Authorized Agent SSH Keys
                      <span className="inline-count">{ssh?.authorizedKeys.length ?? 0}</span>
                    </h4>
                    <p>Only public-key authentication is accepted; passwords and interactive shells are rejected.</p>
                  </div>
                </div>
                <button
                  type="button"
                  className={`button ${addingKey ? "button-ghost" : "button-primary"} button-compact`}
                  onClick={() => setAddingKey((current) => !current)}
                >
                  {addingKey ? <X size={13} /> : <Plus size={13} />}
                  {addingKey ? "Cancel" : "Add SSH key"}
                </button>
              </div>

              {addingKey ? (
                <form className="ssh-add-key-form" onSubmit={(event) => void submitNewKey(event)}>
                  <label className="ssh-field">
                    <span>Key alias</span>
                    <input
                      value={keyLabel}
                      onChange={(event) => setKeyLabel(event.target.value)}
                      placeholder="slurm-h100-node04"
                      maxLength={120}
                      autoFocus
                    />
                  </label>
                  <label className="ssh-field">
                    <span>OpenSSH public key (ssh-ed25519 / ssh-rsa)</span>
                    <textarea
                      rows={3}
                      value={keyPublic}
                      onChange={(event) => setKeyPublic(event.target.value)}
                      placeholder="ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI... agent@cluster"
                      spellCheck={false}
                    />
                  </label>
                  <div className="ssh-add-key-actions">
                    <button
                      type="button"
                      className="button button-ghost button-compact"
                      onClick={() => {
                        setAddingKey(false);
                        setKeyLabel("");
                        setKeyPublic("");
                      }}
                      disabled={submittingKey}
                    >
                      Cancel
                    </button>
                    <button
                      type="submit"
                      className="button button-primary button-compact"
                      disabled={submittingKey || !keyPublic.trim()}
                    >
                      {submittingKey ? <Loader2 size={13} className="spin" /> : <Plus size={13} />}
                      Authorize key
                    </button>
                  </div>
                </form>
              ) : null}

              {!ssh || ssh.authorizedKeys.length === 0 ? (
                <p className="ssh-empty-keys">
                  No authorized public keys yet. Add an agent&apos;s <code>~/.ssh/id_ed25519.pub</code>{" "}
                  to enable <code>ssh://</code> connections.
                </p>
              ) : (
                <div className="ssh-key-list">
                  {ssh.authorizedKeys.map((item) => (
                    <article key={item.id} className="ssh-key-row">
                      <div className="ssh-key-main">
                        <div className="ssh-key-title">
                          <span className="ssh-key-label">{item.label}</span>
                          <span className="ssh-algo-pill">{keyAlgorithm(item.publicKey)}</span>
                        </div>
                        <div className="ssh-key-fp-row">
                          <code className="ssh-key-fp">{item.fingerprint}</code>
                          <button
                            type="button"
                            className="icon-button icon-button-small"
                            title="Copy key fingerprint"
                            aria-label={`Copy fingerprint for ${item.label}`}
                            onClick={() => markCopied(`key-${item.id}`, item.fingerprint)}
                          >
                            {copiedId === `key-${item.id}` ? <Check size={11} /> : <Copy size={11} />}
                          </button>
                        </div>
                      </div>
                      <div className="ssh-key-meta">
                        <div className="ssh-key-times">
                          <span>added {formatTimestamp(item.createdAt)}</span>
                          <span className={item.lastUsedAt ? "is-used" : ""}>
                            {item.lastUsedAt
                              ? `used ${formatTimestamp(item.lastUsedAt)}`
                              : "never used"}
                          </span>
                        </div>
                        <button
                          type="button"
                          className="icon-button icon-button-small token-delete"
                          aria-label={`Delete SSH key ${item.label}`}
                          title="Revoke SSH key"
                          onClick={() => setKeyToDelete(item)}
                        >
                          <Trash2 size={13} />
                        </button>
                      </div>
                    </article>
                  ))}
                </div>
              )}
            </div>

            {/* 4. Interactive Onboarding Command Generator */}
            <div className="ssh-block is-last">
              <div className="ssh-onboarding-head">
                <div>
                  <h4>Agent Onboarding Command Generator</h4>
                  <p>Copy-ready registration flow using mode-600 <code>--token-file</code> hygiene.</p>
                </div>
                <div className="onboarding-tabs" role="tablist" aria-label="Onboarding transport">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={onboardingTab === "builtin-ssh"}
                    className={`onboarding-tab${onboardingTab === "builtin-ssh" ? " is-active" : ""}`}
                    onClick={() => setOnboardingTab("builtin-ssh")}
                  >
                    Built-in SSH (ssh://)
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={onboardingTab === "system-ssh"}
                    className={`onboarding-tab${onboardingTab === "system-ssh" ? " is-active" : ""}`}
                    onClick={() => setOnboardingTab("system-ssh")}
                  >
                    System OpenSSH (ssh+tunnel://)
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={onboardingTab === "http"}
                    className={`onboarding-tab${onboardingTab === "http" ? " is-active" : ""}`}
                    onClick={() => setOnboardingTab("http")}
                  >
                    HTTP / HTTPS
                  </button>
                </div>
              </div>

              <div className="onboarding-code-wrap">
                <div className="onboarding-code-bar">
                  <code className="onboarding-url-preview">{onboarding.url}</code>
                  <div className="onboarding-code-actions">
                    <button
                      type="button"
                      className="button button-ghost button-xs"
                      onClick={() => markCopied("onboard-url", onboarding.url)}
                    >
                      {copiedId === "onboard-url" ? <Check size={11} /> : <Copy size={11} />}
                      {copiedId === "onboard-url" ? "Copied URL" : "Copy URL"}
                    </button>
                    <button
                      type="button"
                      className="button button-primary button-xs"
                      onClick={() => markCopied("onboard-cmd", onboarding.snippet)}
                    >
                      {copiedId === "onboard-cmd" ? <Check size={11} /> : <Copy size={11} />}
                      {copiedId === "onboard-cmd" ? "Copied" : "Copy snippet"}
                    </button>
                  </div>
                </div>
                <pre className="onboarding-pre">
                  <code>{onboarding.snippet}</code>
                </pre>
                <p className="onboarding-note">{onboarding.note}</p>
              </div>
            </div>
          </>
        )}
      </section>

      {keyToDelete ? (
        <ConfirmDialog
          title="Revoke SSH public key?"
          description={`Agents authenticating with "${keyToDelete.label}" (${keyToDelete.fingerprint}) will immediately lose SSH transport access.`}
          confirmLabel="Revoke key"
          busy={deletingKey}
          onConfirm={() => void confirmDeleteKey()}
          onCancel={() => setKeyToDelete(null)}
        />
      ) : null}

      {confirmRotateHostKey ? (
        <ConfirmDialog
          title="Rotate Ed25519 host key?"
          description="A new server Ed25519 keypair will be generated immediately. Agents pinning the previous fingerprint in known_hosts must accept or update the new host key."
          confirmLabel="Rotate host key"
          busy={rotatingHostKey}
          onConfirm={() => void rotateHostKey()}
          onCancel={() => setConfirmRotateHostKey(false)}
        />
      ) : null}
    </div>
  );
}
