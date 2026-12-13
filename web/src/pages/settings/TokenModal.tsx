import { useEffect, useState } from "react";
import { Check, Clock, Copy, Eye, EyeOff, Hash, StickyNote } from "lucide-react";
import type { GeneratedToken } from "../../types";
import { copyText } from "../../lib/clipboard";
import { formatTimestamp } from "../../lib/format";
import { Modal } from "../../components/Modal";

interface TokenModalProps {
  token: GeneratedToken;
  onClose: (note: string) => void;
}

export function TokenModal({ token, onClose }: TokenModalProps): React.JSX.Element {
  const [note, setNote] = useState(token.note);
  const [copied, setCopied] = useState(false);
  const [revealed, setRevealed] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const timeout = window.setTimeout(() => setCopied(false), 1800);
    return () => window.clearTimeout(timeout);
  }, [copied]);

  const masked = `${token.prefix}-${"•".repeat(20)}`;
  const usageText =
    token.maxUses !== null && token.maxUses !== undefined
      ? token.maxUses === 1
        ? "Single-use (1)"
        : `${token.maxUses} uses max`
      : "Unlimited uses";
  const expiryText = token.expiresAt
    ? `Expires ${formatTimestamp(token.expiresAt)}`
    : "No expiration";

  return (
    <Modal title="Registration token" onClose={() => onClose(note)} className="modal-small">
      <div className="token-policy-pills">
        <span className="token-meta-pill">
          <Hash size={10} />
          <span>{usageText}</span>
        </span>
        <span className="token-meta-pill">
          <Clock size={10} />
          <span>{expiryText}</span>
        </span>
      </div>

      <div className="token-reveal">
        <code>{revealed ? token.token : masked}</code>
        <button
          type="button"
          className="icon-button"
          aria-label={revealed ? "Hide token" : "Reveal token"}
          title={revealed ? "Hide token" : "Reveal token"}
          onClick={() => setRevealed((current) => !current)}
        >
          {revealed ? <EyeOff size={15} /> : <Eye size={15} />}
        </button>
        <button
          type="button"
          className="icon-button"
          aria-label="Copy token"
          title="Copy token"
          onClick={() => {
            void copyText(token.token).then((success) => {
              if (success) setCopied(true);
            });
          }}
        >
          {copied ? <Check size={15} /> : <Copy size={15} />}
        </button>
      </div>
      <p className="token-once">
        Only shown once. Save to <code>~/.agent-hive/register.token</code> (mode 600) and delete after registering.
      </p>

      <label className="field-label" htmlFor="token-note">
        Alias
      </label>
      <div className="input-shell">
        <StickyNote size={15} aria-hidden="true" />
        <input
          id="token-note"
          value={note}
          onChange={(event) => setNote(event.target.value)}
          placeholder="e.g. slurm-h100-trainer"
          maxLength={200}
          autoFocus
        />
      </div>

      <div className="modal-actions">
        <button type="button" className="button button-primary" onClick={() => onClose(note)}>
          Done
        </button>
      </div>
    </Modal>
  );
}
