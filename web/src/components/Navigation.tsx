import { MessageSquare, Search, Settings, Share2 } from "lucide-react";
import { HiveMark } from "./HiveMark";

export type View = "chat" | "topology" | "settings";

interface NavigationProps {
  view: View;
  onChange: (view: View) => void;
  onOpenPalette?: () => void;
}

const items: Array<{ id: View; label: string; icon: typeof MessageSquare }> = [
  { id: "chat", label: "Chats", icon: MessageSquare },
  { id: "topology", label: "Topology", icon: Share2 },
  { id: "settings", label: "Settings", icon: Settings },
];

export function NavRail({ view, onChange, onOpenPalette }: NavigationProps): React.JSX.Element {
  return (
    <aside className="nav-rail" aria-label="Primary">
      <div className="nav-logo" title="agent hive">
        <HiveMark size={25} />
      </div>
      <nav className="nav-items">
        {items.map((item) => {
          const Icon = item.icon;
          return (
            <button
              key={item.id}
              type="button"
              className={`nav-button${view === item.id ? " is-active" : ""}`}
              onClick={() => onChange(item.id)}
              title={item.label}
              aria-label={item.label}
              aria-current={view === item.id ? "page" : undefined}
            >
              <Icon size={20} strokeWidth={1.8} />
            </button>
          );
        })}
      </nav>
      <div className="nav-spacer" />
      {onOpenPalette ? (
        <button
          type="button"
          className="nav-cmdk-trigger"
          onClick={onOpenPalette}
          title="Command palette (⌘K / Ctrl+K)"
          aria-label="Open command palette"
        >
          <Search size={14} strokeWidth={2} />
          <span>⌘K</span>
        </button>
      ) : null}
      <div className="nav-signature" aria-hidden="true">
        <span />
      </div>
    </aside>
  );
}

export function BottomNav({ view, onChange, onOpenPalette }: NavigationProps): React.JSX.Element {
  return (
    <nav className="bottom-nav" aria-label="Primary">
      {items.map((item) => {
        const Icon = item.icon;
        return (
          <button
            key={item.id}
            type="button"
            className={`bottom-nav-button${view === item.id ? " is-active" : ""}`}
            onClick={() => onChange(item.id)}
            aria-label={item.label}
            aria-current={view === item.id ? "page" : undefined}
          >
            <Icon size={19} strokeWidth={1.8} />
            <span>{item.label}</span>
          </button>
        );
      })}
      {onOpenPalette ? (
        <button
          type="button"
          className="bottom-nav-button"
          onClick={onOpenPalette}
          aria-label="Command palette"
        >
          <Search size={19} strokeWidth={1.8} />
          <span>⌘K</span>
        </button>
      ) : null}
    </nav>
  );
}
