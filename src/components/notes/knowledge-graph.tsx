
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  forceCenter,
  forceCollide,
  forceLink,
  forceManyBody,
  forceSimulation,
  type Simulation,
  type SimulationLinkDatum,
  type SimulationNodeDatum,
} from 'd3-force';
import {
  Eye,
  EyeOff,
  Ghost,
  Loader2,
  Maximize2,
  Minus,
  Plus,
  RefreshCw,
  Waypoints,
} from 'lucide-react';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { useNotesStore } from '@/store/notes-store';
import { cn } from '@/lib/utils';
import { toast } from '@/lib/toast';
import { graphData } from '@/lib/tauri-api';

// ── Types ────────────────────────────────────────────────────────────────────

interface GraphNode extends SimulationNodeDatum {
  id: string;
  title: string;
  folderId: string | null;
  accentColor: string | null;
  isFavorite: boolean;
  wordCount: number;
  degree: number;
  color: string;
  /** Ghost = mentioned via [[link]] but the note doesn't exist yet. */
  ghost?: boolean;
}

interface GraphLink extends SimulationLinkDatum<GraphNode> {
  source: string | GraphNode;
  target: string | GraphNode;
}

interface GraphApiNode {
  id: string;
  title: string;
  folderId: string | null;
  accentColor: string | null;
  isFavorite: boolean;
  wordCount: number;
  degree: number;
}

interface GraphApiGhost {
  id: string;
  title: string;
  degree: number;
}

interface ViewState {
  k: number;
  x: number;
  y: number;
}

const DEFAULT_NODE_COLOR = '#94A3B8'; // neutral gray for unlinked notes
const VIEW_W = 800;
const VIEW_H = 560;
const ZOOM_MIN = 0.35;
const ZOOM_MAX = 3;
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

function nodeRadius(n: GraphNode): number {
  if (n.ghost) return 8;
  return 7 + Math.min(15, Math.sqrt(n.degree) * 6);
}

function isLinkActive(
  l: GraphLink
): l is GraphLink & { source: GraphNode; target: GraphNode } {
  return typeof l.source === 'object' && typeof l.target === 'object';
}

// ── Component ────────────────────────────────────────────────────────────────

export function KnowledgeGraph() {
  const showGraph = useNotesStore((s) => s.showGraph);
  const setShowGraph = useNotesStore((s) => s.setShowGraph);
  const openNoteById = useNotesStore((s) => s.openNoteById);
  const openNoteByTitle = useNotesStore((s) => s.openNoteByTitle);
  const folders = useNotesStore((s) => s.folders);
  const selectedNoteId = useNotesStore((s) => s.selectedNoteId);

  const [loading, setLoading] = useState(false);
  const [data, setData] = useState<{ nodes: GraphNode[]; links: GraphLink[]; ghostCount: number } | null>(null);
  const [, setTick] = useState(0);
  const [viewTick, setViewTick] = useState(0);
  const [hoverId, setHoverId] = useState<string | null>(null);
  const [tip, setTip] = useState<{ x: number; y: number } | null>(null);
  const [showOrphans, setShowOrphans] = useState(true);

  const simRef = useRef<Simulation<GraphNode, GraphLink> | null>(null);
  const nodesRef = useRef<GraphNode[]>([]);
  const linksRef = useRef<GraphLink[]>([]);
  const dragRef = useRef<{ id: string; dx: number; dy: number; moved: boolean } | null>(null);
  const panRef = useRef<{ px: number; py: number; moved: boolean } | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<ViewState>({ k: 1, x: 0, y: 0 });
  const posCacheRef = useRef<Map<string, [number, number]>>(new Map());
  const hoverIdRef = useRef<string | null>(null);
  hoverIdRef.current = hoverId;

  // ── Data fetching ──
  const fetchGraph = useCallback(async () => {
    setLoading(true);
    try {
      const json = await graphData();
      const folderColors = new Map<string, string>(
        (json.folders ?? []).map((f: { id: string; color: string }) => [f.id, f.color])
      );
      const nodes: GraphNode[] = (json.nodes as GraphApiNode[]).map((n) => ({
        ...n,
        color: n.accentColor ?? folderColors.get(n.folderId ?? '') ?? DEFAULT_NODE_COLOR,
      }));
      // Ghost nodes — mentioned via [[link]] but not created yet
      const ghostNodes: GraphNode[] = (json.ghosts as GraphApiGhost[]).map((g) => ({
        id: g.id,
        title: g.title,
        folderId: null,
        accentColor: null,
        isFavorite: false,
        wordCount: 0,
        degree: g.degree,
        color: 'var(--muted-foreground)',
        ghost: true,
      }));
      const links: GraphLink[] = (json.edges as { source: string; target: string }[]).map(
        (e) => ({ source: e.source, target: e.target })
      );
      viewRef.current = { k: 1, x: 0, y: 0 };
      setViewTick((t) => t + 1);
      setData({ nodes: [...nodes, ...ghostNodes], links, ghostCount: ghostNodes.length });
    } catch (error) {
      console.error('Failed to fetch graph:', error);
      toast.error('Failed to load knowledge graph');
    } finally {
      setLoading(false);
    }
  }, []);

  // Fetch when the dialog opens
  useEffect(() => {
    if (showGraph) {
      fetchGraph();
    } else {
      setData(null);
      setHoverId(null);
      setTip(null);
    }
  }, [showGraph, fetchGraph]);

  // ── Visible data (orphan toggle) ──
  const visible = useMemo(() => {
    if (!data) return null;
    const nodes = data.nodes.filter((n) => n.ghost || showOrphans || n.degree > 0);
    return { nodes, links: data.links };
  }, [data, showOrphans]);

  // ── Force simulation ──
  useEffect(() => {
    if (!showGraph || !visible) return;

    const nodes: GraphNode[] = visible.nodes.map((n) => ({ ...n }));
    const links: GraphLink[] = visible.links.map((l) => ({ ...l }));
    nodesRef.current = nodes;
    linksRef.current = links;

    // Restore previous positions so re-layouts (filter toggles, re-opens)
    // stay stable instead of exploding from the center again
    const cache = posCacheRef.current;
    let hadPositions = false;
    for (const n of nodes) {
      const cached = cache.get(n.id);
      if (cached) {
        n.x = cached[0];
        n.y = cached[1];
        hadPositions = true;
      }
    }

    const sim = forceSimulation<GraphNode, GraphLink>(nodes)
      .force(
        'link',
        forceLink<GraphNode, GraphLink>(links).id((d) => d.id).distance(110).strength(0.4)
      )
      .force('charge', forceManyBody().strength(-260))
      .force('center', forceCenter(0, 0))
      .force(
        'collide',
        forceCollide<GraphNode>().radius((d) => nodeRadius(d) + 10)
      );

    sim.alpha(hadPositions ? 0.45 : 1);
    sim.on('tick', () => {
      for (const n of nodes) {
        if (n.x != null && n.y != null) cache.set(n.id, [n.x, n.y]);
      }
      setTick((t) => (t + 1) % 100000);
    });
    simRef.current = sim;

    return () => {
      sim.stop();
      sim.on('tick', null);
      simRef.current = null;
    };
  }, [visible, showGraph]);

  // ── View helpers (zoom / pan / fit) ──
  const svgPoint = useCallback((clientX: number, clientY: number) => {
    const svg = svgRef.current;
    if (!svg) return null;
    const rect = svg.getBoundingClientRect();
    const vb = svg.viewBox.baseVal;
    if (!vb || vb.width === 0) return null;
    const scale = Math.min(rect.width / vb.width, rect.height / vb.height);
    const offsetX = (rect.width - vb.width * scale) / 2;
    const offsetY = (rect.height - vb.height * scale) / 2;
    return {
      x: (clientX - rect.left - offsetX) / scale,
      y: (clientY - rect.top - offsetY) / scale,
    };
  }, []);

  const applyView = useCallback((next: ViewState) => {
    viewRef.current = next;
    setViewTick((t) => t + 1);
  }, []);

  const fitView = useCallback(() => {
    const nodes = nodesRef.current;
    if (nodes.length === 0) return;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const n of nodes) {
      if (n.x == null || n.y == null) continue;
      minX = Math.min(minX, n.x);
      maxX = Math.max(maxX, n.x);
      minY = Math.min(minY, n.y);
      maxY = Math.max(maxY, n.y);
    }
    if (minX === Infinity) return;
    const pad = 70;
    const w = maxX - minX + pad * 2;
    const h = maxY - minY + pad * 2;
    const k = clamp(Math.min(VIEW_W / w, VIEW_H / h), ZOOM_MIN, 2);
    applyView({
      k,
      x: -((minX + maxX) / 2) * k,
      y: -((minY + maxY) / 2) * k,
    });
  }, [applyView]);

  // Zoom keeping the point under the cursor anchored
  const zoomAtPoint = useCallback(
    (point: { x: number; y: number }, factor: number) => {
      const v = viewRef.current;
      const kNext = clamp(v.k * factor, ZOOM_MIN, ZOOM_MAX);
      const wx = (point.x - (VIEW_W / 2 + v.x)) / v.k;
      const wy = (point.y - (VIEW_H / 2 + v.y)) / v.k;
      applyView({
        k: kNext,
        x: point.x - VIEW_W / 2 - wx * kNext,
        y: point.y - VIEW_H / 2 - wy * kNext,
      });
    },
    [applyView]
  );

  // Auto-fit once the simulation has roughly settled
  useEffect(() => {
    if (!showGraph || !data) return;
    const timer = setTimeout(() => {
      if (nodesRef.current.length > 0) fitView();
    }, 1300);
    return () => clearTimeout(timer);
  }, [data, showGraph, fitView]);

  // Wheel zoom — native non-passive listener so preventDefault works
  useEffect(() => {
    const svg = svgRef.current;
    if (!showGraph || !visible || !svg) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const point = svgPoint(e.clientX, e.clientY);
      if (!point) return;
      zoomAtPoint(point, Math.exp(-e.deltaY * 0.0016));
    };
    svg.addEventListener('wheel', onWheel, { passive: false });
    return () => svg.removeEventListener('wheel', onWheel);
  }, [showGraph, visible, svgPoint, zoomAtPoint]);

  const zoomBy = useCallback(
    (factor: number) => {
      zoomAtPoint({ x: VIEW_W / 2, y: VIEW_H / 2 }, factor);
    },
    [zoomAtPoint]
  );

  // ── Hover neighborhood ──
  const neighborIds = useMemo(() => {
    if (!hoverId) return null;
    const set = new Set<string>([hoverId]);
    for (const l of linksRef.current) {
      if (!isLinkActive(l)) continue;
      if (l.source.id === hoverId) set.add(l.target.id);
      if (l.target.id === hoverId) set.add(l.source.id);
    }
    return set;
  }, [hoverId]);

  const nodes = nodesRef.current;
  const links = linksRef.current;

  const showAllLabels = nodes.length > 0 && nodes.length <= 40;
  const realCount = nodes.filter((n) => !n.ghost).length;
  const folderLegend = useMemo(() => {
    if (!showGraph || nodes.length === 0) return [];
    const usedIds = new Set(
      nodes
        .filter((n) => n.folderId && !n.accentColor)
        .map((n) => n.folderId as string)
    );
    return folders
      .filter((f) => usedIds.has(f.id))
      .map((f) => ({ id: f.id, name: f.name, color: f.color }))
      .slice(0, 6);
  }, [showGraph, folders, nodes.length]);

  // ── Pointer handlers ──
  const handleNodePointerDown = useCallback(
    (e: React.PointerEvent, node: GraphNode) => {
      e.stopPropagation();
      const p = svgPoint(e.clientX, e.clientY);
      if (!p) return;
      dragRef.current = {
        id: node.id,
        dx: p.x - (node.x ?? 0),
        dy: p.y - (node.y ?? 0),
        moved: false,
      };
      simRef.current?.alphaTarget(0.25).restart();
    },
    [svgPoint]
  );

  const handleSvgPointerDown = useCallback(
    (e: React.PointerEvent) => {
      // Background pan (node handler stops propagation, so reaching here
      // means the pointer went down on empty space or an edge)
      const p = svgPoint(e.clientX, e.clientY);
      if (!p) return;
      panRef.current = { px: p.x, py: p.y, moved: false };
    },
    [svgPoint]
  );

  const handleSvgPointerMove = useCallback(
    (e: React.PointerEvent) => {
      // Tooltip follows the cursor while hovering a node
      if (hoverIdRef.current && containerRef.current) {
        const rect = containerRef.current.getBoundingClientRect();
        setTip({ x: e.clientX - rect.left, y: e.clientY - rect.top });
      }

      const p = svgPoint(e.clientX, e.clientY);
      if (!p) return;

      const pan = panRef.current;
      if (pan) {
        applyView({
          ...viewRef.current,
          x: viewRef.current.x + (p.x - pan.px),
          y: viewRef.current.y + (p.y - pan.py),
        });
        pan.px = p.x;
        pan.py = p.y;
        pan.moved = true;
        return;
      }

      const drag = dragRef.current;
      if (!drag) return;
      const node = nodesRef.current.find((n) => n.id === drag.id);
      if (!node) return;
      node.fx = p.x - drag.dx;
      node.fy = p.y - drag.dy;
      drag.moved = true;
    },
    [svgPoint, applyView]
  );

  const handleSvgPointerUp = useCallback(() => {
    // End background pan
    if (panRef.current) {
      panRef.current = null;
      return;
    }

    const drag = dragRef.current;
    if (!drag) return;
    const node = nodesRef.current.find((n) => n.id === drag.id);
    if (node) {
      node.fx = null;
      node.fy = null;
    }
    dragRef.current = null;
    simRef.current?.alphaTarget(0);

    // Treat as a click if the pointer barely moved — open the note
    if (!drag.moved && node) {
      if (node.ghost) {
        const title = node.title;
        setShowGraph(false);
        openNoteByTitle(title).then((opened) => {
          toast.success(`Created "${opened?.title ?? title}"`);
        });
      } else {
        setShowGraph(false);
        openNoteById(node.id).then(() => {
          toast.success(`Opened "${node.title}"`);
        });
      }
    }
  }, [openNoteById, openNoteByTitle, setShowGraph]);

  const handleSvgPointerLeave = useCallback(() => {
    panRef.current = null;
    dragRef.current = null;
    setTip(null);
    setHoverId((h) => (h !== null ? null : h));
  }, []);

  // Hovered node for tooltip content
  const hoveredNode = hoverId ? nodes.find((n) => n.id === hoverId) : null;

  // ── Render ──
  const view = viewRef.current;

  return (
    <Dialog open={showGraph} onOpenChange={setShowGraph}>
      <DialogContent className="w-full sm:max-w-3xl lg:max-w-4xl p-0 overflow-hidden">
        <DialogHeader className="px-5 pt-5 pb-3">
          <DialogTitle className="flex items-center gap-2">
            <Waypoints className="h-4.5 w-4.5 text-primary" />
            Knowledge Graph
            {!loading && data && (
              <span className="ml-2 text-xs font-normal text-muted-foreground">
                {realCount} {realCount === 1 ? 'note' : 'notes'} ·{' '}
                {links.length} {links.length === 1 ? 'link' : 'links'}
                {data.ghostCount > 0 && (
                  <span className="text-amber-600 dark:text-amber-400">
                    {' '}
                    · {data.ghostCount} missing
                  </span>
                )}
              </span>
            )}
            <Button
              variant="ghost"
              size="icon"
              className="h-7 w-7 ml-auto"
              onClick={fetchGraph}
              disabled={loading}
              title="Refresh graph"
            >
              <RefreshCw className={cn('h-3.5 w-3.5', loading && 'animate-spin')} />
            </Button>
          </DialogTitle>
          <DialogDescription>
            Notes are connected when they mention each other with [[wiki links]].
            Scroll to zoom, drag empty space to pan, double-click to fit.
            Dashed nodes are links to notes that don&apos;t exist yet — click one to create it.
          </DialogDescription>
        </DialogHeader>

        <div ref={containerRef} className="relative h-[420px] sm:h-[480px] border-y bg-muted/20">
          {loading && !data && (
            <div className="absolute inset-0 flex flex-col items-center justify-center gap-3">
              <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
              <span className="text-sm text-muted-foreground">Building graph…</span>
            </div>
          )}

          {!loading && data && data.nodes.length === 0 && (
            <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 text-center px-6">
              <Waypoints className="h-10 w-10 text-muted-foreground/50" />
              <p className="text-sm font-medium">No notes yet</p>
              <p className="text-xs text-muted-foreground max-w-xs">
                Create notes and mention other notes with <code className="bg-muted px-1 rounded">[[Note Title]]</code>{' '}
                to see your knowledge graph come alive.
              </p>
            </div>
          )}

          {visible && visible.nodes.length > 0 && (
            <>
              <svg
                ref={svgRef}
                viewBox={`0 0 ${VIEW_W} ${VIEW_H}`}
                className="w-full h-full touch-none select-none cursor-grab active:cursor-grabbing"
                onPointerDown={handleSvgPointerDown}
                onPointerMove={handleSvgPointerMove}
                onPointerUp={handleSvgPointerUp}
                onPointerLeave={handleSvgPointerLeave}
                onDoubleClick={fitView}
                role="img"
                aria-label="Knowledge graph of note connections"
              >
                <g
                  transform={`translate(${VIEW_W / 2 + view.x}, ${VIEW_H / 2 + view.y}) scale(${view.k})`}
                >
                  {/* Edges */}
                  {links.map((l, i) => {
                    if (!isLinkActive(l)) return null;
                    const active =
                      hoverId !== null &&
                      (l.source.id === hoverId || l.target.id === hoverId);
                    const dimmed = hoverId !== null && !active;
                    const toGhost =
                      (typeof l.target === 'object' && l.target.ghost) ||
                      (typeof l.source === 'object' && l.source.ghost);
                    return (
                      <line
                        key={i}
                        x1={l.source.x}
                        y1={l.source.y}
                        x2={l.target.x}
                        y2={l.target.y}
                        stroke={active ? 'var(--primary)' : 'currentColor'}
                        className={cn(
                          active ? 'stroke-[1.8]' : 'stroke-[1]',
                          dimmed ? 'opacity-15' : 'opacity-40',
                          'text-muted-foreground'
                        )}
                        strokeDasharray={toGhost && !active ? '4 4' : undefined}
                      />
                    );
                  })}

                  {/* Nodes */}
                  {nodes.map((n) => {
                    const highlighted = neighborIds?.has(n.id) ?? false;
                    const dimmed = neighborIds !== null && !highlighted;
                    const isSelected = n.id === selectedNoteId;
                    const showLabel =
                      showAllLabels ||
                      n.id === hoverId ||
                      isSelected ||
                      (highlighted && n.id !== hoverId);
                    const r = nodeRadius(n);
                    return (
                      <g
                        key={n.id}
                        transform={`translate(${n.x ?? 0}, ${n.y ?? 0})`}
                        className={n.ghost ? 'cursor-pointer' : 'cursor-pointer'}
                        opacity={dimmed ? 0.25 : n.ghost ? 0.85 : 1}
                        onPointerDown={(e) => handleNodePointerDown(e, n)}
                        onPointerEnter={() => setHoverId(n.id)}
                        onPointerLeave={() => setHoverId((h) => (h === n.id ? null : h))}
                      >
                        <circle
                          r={r}
                          fill={n.ghost ? 'var(--muted)' : n.color}
                          stroke={
                            isSelected
                              ? 'var(--primary)'
                              : hoverId === n.id
                                ? 'var(--foreground)'
                                : n.ghost
                                  ? 'var(--muted-foreground)'
                                  : 'var(--background)'
                          }
                          strokeWidth={isSelected ? 2.5 : hoverId === n.id ? 2.5 : n.ghost ? 1.5 : 1.5}
                          strokeDasharray={n.ghost ? '4 3' : undefined}
                        />
                        {n.isFavorite && !n.ghost && (
                          <circle r={r + 3.5} fill="none" stroke="#F59E0B" strokeWidth={1.5} />
                        )}
                        {showLabel && (
                          <text
                            y={r + 13}
                            textAnchor="middle"
                            className={cn(
                              isSelected
                                ? 'fill-foreground font-semibold'
                                : n.ghost
                                  ? 'fill-muted-foreground italic'
                                  : 'fill-foreground select-none'
                            )}
                            style={{ fontSize: hoverId === n.id ? 12 : 10 }}
                            paintOrder="stroke"
                            stroke="var(--background)"
                            strokeWidth={3}
                          >
                            {n.title.length > 22 ? `${n.title.slice(0, 22)}…` : n.title}
                          </text>
                        )}
                      </g>
                    );
                  })}
                </g>
              </svg>

              {/* Zoom controls */}
              <div className="absolute right-3 top-3 flex flex-col gap-1">
                <Button
                  variant="outline"
                  size="icon"
                  className="h-7 w-7 bg-background/90 backdrop-blur"
                  onClick={() => zoomBy(1.3)}
                  title="Zoom in"
                >
                  <Plus className="h-3.5 w-3.5" />
                </Button>
                <Button
                  variant="outline"
                  size="icon"
                  className="h-7 w-7 bg-background/90 backdrop-blur"
                  onClick={() => zoomBy(1 / 1.3)}
                  title="Zoom out"
                >
                  <Minus className="h-3.5 w-3.5" />
                </Button>
                <Button
                  variant="outline"
                  size="icon"
                  className="h-7 w-7 bg-background/90 backdrop-blur"
                  onClick={fitView}
                  title="Fit view (double-click canvas)"
                >
                  <Maximize2 className="h-3.5 w-3.5" />
                </Button>
              </div>

              {/* Hover tooltip */}
              {tip && hoveredNode && (
                <div
                  className="pointer-events-none absolute z-20 max-w-[260px] -translate-x-1/2 -translate-y-[calc(100%+10px)] rounded-lg border bg-popover px-3 py-2 text-xs shadow-md"
                  style={{
                    left: clamp(tip.x, 90, (containerRef.current?.clientWidth ?? 400) - 90),
                    top: tip.y,
                  }}
                >
                  <div className="flex items-center gap-1.5 font-semibold">
                    {hoveredNode.isFavorite && !hoveredNode.ghost && (
                      <span className="h-2 w-2 rounded-full bg-amber-500" aria-hidden />
                    )}
                    <span className="truncate">{hoveredNode.title}</span>
                  </div>
                  <div className="mt-0.5 text-[11px] text-muted-foreground">
                    {hoveredNode.ghost ? (
                      <span className="text-amber-600 dark:text-amber-400">
                        Not created yet — click to create
                      </span>
                    ) : (
                      <>
                        {hoveredNode.degree} {hoveredNode.degree === 1 ? 'connection' : 'connections'}
                        {' · '}
                        {hoveredNode.wordCount} {hoveredNode.wordCount === 1 ? 'word' : 'words'}
                        {hoveredNode.folderId &&
                          ` · ${folders.find((f) => f.id === hoveredNode.folderId)?.name ?? ''}`}
                      </>
                    )}
                  </div>
                </div>
              )}
            </>
          )}
        </div>

        {/* Legend */}
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 px-5 py-3 text-[11px] text-muted-foreground">
          <button
            type="button"
            onClick={() => setShowOrphans((v) => !v)}
            className="flex items-center gap-1.5 rounded-md border px-1.5 py-0.5 transition-colors hover:bg-accent"
            title={showOrphans ? 'Hide notes with no connections' : 'Show notes with no connections'}
          >
            {showOrphans ? <Eye className="h-3 w-3" /> : <EyeOff className="h-3 w-3" />}
            {showOrphans ? 'Hide unlinked' : 'Show unlinked'}
          </button>
          {showOrphans && (
            <span className="flex items-center gap-1.5">
              <span className="h-2.5 w-2.5 rounded-full bg-[#94A3B8]" />
              Unlinked
            </span>
          )}
          {data && data.ghostCount > 0 && (
            <span className="flex items-center gap-1.5">
              <Ghost className="h-3 w-3 text-muted-foreground" />
              Missing note (dashed)
            </span>
          )}
          <span className="flex items-center gap-1.5">
            <span className="h-3.5 w-3.5 rounded-full border-2 border-[#F59E0B] bg-transparent" />
            Favorite
          </span>
          {folderLegend.map((f) => (
            <span key={f.id} className="flex items-center gap-1.5">
              <span className="h-2.5 w-2.5 rounded-full" style={{ backgroundColor: f.color }} />
              {f.name}
            </span>
          ))}
          <span className="ml-auto">
            Node size = connection count
          </span>
        </div>
      </DialogContent>
    </Dialog>
  );
}
