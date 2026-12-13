import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Folder,
  LayoutGrid,
  Loader2,
  Maximize2,
  Trash2,
  UsersRound,
  X,
} from "lucide-react";
import type {
  AgentTransport,
  Category,
  Topology,
  TopologyAgent,
  TopologyEdge,
} from "../types";
import { api, ApiError } from "../api/client";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { ContextMenu } from "../components/ContextMenu";
import { useMediaQuery, useSseEvent } from "../lib/hooks";
import { toast } from "../lib/toast";
import { ContactSidebar } from "./topology/ContactSidebar";
import { EdgeConversationPanel } from "./topology/EdgeConversationPanel";
import { GraphView } from "./topology/GraphView";

export interface TopologyCommandDetail {
  action: "filter-category" | "filter-transport" | "auto-layout" | "fit-view" | "reset-filter";
  value?: string;
}

function computeAutoLayout(
  agents: TopologyAgent[],
  edges: TopologyEdge[],
  categories: Category[],
): Record<string, { x: number; y: number }> {
  if (agents.length === 0) return {};

  const degree = new Map<string, number>();
  const adjacency = new Map<string, string[]>();
  for (const agent of agents) {
    degree.set(agent.sessionId, 0);
    adjacency.set(agent.sessionId, []);
  }
  for (const edge of edges) {
    if (degree.has(edge.a) && degree.has(edge.b)) {
      degree.set(edge.a, (degree.get(edge.a) ?? 0) + 1);
      degree.set(edge.b, (degree.get(edge.b) ?? 0) + 1);
      adjacency.get(edge.a)?.push(edge.b);
      adjacency.get(edge.b)?.push(edge.a);
    }
  }

  const orderedCategories = [...categories].sort((left, right) => left.order - right.order);
  const knownIds = new Set(orderedCategories.map((cat) => cat.id));

  const groups: Array<{ id: string; members: TopologyAgent[] }> = [];
  for (const category of orderedCategories) {
    const members = agents
      .filter((agent) =>
        category.id === "uncategorized"
          ? agent.categoryId === category.id || !knownIds.has(agent.categoryId)
          : agent.categoryId === category.id,
      )
      .sort((left, right) => {
        const diff = (degree.get(right.sessionId) ?? 0) - (degree.get(left.sessionId) ?? 0);
        return diff !== 0 ? diff : left.name.localeCompare(right.name);
      });
    if (members.length > 0) {
      groups.push({ id: category.id, members });
    }
  }

  if (groups.length === 0) {
    groups.push({
      id: "all",
      members: [...agents].sort((a, b) => a.name.localeCompare(b.name)),
    });
  }

  const targets: Record<string, { x: number; y: number }> = {};

  if (groups.length === 1) {
    const members = groups[0]?.members ?? [];
    const count = members.length;
    if (count === 1) {
      const only = members[0];
      if (only) targets[only.sessionId] = { x: 0, y: 0 };
    } else if (count === 2) {
      const first = members[0];
      const second = members[1];
      if (first) targets[first.sessionId] = { x: -155, y: 0 };
      if (second) targets[second.sessionId] = { x: 155, y: 0 };
    } else if (count <= 8) {
      const hub = members[0];
      const useCenterHub = count >= 5 && hub && (degree.get(hub.sessionId) ?? 0) >= 3;
      const ring = useCenterHub ? members.slice(1) : members;
      if (useCenterHub && hub) {
        targets[hub.sessionId] = { x: 0, y: 0 };
      }
      const radius = Math.max(175, ring.length * 40);
      ring.forEach((agent, index) => {
        const angle = -Math.PI / 2 + (index * 2 * Math.PI) / ring.length;
        targets[agent.sessionId] = {
          x: Math.cos(angle) * radius * 1.12,
          y: Math.sin(angle) * radius * 0.92,
        };
      });
    } else {
      const innerCount = Math.min(6, Math.ceil(count / 2.4));
      const inner = members.slice(0, innerCount);
      const outer = members.slice(innerCount);
      inner.forEach((agent, index) => {
        const angle = -Math.PI / 2 + (index * 2 * Math.PI) / inner.length;
        targets[agent.sessionId] = {
          x: Math.cos(angle) * 185,
          y: Math.sin(angle) * 165,
        };
      });
      const outerRadius = Math.max(335, outer.length * 32);
      outer.forEach((agent, index) => {
        const angle = -Math.PI / 2 + (index * 2 * Math.PI) / outer.length + 0.25;
        targets[agent.sessionId] = {
          x: Math.cos(angle) * outerRadius * 1.15,
          y: Math.sin(angle) * outerRadius * 0.88,
        };
      });
    }
  } else {
    const groupCount = groups.length;
    const centers: Array<{ x: number; y: number }> = [];
    if (groupCount === 2) {
      centers.push({ x: -245, y: 0 }, { x: 245, y: 0 });
    } else if (groupCount === 3) {
      centers.push({ x: -310, y: -25 }, { x: 0, y: 45 }, { x: 310, y: -25 });
    } else {
      const rx = Math.max(320, groupCount * 92);
      const ry = Math.max(205, groupCount * 58);
      for (let idx = 0; idx < groupCount; idx += 1) {
        const angle = -Math.PI / 2 + (idx * 2 * Math.PI) / groupCount;
        centers.push({
          x: Math.cos(angle) * rx,
          y: Math.sin(angle) * ry,
        });
      }
    }

    groups.forEach((group, groupIndex) => {
      const center = centers[groupIndex] ?? { x: 0, y: 0 };
      const members = group.members;
      const m = members.length;
      if (m === 1) {
        const only = members[0];
        if (only) targets[only.sessionId] = { ...center };
      } else if (m === 2) {
        const first = members[0];
        const second = members[1];
        if (first) targets[first.sessionId] = { x: center.x, y: center.y - 86 };
        if (second) targets[second.sessionId] = { x: center.x, y: center.y + 86 };
      } else if (m <= 5) {
        const radius = Math.max(108, m * 30);
        members.forEach((agent, idx) => {
          const angle = -Math.PI / 2 + (idx * 2 * Math.PI) / m;
          targets[agent.sessionId] = {
            x: center.x + Math.cos(angle) * radius,
            y: center.y + Math.sin(angle) * radius,
          };
        });
      } else {
        const cols = Math.ceil(Math.sqrt(m));
        const spacing = 152;
        members.forEach((agent, idx) => {
          const col = idx % cols;
          const row = Math.floor(idx / cols);
          const rows = Math.ceil(m / cols);
          targets[agent.sessionId] = {
            x: center.x + (col - (cols - 1) / 2) * spacing,
            y: center.y + (row - (rows - 1) / 2) * spacing,
          };
        });
      }
    });
  }

  // Gentle force-relaxation pass to prevent overlaps and pull connected peers slightly closer
  const current: Record<string, { x: number; y: number }> = {};
  for (const [id, point] of Object.entries(targets)) {
    current[id] = { ...point };
  }
  const ids = Object.keys(current);
  const minSpacing = 158;

  for (let step = 0; step < 36; step += 1) {
    for (let i = 0; i < ids.length; i += 1) {
      const idA = ids[i];
      if (!idA) continue;
      const pointA = current[idA];
      if (!pointA) continue;
      for (let j = i + 1; j < ids.length; j += 1) {
        const idB = ids[j];
        if (!idB) continue;
        const pointB = current[idB];
        if (!pointB) continue;
        let dx = pointB.x - pointA.x;
        let dy = pointB.y - pointA.y;
        let dist = Math.hypot(dx, dy);
        if (dist < 0.1) {
          const angle = ((i * 7 + j * 13) % 12) * (Math.PI / 6);
          dx = Math.cos(angle);
          dy = Math.sin(angle);
          dist = 1;
        }
        if (dist < minSpacing) {
          const push = ((minSpacing - dist) / dist) * 0.45;
          pointA.x -= dx * push;
          pointA.y -= dy * push;
          pointB.x += dx * push;
          pointB.y += dy * push;
        }
      }
    }

    for (const id of ids) {
      const pos = current[id];
      const anchor = targets[id];
      if (!pos || !anchor) continue;
      pos.x += (anchor.x - pos.x) * 0.08;
      pos.y += (anchor.y - pos.y) * 0.08;

      const neighbors = adjacency.get(id) ?? [];
      for (const peerId of neighbors) {
        const peer = current[peerId];
        if (!peer) continue;
        const dx = peer.x - pos.x;
        const dy = peer.y - pos.y;
        const dist = Math.hypot(dx, dy);
        if (dist > 280) {
          pos.x += dx * 0.012;
          pos.y += dy * 0.012;
        }
      }
    }
  }

  // Re-center around origin and round
  let sumX = 0;
  let sumY = 0;
  for (const id of ids) {
    const pos = current[id];
    if (!pos) continue;
    sumX += pos.x;
    sumY += pos.y;
  }
  const meanX = ids.length > 0 ? sumX / ids.length : 0;
  const meanY = ids.length > 0 ? sumY / ids.length : 0;

  const result: Record<string, { x: number; y: number }> = {};
  for (const id of ids) {
    const pos = current[id];
    if (!pos) continue;
    result[id] = {
      x: Math.round(pos.x - meanX),
      y: Math.round(pos.y - meanY),
    };
  }
  return result;
}

export function TopologyPage(): React.JSX.Element {
  const isMobile = useMediaQuery("(max-width: 820px)");
  const [topology, setTopology] = useState<Topology | null>(null);
  const [selectedEdgeId, setSelectedEdgeId] = useState<string | null>(null);
  const [edgeMenu, setEdgeMenu] = useState<{ edge: TopologyEdge; x: number; y: number } | null>(
    null,
  );
  const [moveMenu, setMoveMenu] = useState<{ agent: TopologyAgent; x: number; y: number } | null>(
    null,
  );
  const [confirmEdge, setConfirmEdge] = useState<TopologyEdge | null>(null);
  const [deleteCategory, setDeleteCategory] = useState<Category | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [contactsOpen, setContactsOpen] = useState(false);

  const [categoryFilter, setCategoryFilter] = useState<string>("all");
  const [transportFilter, setTransportFilter] = useState<"all" | AgentTransport>("all");
  const [fitNonce, setFitNonce] = useState(0);

  const topologyRef = useRef(topology);
  topologyRef.current = topology;

  const refresh = useCallback(async (reportError = false): Promise<void> => {
    try {
      setTopology(await api.topology());
    } catch (error) {
      if (reportError) {
        toast(error instanceof ApiError ? error.message : "Unable to load topology.");
      }
    }
  }, []);

  useEffect(() => {
    void refresh(true);
  }, [refresh]);

  useEffect(() => {
    if (!topology || !selectedEdgeId) return;
    if (!topology.edges.some((edge) => edge.id === selectedEdgeId)) {
      setSelectedEdgeId(null);
    }
  }, [selectedEdgeId, topology]);

  useEffect(() => {
    if (!topology || categoryFilter === "all") return;
    if (!topology.categories.some((category) => category.id === categoryFilter)) {
      setCategoryFilter("all");
    }
  }, [categoryFilter, topology]);

  useSseEvent((event) => {
    if (event.type === "topology" || event.type === "agents") {
      void refresh();
      return;
    }
    if (event.type === "message") {
      const agentIds = Array.isArray(event.data.agentIds)
        ? (event.data.agentIds as string[])
        : [];
      // Agent-to-agent conversations affect edge badges; user chats do not.
      if (agentIds.length === 2) void refresh();
    }
  });

  const persistPositions = useCallback(
    async (positions: Record<string, { x: number; y: number }>): Promise<void> => {
      setTopology((current) =>
        current
          ? {
              ...current,
              agents: current.agents.map((agent) => {
                const updated = positions[agent.sessionId];
                return updated ? { ...agent, graph: updated } : agent;
              }),
            }
          : current,
      );
      try {
        await api.updatePositions(positions);
      } catch (error) {
        toast(error instanceof ApiError ? error.message : "Unable to save graph position.");
        void refresh();
      }
    },
    [refresh],
  );

  const runAutoLayout = useCallback(() => {
    const current = topologyRef.current;
    if (!current || current.agents.length === 0) return;
    const nextPositions = computeAutoLayout(current.agents, current.edges, current.categories);
    void persistPositions(nextPositions);
    window.requestAnimationFrame(() => {
      setFitNonce((value) => value + 1);
    });
    toast("Topology arranged by category.", "success");
  }, [persistPositions]);

  useEffect(() => {
    const onCommand = (event: Event): void => {
      const detail = (event as CustomEvent<TopologyCommandDetail>).detail;
      if (!detail) return;
      if (detail.action === "filter-category") {
        setCategoryFilter(detail.value || "all");
        setFitNonce((value) => value + 1);
      } else if (detail.action === "filter-transport") {
        const next =
          detail.value === "ssh" || detail.value === "http" ? detail.value : "all";
        setTransportFilter(next);
        setFitNonce((value) => value + 1);
      } else if (detail.action === "reset-filter") {
        setCategoryFilter("all");
        setTransportFilter("all");
        setFitNonce((value) => value + 1);
      } else if (detail.action === "auto-layout") {
        runAutoLayout();
      } else if (detail.action === "fit-view") {
        setFitNonce((value) => value + 1);
      }
    };
    window.addEventListener("hive:topology-cmd", onCommand);
    return () => window.removeEventListener("hive:topology-cmd", onCommand);
  }, [runAutoLayout]);

  function handleEdgeRead(edgeId: string): void {
    setTopology((current) =>
      current
        ? {
            ...current,
            edges: current.edges.map((edge) =>
              edge.id === edgeId ? { ...edge, unreadCount: 0 } : edge,
            ),
          }
        : current,
    );
    void api.markEdgeRead(edgeId).catch(() => {
      // The badge clears locally; the next topology refresh reconciles.
    });
  }

  async function connect(first: string, second: string): Promise<boolean> {
    try {
      await api.createEdge(first, second);
      await refresh();
      return true;
    } catch (error) {
      toast(error instanceof ApiError ? error.message : "Unable to connect agents.");
      return false;
    }
  }

  async function createCategory(name: string): Promise<void> {
    try {
      await api.createCategory(name);
      await refresh();
    } catch (error) {
      toast(error instanceof ApiError ? error.message : "Unable to create category.");
      throw error;
    }
  }

  async function renameCategory(categoryId: string, name: string): Promise<void> {
    try {
      await api.renameCategory(categoryId, name);
      await refresh();
    } catch (error) {
      toast(error instanceof ApiError ? error.message : "Unable to rename category.");
      throw error;
    }
  }

  async function assignAgent(agentId: string, categoryId: string): Promise<void> {
    try {
      await api.updateAgent(agentId, { categoryId });
      await refresh();
      if (isMobile) setContactsOpen(false);
    } catch (error) {
      toast(error instanceof ApiError ? error.message : "Unable to move agent.");
    }
  }

  async function removeCategory(): Promise<void> {
    if (!deleteCategory) return;
    setDeleting(true);
    try {
      await api.deleteCategory(deleteCategory.id);
      setDeleteCategory(null);
      await refresh();
    } catch (error) {
      toast(error instanceof ApiError ? error.message : "Unable to delete category.");
    } finally {
      setDeleting(false);
    }
  }

  async function removeEdge(): Promise<void> {
    if (!confirmEdge) return;
    setDeleting(true);
    try {
      await api.deleteEdge(confirmEdge.id);
      setConfirmEdge(null);
      setSelectedEdgeId(null);
      await refresh();
      toast("Connection deleted.", "success");
    } catch (error) {
      toast(error instanceof ApiError ? error.message : "Unable to delete connection.");
    } finally {
      setDeleting(false);
    }
  }

  const filteredGraph = useMemo(() => {
    if (!topology) return { agents: [], edges: [] };
    const knownCategoryIds = new Set(topology.categories.map((cat) => cat.id));
    const agents = topology.agents.filter((agent) => {
      if (categoryFilter !== "all") {
        const matchesCat =
          categoryFilter === "uncategorized"
            ? agent.categoryId === "uncategorized" || !knownCategoryIds.has(agent.categoryId)
            : agent.categoryId === categoryFilter;
        if (!matchesCat) return false;
      }
      if (transportFilter !== "all" && agent.lastTransport !== transportFilter) {
        return false;
      }
      return true;
    });
    const visibleIds = new Set(agents.map((agent) => agent.sessionId));
    const edges = topology.edges.filter(
      (edge) => visibleIds.has(edge.a) && visibleIds.has(edge.b),
    );
    return { agents, edges };
  }, [categoryFilter, topology, transportFilter]);

  const selectedEdge = topology?.edges.find((edge) => edge.id === selectedEdgeId) ?? null;
  const hasFilter = categoryFilter !== "all" || transportFilter !== "all";
  const activeCategoryName =
    categoryFilter !== "all"
      ? topology?.categories.find((cat) => cat.id === categoryFilter)?.name ?? null
      : null;

  return (
    <div className="topology-page">
      {topology ? (
        <div className={`topology-sidebar-wrap${contactsOpen ? " is-open" : ""}`}>
          <button
            type="button"
            className="drawer-scrim"
            aria-label="Close contacts"
            onClick={() => setContactsOpen(false)}
          />
          <ContactSidebar
            agents={topology.agents}
            categories={topology.categories}
            activeCategoryId={categoryFilter}
            onSelectCategory={(id) => {
              setCategoryFilter(id);
              setFitNonce((value) => value + 1);
            }}
            onAssign={assignAgent}
            onCreate={createCategory}
            onRename={renameCategory}
            onDelete={setDeleteCategory}
            onMoveMenu={(agent, x, y) => setMoveMenu({ agent, x, y })}
            onClose={() => setContactsOpen(false)}
          />
        </div>
      ) : null}

      <section className="topology-canvas-panel">
        <div className="topology-mobile-bar">
          <button
            type="button"
            className="mobile-panel-button"
            onClick={() => setContactsOpen(true)}
          >
            <UsersRound size={16} />
            Contacts
          </button>
          <span className="topology-mobile-title">Topology</span>
        </div>

        {topology && topology.agents.length > 0 ? (
          <div className="topology-toolbar" role="toolbar" aria-label="Topology layout and filters">
            <button
              type="button"
              className="topology-tool-btn"
              onClick={runAutoLayout}
              title="Arrange nodes cleanly by category"
            >
              <LayoutGrid size={13} />
              <span>Auto-layout</span>
            </button>
            <button
              type="button"
              className="topology-tool-btn"
              onClick={() => setFitNonce((value) => value + 1)}
              title="Fit all visible nodes into viewport"
            >
              <Maximize2 size={13} />
              <span>Fit view</span>
            </button>
            <span className="topology-tool-sep" aria-hidden="true" />
            <div className="topology-filter-pills" role="group" aria-label="Filter transport">
              {(["all", "ssh", "http"] as const).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  className={`topology-filter-pill${transportFilter === mode ? " is-active" : ""}`}
                  aria-pressed={transportFilter === mode}
                  onClick={() => {
                    setTransportFilter(mode);
                    setFitNonce((value) => value + 1);
                  }}
                >
                  {mode === "all" ? "All" : mode.toUpperCase()}
                </button>
              ))}
            </div>
            {activeCategoryName ? (
              <button
                type="button"
                className="topology-active-cat"
                title="Clear category filter"
                onClick={() => {
                  setCategoryFilter("all");
                  setFitNonce((value) => value + 1);
                }}
              >
                <span>{activeCategoryName}</span>
                <X size={11} />
              </button>
            ) : null}
            {hasFilter ? (
              <span className="topology-filter-count">
                {filteredGraph.agents.length}/{topology.agents.length}
              </span>
            ) : null}
          </div>
        ) : null}

        {topology ? (
          <GraphView
            agents={filteredGraph.agents}
            edges={filteredGraph.edges}
            selectedEdgeId={selectedEdgeId}
            fitNonce={fitNonce}
            onAutoLayout={runAutoLayout}
            onConnect={connect}
            onEdgeClick={(edge) => setSelectedEdgeId(edge.id)}
            onEdgeMenu={(edge, x, y) => setEdgeMenu({ edge, x, y })}
            onPositionsChange={(positions) => void persistPositions(positions)}
          />
        ) : (
          <div className="topology-loading">
            <Loader2 size={20} className="spin" />
          </div>
        )}

        {selectedEdge ? (
          <EdgeConversationPanel
            edge={selectedEdge}
            agents={topology?.agents ?? []}
            onClose={() => setSelectedEdgeId(null)}
            onDeleteRequest={(edge) => setConfirmEdge(edge)}
            onRead={handleEdgeRead}
          />
        ) : null}
      </section>

      {edgeMenu ? (
        <ContextMenu
          x={edgeMenu.x}
          y={edgeMenu.y}
          onClose={() => setEdgeMenu(null)}
          items={[
            {
              label: "Delete",
              icon: <Trash2 size={14} />,
              danger: true,
              onSelect: () => setConfirmEdge(edgeMenu.edge),
            },
          ]}
        />
      ) : null}

      {moveMenu && topology ? (
        <ContextMenu
          x={moveMenu.x}
          y={moveMenu.y}
          onClose={() => setMoveMenu(null)}
          items={topology.categories.map((category) => ({
            label: category.name,
            icon: <Folder size={14} />,
            checked: moveMenu.agent.categoryId === category.id,
            onSelect: () => void assignAgent(moveMenu.agent.sessionId, category.id),
          }))}
        />
      ) : null}

      {confirmEdge ? (
        <ConfirmDialog
          title="Delete connection?"
          description="The connection will be removed and its conversation cleared."
          confirmLabel="Delete"
          busy={deleting}
          onConfirm={() => void removeEdge()}
          onCancel={() => setConfirmEdge(null)}
        />
      ) : null}

      {deleteCategory ? (
        <ConfirmDialog
          title="Delete category?"
          description={`${deleteCategory.name} will be removed. Its agents move to Uncategorized.`}
          confirmLabel="Delete"
          busy={deleting}
          onConfirm={() => void removeCategory()}
          onCancel={() => setDeleteCategory(null)}
        />
      ) : null}
    </div>
  );
}
