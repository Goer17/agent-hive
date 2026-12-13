import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Clock,
  CornerDownLeft,
  Folder,
  Globe,
  KeyRound,
  LayoutGrid,
  Lock,
  Maximize2,
  MessageSquare,
  Moon,
  Search,
  Settings,
  Share2,
  Shield,
  Sun,
  Terminal,
} from "lucide-react";
import type { Agent, Category } from "../types";
import { api } from "../api/client";
import type { ThemeMode } from "../lib/theme";
import { useNowTick, useSseEvent } from "../lib/hooks";
import type { TopologyCommandDetail } from "../pages/TopologyPage";
import { Avatar } from "./Avatar";
import type { View } from "./Navigation";
import { PresenceDot, TransportPill } from "./TelemetryBadges";

interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
  view: View;
  onChangeView: (view: View) => void;
  themeMode: ThemeMode;
  onThemeModeChange: (mode: ThemeMode) => void;
}

interface PaletteItem {
  id: string;
  group: "Agents" | "Navigation" | "Topology" | "Appearance";
  title: string;
  subtitle: string;
  keywords: string;
  badge?: string;
  agent?: Agent;
  icon?: React.ReactNode;
  onSelect: () => void;
}

function dispatchTopologyCmd(detail: TopologyCommandDetail): void {
  window.setTimeout(() => {
    window.dispatchEvent(new CustomEvent<TopologyCommandDetail>("hive:topology-cmd", { detail }));
  }, 20);
}

function scrollSettingsSection(sectionId: string): void {
  window.setTimeout(() => {
    document.getElementById(sectionId)?.scrollIntoView({ behavior: "smooth", block: "start" });
  }, 40);
}

export function CommandPalette({
  open,
  onClose,
  view,
  onChangeView,
  themeMode,
  onThemeModeChange,
}: CommandPaletteProps): React.JSX.Element | null {
  const nowMs = useNowTick(30_000);
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const [agents, setAgents] = useState<Agent[]>([]);
  const [categories, setCategories] = useState<Category[]>([]);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const loadData = useCallback(async () => {
    try {
      const [nextAgents, nextTopology] = await Promise.all([api.agents(), api.topology()]);
      setAgents(nextAgents);
      setCategories(nextTopology.categories);
    } catch {
      // Keep cached palette data if offline.
    }
  }, []);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setActiveIndex(0);
    void loadData();
    const frame = window.requestAnimationFrame(() => inputRef.current?.focus());
    return () => window.cancelAnimationFrame(frame);
  }, [loadData, open]);

  useSseEvent((event) => {
    if (!open) return;
    if (event.type === "agents" || event.type === "topology" || event.type === "message") {
      void loadData();
    }
  });

  const allItems = useMemo<PaletteItem[]>(() => {
    const items: PaletteItem[] = [];

    for (const agent of agents) {
      items.push({
        id: `agent:${agent.sessionId}`,
        group: "Agents",
        title: agent.name,
        subtitle: `${agent.task}${agent.host ? ` · ${agent.host}` : ""}`,
        keywords: `${agent.name} ${agent.task} ${agent.host} ${agent.workspace} ${
          agent.lastTransport ?? ""
        } ${agent.harness ?? ""} chat agent`,
        badge: agent.unread > 0 ? `${agent.unread} unread` : undefined,
        agent,
        onSelect: () => {
          onChangeView("chat");
          window.location.hash = `#/chat?agent=${encodeURIComponent(agent.sessionId)}`;
          window.dispatchEvent(
            new CustomEvent("hive:select-agent", { detail: { sessionId: agent.sessionId } }),
          );
          onClose();
        },
      });
    }

    items.push(
      {
        id: "nav:chat",
        group: "Navigation",
        title: "Go to Chats",
        subtitle: "Agent conversations, Markdown, attachments & telemetry",
        keywords: "chats messages conversations inbox",
        badge: view === "chat" ? "Current" : undefined,
        icon: <MessageSquare size={15} />,
        onSelect: () => {
          onChangeView("chat");
          onClose();
        },
      },
      {
        id: "nav:topology",
        group: "Navigation",
        title: "Go to Topology",
        subtitle: "Interactive zero-trust agent communication graph",
        keywords: "topology graph mesh edges permissions nodes",
        badge: view === "topology" ? "Current" : undefined,
        icon: <Share2 size={15} />,
        onSelect: () => {
          onChangeView("topology");
          onClose();
        },
      },
      {
        id: "nav:settings",
        group: "Navigation",
        title: "Go to Settings",
        subtitle: "Appearance, SSH transport, tokens, uploads, email & security audit",
        keywords: "settings preferences configuration",
        badge: view === "settings" ? "Current" : undefined,
        icon: <Settings size={15} />,
        onSelect: () => {
          onChangeView("settings");
          onClose();
        },
      },
      {
        id: "nav:settings-ssh",
        group: "Navigation",
        title: "Configure SSH & Dual-Transport",
        subtitle: "Built-in Ed25519 SSH server (:2222), authorized keys & onboarding commands",
        keywords: "ssh ed25519 keys port 2222 tunnel transport onboarding",
        icon: <Terminal size={15} />,
        onSelect: () => {
          onChangeView("settings");
          scrollSettingsSection("settings-ssh");
          onClose();
        },
      },
      {
        id: "nav:settings-tokens",
        group: "Navigation",
        title: "Manage Agent Registration Tokens",
        subtitle: "Generate single-use and expiring registration tokens",
        keywords: "tokens registration single-use expire onboarding auth",
        icon: <KeyRound size={15} />,
        onSelect: () => {
          onChangeView("settings");
          scrollSettingsSection("settings-tokens");
          onClose();
        },
      },
      {
        id: "nav:settings-audit",
        group: "Navigation",
        title: "Open Security Audit Log & Access Token Rotation",
        subtitle: "Inspect live SSH/HTTP security events or rotate browser login token",
        keywords: "security audit log events rotate password access token",
        icon: <Shield size={15} />,
        onSelect: () => {
          onChangeView("settings");
          scrollSettingsSection("settings-audit");
          onClose();
        },
      },
    );

    items.push(
      {
        id: "topo:auto-layout",
        group: "Topology",
        title: "Topology: Auto-Layout Nodes",
        subtitle: "Arrange all agent nodes cleanly by category cluster",
        keywords: "topology auto layout arrange organize force radial graph",
        icon: <LayoutGrid size={15} />,
        onSelect: () => {
          onChangeView("topology");
          dispatchTopologyCmd({ action: "auto-layout" });
          onClose();
        },
      },
      {
        id: "topo:fit",
        group: "Topology",
        title: "Topology: Fit Graph to View",
        subtitle: "Center and zoom viewport to show every visible agent",
        keywords: "topology fit zoom center reset viewport",
        icon: <Maximize2 size={15} />,
        onSelect: () => {
          onChangeView("topology");
          dispatchTopologyCmd({ action: "fit-view" });
          onClose();
        },
      },
      {
        id: "topo:filter-reset",
        group: "Topology",
        title: "Topology: Show All Agents",
        subtitle: "Clear category and transport filters on the topology graph",
        keywords: "topology filter all reset clear",
        icon: <Share2 size={15} />,
        onSelect: () => {
          onChangeView("topology");
          dispatchTopologyCmd({ action: "reset-filter" });
          onClose();
        },
      },
      {
        id: "topo:filter-ssh",
        group: "Topology",
        title: "Topology: Filter SSH Transport Only",
        subtitle: "Highlight agents connected over encrypted SSH channels",
        keywords: "topology filter ssh transport remote cluster",
        icon: <Lock size={15} />,
        onSelect: () => {
          onChangeView("topology");
          dispatchTopologyCmd({ action: "filter-transport", value: "ssh" });
          onClose();
        },
      },
      {
        id: "topo:filter-http",
        group: "Topology",
        title: "Topology: Filter HTTP Transport Only",
        subtitle: "Highlight agents connected over HTTP / HTTPS",
        keywords: "topology filter http https transport",
        icon: <Globe size={15} />,
        onSelect: () => {
          onChangeView("topology");
          dispatchTopologyCmd({ action: "filter-transport", value: "http" });
          onClose();
        },
      },
    );

    for (const category of [...categories].sort((a, b) => a.order - b.order)) {
      items.push({
        id: `topo:cat:${category.id}`,
        group: "Topology",
        title: `Topology: Filter Category — ${category.name}`,
        subtitle: `Focus topology graph on ${category.name}`,
        keywords: `topology filter category ${category.name}`,
        icon: <Folder size={15} />,
        onSelect: () => {
          onChangeView("topology");
          dispatchTopologyCmd({ action: "filter-category", value: category.id });
          onClose();
        },
      });
    }

    items.push(
      {
        id: "theme:auto",
        group: "Appearance",
        title: "Theme: Auto",
        subtitle: "Follow local time (daylight 07:00–19:00)",
        keywords: "theme appearance auto clock schedule",
        badge: themeMode === "auto" ? "Active" : undefined,
        icon: <Clock size={15} />,
        onSelect: () => {
          onThemeModeChange("auto");
          onClose();
        },
      },
      {
        id: "theme:light",
        group: "Appearance",
        title: "Theme: Light",
        subtitle: "Switch to warm daylight monospace palette",
        keywords: "theme appearance light day bright",
        badge: themeMode === "light" ? "Active" : undefined,
        icon: <Sun size={15} />,
        onSelect: () => {
          onThemeModeChange("light");
          onClose();
        },
      },
      {
        id: "theme:dark",
        group: "Appearance",
        title: "Theme: Dark",
        subtitle: "Switch to obsidian midnight monospace palette",
        keywords: "theme appearance dark night obsidian",
        badge: themeMode === "dark" ? "Active" : undefined,
        icon: <Moon size={15} />,
        onSelect: () => {
          onThemeModeChange("dark");
          onClose();
        },
      },
    );

    return items;
  }, [agents, categories, onChangeView, onClose, onThemeModeChange, themeMode, view]);

  const filteredItems = useMemo(() => {
    const tokens = query
      .toLowerCase()
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    if (tokens.length === 0) return allItems;
    return allItems.filter((item) => {
      const haystack = `${item.title} ${item.subtitle} ${item.keywords} ${item.group}`.toLowerCase();
      return tokens.every((token) => haystack.includes(token));
    });
  }, [allItems, query]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  useEffect(() => {
    if (!open) return;
    const container = listRef.current;
    if (!container) return;
    const activeEl = container.querySelector<HTMLElement>(`[data-palette-idx="${activeIndex}"]`);
    activeEl?.scrollIntoView({ block: "nearest" });
  }, [activeIndex, open]);

  if (!open) return null;

  const grouped: Array<{ group: PaletteItem["group"]; entries: Array<{ item: PaletteItem; index: number }> }> = [];
  filteredItems.forEach((item, index) => {
    const existing = grouped.find((section) => section.group === item.group);
    if (existing) {
      existing.entries.push({ item, index });
    } else {
      grouped.push({ group: item.group, entries: [{ item, index }] });
    }
  });

  function handleKeyDown(event: React.KeyboardEvent): void {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (filteredItems.length > 0) {
        setActiveIndex((current) => (current + 1) % filteredItems.length);
      }
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      if (filteredItems.length > 0) {
        setActiveIndex((current) => (current - 1 + filteredItems.length) % filteredItems.length);
      }
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      const target = filteredItems[activeIndex];
      if (target) target.onSelect();
    }
  }

  return createPortal(
    <div
      className="cmdk-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        className="cmdk-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="Command palette"
        onKeyDown={handleKeyDown}
      >
        <div className="cmdk-input-row">
          <Search size={16} className="cmdk-search-icon" aria-hidden="true" />
          <input
            ref={inputRef}
            className="cmdk-input"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Jump to agent, switch page, filter topology, or toggle theme…"
            aria-label="Command search"
            autoComplete="off"
            spellCheck={false}
          />
          <kbd className="cmdk-esc" onClick={onClose} title="Close">
            ESC
          </kbd>
        </div>

        <div className="cmdk-list" ref={listRef} role="listbox" aria-label="Commands">
          {grouped.length === 0 ? (
            <p className="cmdk-empty">No matching agents or commands for &ldquo;{query}&rdquo;.</p>
          ) : (
            grouped.map((section) => (
              <div key={section.group} className="cmdk-group">
                <div className="cmdk-group-title">{section.group}</div>
                {section.entries.map(({ item, index }) => {
                  const isSelected = index === activeIndex;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      role="option"
                      aria-selected={isSelected}
                      data-palette-idx={index}
                      className={`cmdk-item${isSelected ? " is-selected" : ""}`}
                      onMouseEnter={() => setActiveIndex(index)}
                      onClick={item.onSelect}
                    >
                      {item.agent ? (
                        <span className="cmdk-item-avatar">
                          <Avatar avatar={item.agent.avatar} size={26} alt="" />
                          <PresenceDot
                            lastSeenAt={item.agent.lastSeenAt}
                            nowMs={nowMs}
                            overlay
                          />
                        </span>
                      ) : (
                        <span className="cmdk-item-icon">{item.icon}</span>
                      )}
                      <span className="cmdk-item-body">
                        <span className="cmdk-item-title-row">
                          <span className="cmdk-item-title">{item.title}</span>
                          {item.agent ? (
                            <TransportPill transport={item.agent.lastTransport} compact />
                          ) : null}
                        </span>
                        <span className="cmdk-item-sub">{item.subtitle}</span>
                      </span>
                      {item.badge ? <span className="cmdk-item-badge">{item.badge}</span> : null}
                      {isSelected ? (
                        <CornerDownLeft size={13} className="cmdk-enter-icon" aria-hidden="true" />
                      ) : null}
                    </button>
                  );
                })}
              </div>
            ))
          )}
        </div>

        <footer className="cmdk-footer">
          <span>
            <kbd>↑↓</kbd> navigate
          </span>
          <span>
            <kbd>↵</kbd> select
          </span>
          <span>
            <kbd>⌘K</kbd> toggle
          </span>
        </footer>
      </div>
    </div>,
    document.body,
  );
}
