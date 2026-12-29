'use client';

/**
 * Canvas / mind-map view of a flow. Editable, in parity with the
 * list view for everything except the trigger / header / fallback
 * panels (those are list-only — they don't fit visually inside a
 * node graph and the user can switch to List for them).
 *
 * What this view does:
 *   - Renders every flow_node as a draggable tile, pan + zoom +
 *     minimap. Drag positions persist via the editor context
 *     (writing on dragStop, not every frame).
 *   - Renders edges between nodes, labeled per slot (button title,
 *     "true" / "false", list row title) so a branching flow reads
 *     as a real decision tree.
 *   - Click a node → side-sheet (centered dialog for Send template)
 *     opens with the same per-node form the list view uses, plus Duplicate /
 *     Delete. Drag from the trigger handle to set the first node.
 *   - Drag from a source handle on one node to a target handle on
 *     another → wires that slot's `next_node_key`. Per-slot handles
 *     for multi-outgoing types (condition, send_buttons, send_list)
 *     so the user picks which branch they're wiring.
 *   - Backspace / Delete on a selected node → removes it AND clears
 *     every inbound `next_node_key` reference (no dangling arrows).
 *   - Delete on a selected edge → clears just that slot.
 *   - "+ Add node" floating button drops a new node at the visible
 *     viewport center.
 *   - Runs dagre auto-layout once on mount for flows whose
 *     `position_x` / `position_y` are all zero (pre-canvas flows
 *     and brand-new flows) — otherwise everything would pile at
 *     the origin.
 *
 * The toggle in `flow-editor-shell.tsx` swaps this in for
 * `<FlowBuilder>` on the same page. Both views share the same
 * `BuilderState` via `useFlowEditor()` — toggling never resets
 * unsaved edits, and a drag here updates the same nodes array the
 * list view reads.
 */

import {
  buttonLabelFromHandle,
  buttonRoutesFromConfig,
} from "@/lib/flows/template-response-trigger";
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  applyEdgeChanges,
  applyNodeChanges,
  Background,
  BackgroundVariant,
  Controls,
  Handle,
  MiniMap,
  MarkerType,
  Panel,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  useUpdateNodeInternals,
  type Connection,
  type Edge as RfEdge,
  type EdgeChange,
  type Node as RfNode,
  type NodeChange,
  type NodeProps,
  type OnNodeDrag,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { Copy, Plus, Trash2, Zap } from 'lucide-react';

import { useTranslations } from 'next-intl';

import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet';
import {
  applyEdgeConnection,
  deriveCanvasEdges,
  outgoingSlots,
} from '@/lib/flows/edges';
import { autoLayout, shouldAutoLayout } from '@/lib/flows/layout';
import {
  NODE_META,
  NodeIconChip,
  groupNodeTypesByCategory,
  nodeColors,
  nodeColorsFor,
  nodeMetaFor,
  resolveNodeType,
  summarizeNode,
  type BuilderNode,
  type NodeType,
} from './shared';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { useFlowEditor } from './flow-editor-state';
import { reconcileCanvasNodes } from './canvas-node-state';
import { NodeConfigForm } from './forms/node-config-form';
import { useCustomFields } from './forms/fields';
import { useAccountPipelines } from './forms/use-account-pipelines';
import {
  renderPreviewBody,
  useApprovedTemplates,
} from '@/components/shared/send-template-fields';
import { NodeKeyField } from './node-key-field';
import {
  TRIGGER_NODE_ID,
  TriggerPanel,
  summarizeTrigger,
  triggerOutgoingSlots,
} from './trigger-panel';
import {
  FLOW_TRIGGER_LABELS,
  shipmentRoutesFromConfig,
  shipmentStatusFromHandle,
} from '@/lib/flows/trigger-types';
import type { CustomField, MessageTemplate } from '@/types';
import type { PipelineOption, StageOption } from '@/lib/pipelines';
import { parseExitConfig, summarizeExitConfig } from '@/lib/flows/exit-conditions';

// React-Flow node `data` payload — the bits our custom renderer needs.
interface NodeData extends Record<string, unknown> {
  node: BuilderNode;
  isEntry: boolean;
  /** Validator's "look here" pulse — flashes the card border for
   *  ~1.6s. Drives a CSS animation, doesn't change layout. */
  isFlashed: boolean;
  customFields: CustomField[];
  pipelines: PipelineOption[];
  stages: StageOption[];
  /** Body text of the approved template a send_template node points
   *  at, with mapped variables substituted. Null when unknown. */
  templatePreview: { body: string; header: string | null; imageUrl: string | null } | null;
}

// Approved templates keyed by `name|language` so the canvas can show
// the message body on send_template cards, not just the template name.
function templateKey(name: string, language: string) {
  return `${name}|${language}`;
}

function sendTemplatePreview(
  node: BuilderNode,
  templates: Map<string, MessageTemplate>,
): NodeData['templatePreview'] {
  if (node.node_type !== 'send_template') return null;
  const cfg = (node.config ?? {}) as {
    template_name?: unknown;
    language?: unknown;
    variables?: unknown;
  };
  const name = typeof cfg.template_name === 'string' ? cfg.template_name : '';
  if (!name) return null;
  const lang = typeof cfg.language === 'string' ? cfg.language : 'en_US';
  const template = templates.get(templateKey(name, lang));
  if (!template) return null;
  const variables =
    cfg.variables && typeof cfg.variables === 'object'
      ? (cfg.variables as Record<string, string>)
      : {};
  const media = variables.header_media?.trim() || template.header_media_url?.trim() || '';
  const dynamicMedia = /\{\{[\s\S]*?\}\}/.test(media);
  let header: string | null = null;
  let imageUrl: string | null = null;
  if (template.header_type === 'text' && template.header_content) {
    header = template.header_content.replace(
      /\{\{(\d+)\}\}/g,
      (_, n) => variables[`header_${n}`]?.trim() || `{{${n}}}`,
    );
  } else if (template.header_type === 'image') {
    if (dynamicMedia) header = 'Dynamic image';
    else if (media) imageUrl = media;
    else header = 'Image header';
  } else if (template.header_type === 'video') header = 'Video header';
  else if (template.header_type === 'document') header = 'Document header';
  return { body: renderPreviewBody(template.body_text, variables), header, imageUrl };
}

const NODE_WIDTH = 260;
const TRIGGER_NODE_BASE_HEIGHT = 76;
const TRIGGER_SLOT_HEIGHT = 22;
const NODE_HEIGHT = 90;

function triggerHeight(slotCount: number): number {
  return TRIGGER_NODE_BASE_HEIGHT + Math.max(0, slotCount - 1) * TRIGGER_SLOT_HEIGHT;
}

function patchTriggerConnection(
  s: import("./flow-editor-state").BuilderState,
  handle: string,
  target: string,
): import("./flow-editor-state").BuilderState {
  if (handle === "next") {
    return { ...s, entry_node_id: target || null };
  }
  const button = buttonLabelFromHandle(handle);
  if (button) {
    const routes = { ...buttonRoutesFromConfig(s.trigger_config) };
    if (target) routes[button] = target;
    else delete routes[button];
    return {
      ...s,
      entry_node_id: target ? (s.entry_node_id ?? target) : s.entry_node_id,
      trigger_config: { ...s.trigger_config, button_routes: routes },
    };
  }
  const status = shipmentStatusFromHandle(handle);
  if (!status) return s;
  const routes = { ...shipmentRoutesFromConfig(s.trigger_config) };
  if (target) routes[status] = target;
  else delete routes[status];
  return {
    ...s,
    entry_node_id: target ? (s.entry_node_id ?? target) : s.entry_node_id,
    trigger_config: { ...s.trigger_config, shipment_routes: routes },
  };
}
function triggerConnections(
  triggerType: import("@/lib/flows/trigger-types").FlowTriggerType,
  config: Record<string, unknown>,
  entryNodeId: string | null,
): Array<{ handle: string; label: string; target: string | null }> {
  const slots = triggerOutgoingSlots(triggerType, config);
  const routes = shipmentRoutesFromConfig(config);
  const buttonRoutes = buttonRoutesFromConfig(config);
  const selected = slots.filter((s) => s.id !== "next");
  return slots.map((slot) => {
    if (slot.id === "next") {
      return { handle: slot.id, label: slot.label, target: entryNodeId };
    }
    const button = buttonLabelFromHandle(slot.id);
    const status = button ? null : shipmentStatusFromHandle(slot.id);
    const routed = button
      ? buttonRoutes[button]
      : status
        ? routes[status]
        : null;
    const fallback =
      selected.length === 1 ? entryNodeId : null;
    return {
      handle: slot.id,
      label: slot.label,
      target: routed || fallback,
    };
  });
}

// ============================================================
// Custom node — one card per flow node, styled to match the list
// view's collapsed card so the two views feel like the same product.
// ============================================================

// Echo the design's green/red branch ports for the condition node's
// true / false slots; every other slot inherits the node's own hue.
// The true/false hues are derived from the start (emerald) and handoff
// (rose) node colors so all branch/port colors stay single-sourced in
// NODE_HUE — a palette tweak there can't leave these stale.
function slotColor(nodeType: NodeType, slotId: string, fallback: string) {
  if (nodeType === 'condition' && slotId === 'true') {
    return nodeColors('start').solid;
  }
  if (nodeType === 'condition' && slotId === 'false') {
    return nodeColors('handoff').solid;
  }
  return fallback;
}

// Canvas colors group related steps without changing the shared list/editor palette.
function canvasNodeColors(type: string) {
  const resolved = resolveNodeType(type);
  if (nodeMetaFor(type).category === 'messaging') return nodeColors('send_template');
  if (resolved === 'condition' || resolved === 'switch') return nodeColors('condition');
  if (resolved === 'wait') return nodeColors('send_buttons');
  return nodeColors('start');
}

function FlowNodeCard({ id, data, selected }: NodeProps) {
  const t = useTranslations('Flows.builder');
  const {
    node,
    isEntry,
    isFlashed,
    customFields = [],
    pipelines = [],
    stages = [],
    templatePreview = null,
  } = data as NodeData;
  const meta = nodeMetaFor(node.node_type);
  const Icon = meta.icon;
  const c = canvasNodeColors(node.node_type);
  const tSummary = useTranslations('Flows.summary');
  const summary = summarizeNode(node, {
    customFields,
    pipelines,
    stages,
    t: tSummary,
  });
  const slots = outgoingSlots(node);
  const updateNodeInternals = useUpdateNodeInternals();
  const handleSignature = JSON.stringify(slots.map((slot) => slot.id));
  useEffect(() => {
    updateNodeInternals(id);
  }, [id, handleSignature, updateNodeInternals]);
  // Start nodes are entry-only; nothing ever targets them, so they
  // don't need an incoming Handle. Every other node type accepts
  // incoming edges (including terminal handoff / end — they're the
  // common targets).
  const hasTarget = node.node_type !== 'start';
  // Single-slot nodes get a single source handle floated on the right
  // edge of the card. Multi-slot nodes (condition, send_buttons,
  // send_list) render slot rows inline so each handle visually sits
  // next to the slot it represents.
  const isMultiSlot = slots.length > 1;
  return (
    <div
      style={
        {
          '--nc': c.solid,
          '--nc-soft': c.soft,
          '--nc-ring': c.ring,
          '--nc-text': c.text,
          borderColor: selected ? c.solid : c.ring,
          borderLeftColor: c.solid,
          background: `linear-gradient(135deg, ${c.soft}, transparent 65%), var(--card)`,
          boxShadow: selected
            ? `0 0 0 1px ${c.solid}, 0 14px 36px -12px ${c.ring}`
            : undefined,
        } as React.CSSProperties
      }
      className={cn(
        'bg-card relative max-w-[260px] min-w-[220px] rounded-xl border border-l-4 px-3.5 py-3 text-left shadow-[0_4px_14px_rgba(0,0,0,0.12)] transition-[box-shadow,border-color]',
        selected
          ? 'border-[var(--nc)]'
          : 'border-border hover:border-[var(--nc-ring)]',
        // Flash overrides hover/selected colors briefly. Tailwind's
        // built-in `animate-pulse` is too gentle; a ring with the
        // amber accent matches the list view's flash semantics.
        isFlashed && '!border-amber-400 ring-2 ring-amber-400/60'
      )}
    >
      {hasTarget && (
        <Handle
          type="target"
          position={Position.Left}
          className="!bg-card !h-2.5 !w-2.5 !border-2 !border-[var(--nc-ring)]"
        />
      )}

      <div className="flex items-center gap-2">
        <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md" style={{ background: c.soft, color: c.solid }}>
          <Icon size={14} />
        </span>
        <span
          className="truncate text-[10.5px] font-semibold tracking-wider uppercase"
          style={{ color: c.text }}
        >
          {meta.label}
        </span>
        {isEntry && (
          <span className="border-border text-muted-foreground ml-auto rounded border px-1.5 py-0.5 text-[8.5px] font-bold tracking-[0.1em] uppercase">
            {t('badgeEntry')}
          </span>
        )}
      </div>
      <div className="text-muted-foreground mt-2 truncate font-mono text-[11px]">
        {node.node_key}
      </div>
      {summary && (
        <div className="text-muted-foreground mt-1 line-clamp-2 text-xs leading-relaxed">
          {summary}
        </div>
      )}
      {templatePreview && (
        <div
          className="mt-2 rounded-md rounded-tl-none break-words bg-[var(--nc-soft)] px-2.5 py-1.5 text-[11px] leading-snug whitespace-pre-line text-foreground/85"
          title={[templatePreview.header, templatePreview.body].filter(Boolean).join('\n')}
        >
          {templatePreview.imageUrl && (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={templatePreview.imageUrl} alt="Template image header" className="mb-1.5 max-h-28 w-full rounded object-cover" />
          )}
          {templatePreview.header && <div className="mb-1 font-semibold">{templatePreview.header}</div>}
          {templatePreview.body}
        </div>
      )}

      {isMultiSlot && (
        <div className="border-border mt-2.5 flex flex-col gap-1 border-t pt-2.5">
          {slots.map((slot) => (
            <div
              key={slot.id}
              className="text-muted-foreground relative flex items-center justify-between gap-2 rounded px-1 py-0.5 text-[11px]"
            >
              <span className="truncate" title={slot.label}>
                {slot.label}
              </span>
              <Handle
                type="source"
                id={slot.id}
                position={Position.Right}
                style={{
                  borderColor: slotColor(node.node_type, slot.id, c.solid),
                }}
                // Override default absolute positioning so the handle
                // sits flush with the right edge of the card instead
                // of floating at vertical center. The negative offset
                // matches the card's px-3 + the handle's own radius.
                className="!bg-card !relative !top-auto !right-auto !h-2.5 !w-2.5 !translate-x-[14px] !transform-none !border-2"
              />
            </div>
          ))}
        </div>
      )}

      {!isMultiSlot && slots.length === 1 && (
        <Handle
          type="source"
          id={slots[0].id}
          position={Position.Right}
          style={{ borderColor: c.solid }}
          className="!bg-card !h-2.5 !w-2.5 !border-2"
        />
      )}
    </div>
  );
}

interface TriggerNodeData extends Record<string, unknown> {
  label: string;
  summary: string;
  isFlashed: boolean;
  handles: Array<{ id: string; label: string }>;
}

function TriggerNodeCard({ id, data, selected }: NodeProps) {
  const { label, summary, isFlashed, handles } = data as TriggerNodeData;
  const slots = handles.length > 0 ? handles : [{ id: "next", label: "Next step" }];
  const updateNodeInternals = useUpdateNodeInternals();
  const handleSignature = JSON.stringify(slots.map((slot) => slot.id));
  useEffect(() => {
    updateNodeInternals(id);
  }, [id, handleSignature, updateNodeInternals]);
  return (
    <div
      className={cn(
        "relative min-w-[240px] max-w-[280px] rounded-lg border border-l-4 border-l-blue-500 bg-card/95 px-3 py-2.5 text-left shadow-lg backdrop-blur transition-colors",
        selected
          ? "border-primary ring-1 ring-primary/40"
          : "border-border hover:border-border",
        isFlashed && "!border-amber-400 ring-2 ring-amber-400/60",
      )}
    >
      <div className="flex items-center gap-2">
        <Zap className="h-3.5 w-3.5 shrink-0 text-blue-400" />
        <span className="truncate text-[11px] font-medium uppercase tracking-wide text-blue-300">
          Trigger
        </span>
      </div>
      <div className="mt-1 truncate text-sm font-medium text-foreground">{label}</div>
      <div className="mt-0.5 line-clamp-2 text-xs text-muted-foreground">{summary}</div>
      <div className="mt-2 flex flex-col gap-1 border-t border-border pt-2">
        {slots.map((slot) => (
          <div
            key={slot.id}
            className="relative flex items-center justify-between gap-2 rounded px-1 py-0.5 text-[11px] text-muted-foreground"
          >
            <span className="truncate" title={slot.label}>
              {slot.label}
            </span>
            <Handle
              type="source"
              id={slot.id}
              position={Position.Right}
              className="!relative !right-auto !top-auto !h-2.5 !w-2.5 !translate-x-[12px] !transform-none !border-border !bg-muted"
            />
          </div>
        ))}
      </div>
    </div>
  );
}

const NODE_TYPES = { flow: FlowNodeCard, trigger: TriggerNodeCard };

/** MiniMap runs this for every RF node — trigger tiles use TriggerNodeData. */
function minimapNodeColor(n: RfNode): string {
  if (n.id === TRIGGER_NODE_ID || n.type === "trigger") {
    return "oklch(0.62 0.16 254)";
  }
  const node = (n.data as NodeData | undefined)?.node;
  if (!node) return "var(--border)";
  return canvasNodeColors(node.node_type).solid;
}

// ============================================================
// Root canvas
// ============================================================

/**
 * Outer wrapper provides the React-Flow context to the inner body,
 * so `useReactFlow()` works from anywhere in `FlowCanvasInner`
 * (notably, the pan-to-flash effect). The split is required because
 * useReactFlow() must be called inside a ReactFlowProvider.
 */
export function FlowCanvas() {
  return (
    <ReactFlowProvider>
      <FlowCanvasInner />
    </ReactFlowProvider>
  );
}

function FlowCanvasInner() {
  const t = useTranslations('Flows.builder');
  const {
    flow,
    state,
    setState,
    issues,
    updateNode,
    updateNodeConfig,
    updateNodePositions,
    removeNode,
    duplicateNode,
    renameNode,
    flashKey,
  } = useFlowEditor();
  const { customFields } = useCustomFields();
  const { pipelines, stages } = useAccountPipelines();
  const { templates: approvedTemplates } = useApprovedTemplates();
  const templatesByKey = useMemo(
    () =>
      new Map(
        approvedTemplates.map((tpl) => [
          templateKey(tpl.name, tpl.language ?? 'en_US'),
          tpl,
        ]),
      ),
    [approvedTemplates],
  );
  const reactFlow = useReactFlow();
  const builderNodes = state.nodes;
  const entryNodeId = state.entry_node_id;
  const triggerSlots = useMemo(
    () => triggerOutgoingSlots(state.trigger_type, state.trigger_config),
    [state.trigger_type, state.trigger_config],
  );
  const triggerLinks = useMemo(
    () =>
      triggerConnections(
        state.trigger_type,
        state.trigger_config,
        entryNodeId,
      ),
    [state.trigger_type, state.trigger_config, entryNodeId],
  );
  const triggerNodeHeight = triggerHeight(triggerSlots.length);
  const triggerIssues = useMemo(
    () => issues.filter((i) => i.scope === "trigger"),
    [issues],
  );

  // Side-panel state — which node's form is open. Canvas-only UI; the
  // list view's analogue is the per-card expanded set in
  // flow-builder.tsx. `__flow_trigger__` opens the trigger sheet.
  const [selectedNodeKey, setSelectedNodeKey] = useState<string | null>(null);
  const triggerSelected = selectedNodeKey === TRIGGER_NODE_ID;
  const selectedNode = useMemo(
    () =>
      selectedNodeKey
        ? (builderNodes.find((n) => n.node_key === selectedNodeKey) ?? null)
        : null,
    [selectedNodeKey, builderNodes]
  );

  const autoLayoutPositions = useMemo(() => {
    const canvasEdges = deriveCanvasEdges(builderNodes);
    const layoutNodes = builderNodes.map((n) => ({
      id: n.node_key,
      width: NODE_WIDTH,
      height: NODE_HEIGHT,
    }));
    const layoutEdges = canvasEdges.map((e) => ({
      source: e.source,
      target: e.target,
    }));

    if (triggerLinks.length > 0) {
      layoutNodes.unshift({
        id: TRIGGER_NODE_ID,
        width: NODE_WIDTH,
        height: triggerNodeHeight,
      });
      for (const link of triggerLinks) {
        if (
          link.target &&
          builderNodes.some((n) => n.node_key === link.target)
        ) {
          layoutEdges.unshift({
            source: TRIGGER_NODE_ID,
            target: link.target,
          });
        }
      }
    }

    return shouldAutoLayout(builderNodes)
      ? autoLayout(
          layoutNodes,
          layoutEdges,
          { direction: 'TB', rankSep: 100, nodeSep: 72 },
        )
      : null;
  }, [builderNodes, triggerLinks, triggerNodeHeight]);

  const triggerPosition = useMemo(() => {
    const saved = state.trigger_config.canvas_position;
    if (saved && typeof saved === "object" &&
        "x" in saved && "y" in saved &&
        typeof saved.x === "number" && Number.isFinite(saved.x) &&
        typeof saved.y === "number" && Number.isFinite(saved.y)) {
      return { x: saved.x, y: saved.y };
    }
    const fromLayout = autoLayoutPositions?.get(TRIGGER_NODE_ID);
    if (fromLayout) return fromLayout;

    const firstTarget = triggerLinks.find(
      (link) =>
        link.target && builderNodes.some((n) => n.node_key === link.target),
    )?.target;
    const first = builderNodes.find((n) => n.node_key === firstTarget);
    if (first) {
      return {
        x: first.position_x ?? 0,
        y: (first.position_y ?? 0) - (triggerNodeHeight + 48),
      };
    }

    return { x: 40, y: 40 };
  }, [autoLayoutPositions, builderNodes, triggerLinks, triggerNodeHeight, state.trigger_config.canvas_position]);

  // If dagre had to place an all-zero flow, persist the generated
  // positions into editor state once. Otherwise the next drag would
  // save only the dragged node and every other node would fall back
  // to (0,0), which feels like nodes teleporting around the canvas.
  const persistedAutoLayoutRef = useRef(false);
  useEffect(() => {
    if (!autoLayoutPositions || persistedAutoLayoutRef.current) return;
    persistedAutoLayoutRef.current = true;
    updateNodePositions(
      Object.fromEntries(
        [...autoLayoutPositions]
          .filter(([key]) => key !== TRIGGER_NODE_ID)
          .map(([key, pos]) => [key, pos]),
      ),
    );
  }, [autoLayoutPositions, updateNodePositions]);

  const derivedRfNodes = useMemo(() => {
    const triggerLabel = FLOW_TRIGGER_LABELS[state.trigger_type];
    const triggerSummary = [
      summarizeTrigger(state.trigger_type, state.trigger_config),
      summarizeExitConfig(parseExitConfig(state.exit_config)),
    ]
      .filter(Boolean)
      .join(" · ");

    const flowNodes: RfNode<NodeData>[] = builderNodes.map((n) => {
      const fallback = autoLayoutPositions?.get(n.node_key);
      return {
        id: n.node_key,
        type: 'flow',
        position: {
          x: fallback?.x ?? n.position_x ?? 0,
          y: fallback?.y ?? n.position_y ?? 0,
        },
        data: {
          node: n,
          isEntry: n.node_key === entryNodeId,
          isFlashed: n.node_key === flashKey,
          customFields,
          pipelines,
          stages,
          templatePreview: sendTemplatePreview(n, templatesByKey),
        },
      };
    });

    const triggerNode: RfNode<TriggerNodeData> = {
      id: TRIGGER_NODE_ID,
      type: "trigger",
      position: triggerPosition,
      draggable: true,
      selectable: true,
      data: {
        label: triggerLabel,
        summary: triggerSummary,
        isFlashed: flashKey === TRIGGER_NODE_ID,
        handles: triggerSlots,
      },
    };

    return [triggerNode, ...flowNodes];
  }, [
    builderNodes,
    customFields,
    entryNodeId,
    pipelines,
    stages,
    templatesByKey,
    flashKey,
    autoLayoutPositions,
    triggerPosition,
    triggerSlots,
    state.trigger_type,
    state.trigger_config,
    state.exit_config,
  ]);

  const [rfNodes, setRfNodes] = useState<RfNode[]>(derivedRfNodes);

  useEffect(() => {
    setRfNodes((current) => reconcileCanvasNodes(current, derivedRfNodes));
  }, [derivedRfNodes]);

  // Edges are derived from node configs (next_node_key / button targets /
  // etc.), same as before — but we keep a local copy so React Flow can
  // apply selection + remove changes. Without onEdgesChange + local
  // state, controlled `edges={...}` never persists `selected`, so
  // Delete/Backspace never fires onEdgesDelete.
  const derivedRfEdges = useMemo(() => {
    const canvasEdges = deriveCanvasEdges(builderNodes);

    const edges: RfEdge[] = canvasEdges.map((e) => {
      const source = builderNodes.find((node) => node.node_key === e.source);
      const color = source
        ? slotColor(source.node_type, e.sourceHandle ?? '', canvasNodeColors(source.node_type).solid)
        : 'var(--primary)';
      return ({
      id: e.id,
      source: e.source,
      target: e.target,
      sourceHandle: e.sourceHandle,
      label: e.label,
      labelStyle: { fill: 'var(--foreground)', fontSize: 11, fontWeight: 600 },
      labelBgStyle: { fill: 'var(--card)', fillOpacity: 0.96, stroke: color, strokeOpacity: 0.45 },
      labelBgPadding: [6, 3] as [number, number],
      labelBgBorderRadius: 5,
      style: { stroke: color, strokeWidth: 2.5 },
      markerEnd: { type: MarkerType.ArrowClosed, color, width: 16, height: 16 },
      interactionWidth: 20,
    });
    });

    for (const link of triggerLinks) {
      if (
        !link.target ||
        !builderNodes.some((n) => n.node_key === link.target)
      ) {
        continue;
      }
      edges.unshift({
        id: `${TRIGGER_NODE_ID}--${link.handle}--${link.target}`,
        source: TRIGGER_NODE_ID,
        target: link.target,
        sourceHandle: link.handle,
        label: link.label,
        labelStyle: { fill: "var(--primary)", fontSize: 11, fontWeight: 500 },
        labelBgStyle: { fill: "var(--card)" },
        labelBgPadding: [4, 2] as [number, number],
        labelBgBorderRadius: 4,
        style: { stroke: "var(--primary)", strokeWidth: 2.5 },
        markerEnd: { type: MarkerType.ArrowClosed, color: "var(--primary)", width: 16, height: 16 },
        interactionWidth: 20,
        animated: true,
        deletable: true,
      });
    }

    return edges;
  }, [builderNodes, triggerLinks]);

  const [rfEdges, setRfEdges] = useState<RfEdge[]>(derivedRfEdges);

  useEffect(() => {
    setRfEdges(derivedRfEdges);
  }, [derivedRfEdges]);

  const handleNodesChange = useCallback(
    (changes: NodeChange<RfNode>[]) => {
      setRfNodes((nodes) => applyNodeChanges(changes, nodes));
    },
    []
  );

  const handleEdgesChange = useCallback((changes: EdgeChange<RfEdge>[]) => {
    setRfEdges((edges) => applyEdgeChanges(changes, edges));
  }, []);

  // Drag-to-position: React-Flow tracks the visual drag internally and
  // fires this once on release. We write the final coordinate back to
  // the editor context (which flips `dirty`); save then ships the new
  // positions in the existing PUT /api/flows/[id] body (the route
  // already destructures position_x / position_y per migration 010).
  // Writing only on dragStop (not on every position-change tick during
  // the drag) keeps state updates cheap on long drags.
  const handleNodeDragStop = useCallback<OnNodeDrag<RfNode>>(
    (_event, node) => {
      const position = node.id === TRIGGER_NODE_ID ? node.position : triggerPosition;
      setState((s) => ({
        ...s,
        trigger_config: {
          ...s.trigger_config,
          canvas_position: { x: Math.round(position.x), y: Math.round(position.y) },
        },
        nodes: node.id === TRIGGER_NODE_ID ? s.nodes : s.nodes.map((n) =>
          n.node_key === node.id
            ? { ...n, position_x: Math.round(node.position.x), position_y: Math.round(node.position.y) }
            : n,
        ),
      }));
    },
    [setState, triggerPosition]
  );

  // Pan to the flashed node when the validator panel requests one.
  // Animate over 400ms; landing zoom is whatever the user already has
  // (don't force a zoom reset — that would be jarring mid-edit).
  useEffect(() => {
    if (!flashKey) return;
    if (flashKey === TRIGGER_NODE_ID) {
      setSelectedNodeKey(TRIGGER_NODE_ID);
      reactFlow.setCenter(
        triggerPosition.x + NODE_WIDTH / 2,
        triggerPosition.y + triggerNodeHeight / 2,
        { zoom: reactFlow.getZoom(), duration: 400 },
      );
      return;
    }
    const node = builderNodes.find((n) => n.node_key === flashKey);
    if (!node) return;
    const x = (node.position_x ?? 0) + NODE_WIDTH / 2;
    const y = (node.position_y ?? 0) + NODE_HEIGHT / 2;
    reactFlow.setCenter(x, y, {
      zoom: reactFlow.getZoom(),
      duration: 400,
    });
  }, [flashKey, builderNodes, reactFlow, triggerPosition, triggerNodeHeight]);

  const handleNodeClick = useCallback(
    (_event: React.MouseEvent, node: RfNode) => {
      setSelectedNodeKey(node.id);
    },
    []
  );

  // Drag-to-connect: React-Flow fires onConnect when the user drops a
  // handle drag onto a target handle. We look up the source node,
  // compute the right config patch via applyEdgeConnection (matches
  // the same slot scheme as deriveCanvasEdges), and dispatch via
  // updateNodeConfig. The resulting state change re-derives edges on
  // the next render — no need to maintain a separate edge list.
  const handleConnect = useCallback(
    (connection: Connection) => {
      if (
        !connection.source ||
        !connection.target ||
        !connection.sourceHandle
      ) {
        return;
      }
      if (connection.source === connection.target) return;
      if (connection.source === TRIGGER_NODE_ID) {
        if (!builderNodes.some((n) => n.node_key === connection.target)) return;
        setState((s) =>
          patchTriggerConnection(
            s,
            connection.sourceHandle as string,
            connection.target as string,
          ),
        );
        return;
      }
      const sourceNode = builderNodes.find(
        (n) => n.node_key === connection.source
      );
      if (!sourceNode) return;
      const patch = applyEdgeConnection(
        sourceNode,
        connection.sourceHandle,
        connection.target
      );
      if (patch) updateNodeConfig(connection.source, patch);
    },
    [builderNodes, updateNodeConfig, setState],
  );

  // Keyboard delete (Backspace / Delete) + drag-to-trash. React-Flow
  // fires this with the set of deleted-node objects; we route each
  // through the editor context's removeNode (which now also unlinks
  // inbound references so no dangling arrows survive). Closing the
  // side panel on delete keeps the UI honest if the user deleted the
  // node currently being edited.
  const handleNodesDelete = useCallback(
    (deleted: RfNode[]) => {
      for (const n of deleted) {
        if (n.id === TRIGGER_NODE_ID) continue;
        removeNode(n.id);
        if (selectedNodeKey === n.id) setSelectedNodeKey(null);
      }
    },
    [removeNode, selectedNodeKey]
  );

  // Edge delete: clear the source node's slot rather than removing
  // anything. Edges are derived from configs, so the only way to
  // "delete" one is to null out its underlying next_node_key.
  const handleEdgesDelete = useCallback(
    (deleted: RfEdge[]) => {
      for (const e of deleted) {
        if (!e.sourceHandle) continue;
        if (e.source === TRIGGER_NODE_ID) {
          setState((s) => patchTriggerConnection(s, e.sourceHandle as string, ""));
          continue;
        }
        const sourceNode = builderNodes.find((n) => n.node_key === e.source);
        if (!sourceNode) continue;
        const patch = applyEdgeConnection(sourceNode, e.sourceHandle, '');
        if (patch) updateNodeConfig(e.source, patch);
      }
    },
    [builderNodes, updateNodeConfig, setState],
  );

  // Wrapped mutators that target the currently-selected node — pass to
  // the form so each keystroke goes through the editor context (which
  // flips `dirty` and feeds the validator).
  const onSelectedUpdateConfig = useCallback(
    (patch: Record<string, unknown>) => {
      if (selectedNodeKey) updateNodeConfig(selectedNodeKey, patch);
    },
    [selectedNodeKey, updateNodeConfig]
  );

  const onSelectedReplaceNode = useCallback(
    (patch: Pick<BuilderNode, "node_type" | "config">) => {
      if (selectedNodeKey) updateNode(selectedNodeKey, patch);
    },
    [selectedNodeKey, updateNode]
  );

  const handleDeleteSelected = useCallback(() => {
    if (!selectedNodeKey || selectedNodeKey === TRIGGER_NODE_ID) return;
    removeNode(selectedNodeKey);
    setSelectedNodeKey(null);
  }, [selectedNodeKey, removeNode]);

  const handleDuplicateSelected = useCallback(() => {
    if (!selectedNodeKey || selectedNodeKey === TRIGGER_NODE_ID) return;
    const newKey = duplicateNode(selectedNodeKey);
    if (newKey) setSelectedNodeKey(newKey);
  }, [selectedNodeKey, duplicateNode]);

  const handleRenameSelected = useCallback(
    (newKey: string): string | null => {
      if (!selectedNodeKey || selectedNodeKey === TRIGGER_NODE_ID) return null;
      const result = renameNode(selectedNodeKey, newKey);
      if (result && result !== selectedNodeKey) {
        setSelectedNodeKey(result);
      }
      return result;
    },
    [selectedNodeKey, renameNode],
  );

  const handleSetEntry = useCallback(() => {
    if (!selectedNodeKey) return;
    setState((s) => ({ ...s, entry_node_id: selectedNodeKey }));
  }, [selectedNodeKey, setState]);

  // Ctrl/Cmd+D duplicates the selected canvas node. Skip when focus is
  // in a form field so we don't fight typing / browser bookmark dialogs
  // while editing config in the sheet.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== "d") return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }
      if (!selectedNodeKey || selectedNodeKey === TRIGGER_NODE_ID) return;
      e.preventDefault();
      handleDuplicateSelected();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [selectedNodeKey, handleDuplicateSelected]);

  const hasTrigger = builderNodes.length > 0 || state.trigger_type !== 'keyword' ||
    (Array.isArray(state.trigger_config.keywords) &&
      state.trigger_config.keywords.some((keyword) => typeof keyword === 'string' && keyword.trim()));

  return (
    <>
      {!hasTrigger ? (
        <div className="text-muted-foreground flex h-full flex-col items-center justify-center gap-3 text-sm">
          <p>Add a trigger to start building your flow.</p>
          <Button onClick={() => setSelectedNodeKey(TRIGGER_NODE_ID)}>
            <Plus className="h-4 w-4" />
            Add trigger
          </Button>
        </div>
      ) : (
        <div className="h-full w-full overflow-hidden">
          <ReactFlow
            className="h-full w-full"
            nodes={rfNodes}
            edges={rfEdges}
            nodeTypes={NODE_TYPES}
            fitView
            fitViewOptions={{ padding: 0.25, maxZoom: 1.1, minZoom: 0.45 }}
            proOptions={{ hideAttribution: true }}
            onNodesChange={handleNodesChange}
            onEdgesChange={handleEdgesChange}
            onNodeDragStop={handleNodeDragStop}
            onNodeClick={handleNodeClick}
            onConnect={handleConnect}
            onNodesDelete={handleNodesDelete}
            onEdgesDelete={handleEdgesDelete}
            // Default is "Backspace" only — accept both so Mac users
            // hitting Delete (Fn+Backspace) get the same behavior.
            deleteKeyCode={['Backspace', 'Delete']}
            nodesConnectable={true}
            edgesFocusable={true}
            elementsSelectable={true}
            // Lower default min/max zoom than the lib's defaults; the
            // tiles already truncate their summary at a reasonable
            // size, so we don't need to zoom past 1.5x.
            minZoom={0.25}
            maxZoom={1.75}
          >
            {/* Dot grid, matching the design's faint canvas backdrop. */}
            <Background
              variant={BackgroundVariant.Dots}
              gap={22}
              size={1.4}
              color="var(--border)"
            />
            <Controls
              className="!border-border !bg-card [&_button]:!border-border [&_button]:!bg-card [&_button:hover]:!bg-muted [&_button_svg]:!fill-foreground !overflow-hidden !rounded-xl !border !shadow-[0_6px_20px_-8px_rgba(0,0,0,0.5)]"
              showInteractive={false}
            />
            <MiniMap
              pannable
              zoomable
              nodeColor={minimapNodeColor}
              nodeStrokeWidth={0}
              nodeBorderRadius={3}
              maskColor="color-mix(in oklch, var(--background) 70%, transparent)"
              className="!hidden !border-border !bg-card !rounded-xl !border !shadow-[0_6px_20px_-8px_rgba(0,0,0,0.5)] sm:!block"
            />
            <Panel position="top-left" className="!top-4 !left-4">
              <CanvasAddNodeButton t={t} />
            </Panel>
          </ReactFlow>
        </div>
      )}

      <TriggerEditSheet
        open={triggerSelected}
        flowId={flow.id}
        state={state}
        setState={setState}
        triggerIssues={triggerIssues}
        onClose={() => setSelectedNodeKey(null)}
      />

      <NodeEditSheet
        node={selectedNode}
        allNodes={builderNodes}
        triggerType={state.trigger_type}
        triggerConfig={state.trigger_config}
        onClose={() => setSelectedNodeKey(null)}
        onUpdateConfig={onSelectedUpdateConfig}
        onReplaceNode={onSelectedReplaceNode}
        onRename={handleRenameSelected}
        onDuplicate={handleDuplicateSelected}
        onDelete={handleDeleteSelected}
        isEntry={selectedNode?.node_key === entryNodeId}
        onSetEntry={handleSetEntry}
        t={t}
      />
    </>
  );
}

// ============================================================
// Trigger side panel — same config as list view TriggerPanel.
// ============================================================

function TriggerEditSheet({
  open,
  flowId,
  state,
  setState,
  triggerIssues,
  onClose,
}: {
  open: boolean;
  flowId: string;
  state: import("./flow-editor-state").BuilderState;
  setState: React.Dispatch<
    React.SetStateAction<import("./flow-editor-state").BuilderState>
  >;
  triggerIssues: import("@/lib/flows/validate").ValidationIssue[];
  onClose: () => void;
}) {
  return (
    <Sheet open={open} onOpenChange={(v) => !v && onClose()}>
      <SheetContent
        side="right"
        className="flex w-full flex-col gap-0 border-l border-border bg-popover p-0 sm:max-w-lg"
      >
        <SheetHeader className="border-b border-border px-5 py-4">
          <SheetTitle className="flex items-center gap-2 text-popover-foreground">
            <Zap className="h-4 w-4 shrink-0 text-blue-400" />
            <span>Trigger</span>
          </SheetTitle>
          <SheetDescription className="text-xs text-muted-foreground">
            When this flow starts, and optional conditions that end a run early
          </SheetDescription>
        </SheetHeader>
        <div className="flex-1 overflow-y-auto px-5 py-4">
          <TriggerPanel
            flowId={flowId}
            state={state}
            setState={setState}
            triggerIssues={triggerIssues}
            embedded
          />
        </div>
        <SheetFooter className="shrink-0 border-t border-border px-5 py-3">
          <Button onClick={onClose}>Done</Button>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}

// ============================================================
// Side panel — opens when a canvas node is clicked. Mounts the
// shared NodeConfigForm dispatcher so edits made here behave
// identically to the list view's per-card editor.
// ============================================================

function NodeEditPanelBody({
  node,
  allNodes,
  triggerType,
  triggerConfig,
  onUpdateConfig,
  onRename,
  onDuplicate,
  onDelete,
  onClose,
}: {
  node: BuilderNode;
  allNodes: BuilderNode[];
  triggerType: import("./flow-editor-state").BuilderState["trigger_type"];
  triggerConfig: import("./flow-editor-state").BuilderState["trigger_config"];
  onUpdateConfig: (patch: Record<string, unknown>) => void;
  onRename: (newKey: string) => string | null;
  onDuplicate: () => void;
  onDelete: () => void;
  onClose: () => void;
}) {
  const meta = nodeMetaFor(node.node_type);
  const Icon = meta.icon;

  return (
    <>
      <div className="min-h-0 flex-1 overflow-x-auto">
        <NodeConfigForm
          templateLayout
          templateHeader={
            <div className="border-border flex shrink-0 flex-wrap items-center gap-x-4 gap-y-2 border-b px-5 py-2.5">
              <div className="text-popover-foreground flex items-center gap-2">
                <Icon className={cn("h-4 w-4 shrink-0", meta.color)} />
                <span className="font-heading text-base font-medium">{meta.label}</span>
              </div>
              <NodeKeyField
                inline
                nodeKey={node.node_key}
                onRename={onRename}
                className="min-w-48 flex-1"
              />
            </div>
          }
          node={node}
          allNodes={allNodes}
          showAdvanced={false}
          onUpdateConfig={onUpdateConfig}
          triggerType={triggerType}
          triggerConfig={triggerConfig}
        />
      </div>

      <div className="flex shrink-0 flex-col gap-2 border-t border-border px-5 py-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-center gap-1">
          <Button variant="ghost" size="sm" onClick={onDuplicate}>
            <Copy className="h-3.5 w-3.5" />
            Duplicate
          </Button>
          <Button
            variant="ghost"
            size="sm"
            onClick={onDelete}
            className="text-red-400 hover:bg-red-500/10 hover:text-red-300"
          >
            <Trash2 className="h-3.5 w-3.5" />
            Delete node
          </Button>
        </div>
        <Button size="sm" onClick={onClose}>
          Done
        </Button>
      </div>
    </>
  );
}

function NodeEditSheet({
  node,
  allNodes,
  triggerType,
  triggerConfig,
  onClose,
  onUpdateConfig,
  onReplaceNode,
  onRename,
  onDuplicate,
  onDelete,
  isEntry = false,
  onSetEntry,
  t,
}: {
  node: BuilderNode | null;
  allNodes: BuilderNode[];
  triggerType: import("./flow-editor-state").BuilderState["trigger_type"];
  triggerConfig: import("./flow-editor-state").BuilderState["trigger_config"];
  onClose: () => void;
  onUpdateConfig: (patch: Record<string, unknown>) => void;
  onReplaceNode: (patch: Pick<BuilderNode, "node_type" | "config">) => void;
  onRename: (newKey: string) => string | null;
  onDuplicate: () => void;
  onDelete: () => void;
  isEntry?: boolean;
  onSetEntry: () => void;
  t: ReturnType<typeof useTranslations>;
}) {
  const open = node !== null;
  const isTemplateDialog = node?.node_type === "send_template";

  if (isTemplateDialog && node) {
    return (
      <Dialog open={open} onOpenChange={(v) => !v && onClose()}>
        <DialogContent
          showCloseButton
          className={cn(
            "flex h-[90dvh] max-h-[900px] w-[min(96vw,1280px)] max-w-[min(96vw,1280px)] flex-col gap-0 overflow-hidden p-0",
            "sm:max-w-[min(96vw,1280px)]",
          )}
        >
          <DialogHeader className="sr-only">
            <DialogTitle>{NODE_META.send_template.label}</DialogTitle>
            <DialogDescription>{node.node_key}</DialogDescription>
          </DialogHeader>
          <NodeEditPanelBody
            node={node}
            allNodes={allNodes}
            triggerType={triggerType}
            triggerConfig={triggerConfig}
            onUpdateConfig={onUpdateConfig}
            onRename={onRename}
            onDuplicate={onDuplicate}
            onDelete={onDelete}
            onClose={onClose}
          />
        </DialogContent>
      </Dialog>
    );
  }

  if (!node) {
    return (
      <Sheet open={open} onOpenChange={(v) => !v && onClose()}>
        <SheetContent side="right" className="data-[side=right]:w-full data-[side=right]:sm:max-w-none data-[side=right]:lg:w-[40vw]" />
      </Sheet>
    );
  }

  const resolvedType = resolveNodeType(node.node_type);
  const meta = nodeMetaFor(node.node_type);
  const c = nodeColorsFor(node.node_type);
  return (
    <Sheet open={open} onOpenChange={(v) => !v && onClose()}>
      <SheetContent
        side="right"
        className="border-border bg-popover flex min-w-0 flex-col gap-0 overflow-hidden border-l p-0 data-[side=right]:w-full data-[side=right]:sm:max-w-none data-[side=right]:lg:w-[40vw]"
      >
        <SheetHeader className="border-border shrink-0 flex-row items-center gap-3 space-y-0 border-b px-4 py-4 pr-12 sm:pl-5">
          <NodeIconChip type={resolvedType} size={36} iconSize={18} />
          <div className="min-w-0 flex-1">
            <SheetTitle className="flex flex-wrap items-center gap-2 text-[11px] font-semibold tracking-wider uppercase">
              <span style={{ color: c.text }}>{meta.label}</span>
              {isEntry && (
                <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 text-[9px] font-semibold tracking-wider text-emerald-300 uppercase">
                  {t('badgeEntry')}
                </span>
              )}
            </SheetTitle>
            <SheetDescription className="text-muted-foreground mt-0.5 text-xs">
              {meta.blurb}
            </SheetDescription>
            <NodeKeyField
              nodeKey={node.node_key}
              onRename={onRename}
              className="mt-2"
            />
          </div>
        </SheetHeader>

        <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-3 overflow-y-auto px-4 py-4 sm:px-5">
          <NodeConfigForm
            node={node}
            allNodes={allNodes}
            showAdvanced={false}
            onUpdateConfig={onUpdateConfig}
            onReplaceNode={onReplaceNode}
            triggerType={triggerType}
            triggerConfig={triggerConfig}
          />
        </div>

        <SheetFooter className="border-border shrink-0 border-t px-4 py-3 sm:flex-row sm:flex-wrap sm:justify-between sm:px-5">
          <div className="flex flex-wrap items-center gap-1">
            {!isEntry ? (
              <Button variant="ghost" size="sm" onClick={onSetEntry}>
                {t('setAsEntry')}
              </Button>
            ) : (
              <span />
            )}
            <Button variant="ghost" size="sm" onClick={onDuplicate}>
              <Copy className="h-3.5 w-3.5" />
              Duplicate
            </Button>
          </div>
          <Button
            variant="ghost"
            size="sm"
            onClick={onDelete}
            className="text-red-400 hover:bg-red-500/10 hover:text-red-300"
          >
            <Trash2 className="h-3.5 w-3.5" />
            {t('deleteNode')}
          </Button>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}

// ============================================================
// Floating add-node button — bottom-right of the canvas. Mirrors
// the list view's AddNodeButton (same dropdown menu, same NodeType
// list, same icons via NODE_META) but drops the new node into the
// center of the visible viewport rather than appending to a list.
// ============================================================

const ADD_NODE_TYPES: NodeType[] = [
  'recover_checkout',
  'collect_payment',
  'send_message',
  'send_list',
  'send_media',
  'send_product',
  'send_catalog',
  'send_template',
  'collect_input',
  'send_address',
  'send_flow',
  'condition',
  'switch',
  'set_tag',
  'wait',
  'send_webhook',
  'update_contact_field',
  'assign_conversation',
  'shopify_order_tag',
  'create_deal',
  'close_conversation',
  'ai_agent',
  'handoff',
  'end',
];

function CanvasAddNodeButton({ t }: { t: ReturnType<typeof useTranslations> }) {
  const reactFlow = useReactFlow();
  const { addNode, updateNodePosition } = useFlowEditor();

  const handleAdd = (type: NodeType) => {
    const key = addNode(type);
    // Place the new node at the visible canvas center. The Panel's
    // own DOM lives inside ReactFlow so we can climb up to find the
    // .react-flow root and read its bounding rect. If we can't find
    // it (test envs, etc.), addNode's default (0, 0) is the fallback
    // and the user can drag the node into view.
    const root = document.querySelector('.react-flow') as HTMLElement | null;
    if (!root) return;
    const rect = root.getBoundingClientRect();
    const center = reactFlow.screenToFlowPosition({
      x: rect.left + rect.width / 2,
      y: rect.top + rect.height / 2,
    });
    // NODE_WIDTH / NODE_HEIGHT are the dagre layout defaults; offset
    // so the card sits visually centered rather than top-left at the
    // viewport center.
    updateNodePosition(
      key,
      center.x - NODE_WIDTH / 2,
      center.y - NODE_HEIGHT / 2
    );
  };

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        className="bg-primary text-primary-foreground hover:bg-primary-hover inline-flex items-center gap-1.5 rounded-lg px-3.5 py-2 text-[13px] font-medium shadow-[0_6px_20px_-8px_rgba(0,0,0,0.5)] transition-colors"
        aria-label={t('addNode')}
      >
        <Plus className="h-4 w-4" />
        {t('addNode')}
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="start"
        className="border-border bg-popover w-[268px] p-1.5"
      >
        {groupNodeTypesByCategory(ADD_NODE_TYPES).map((group, i) => (
          // DropdownMenuGroup (base-ui Menu.Group) is REQUIRED: the
          // DropdownMenuLabel below is base-ui's Menu.GroupLabel, which
          // throws at render without a Menu.Group ancestor. A plain <div>
          // here crashed the page when this menu opened (issue #336).
          <Fragment key={group.id}>
            {i > 0 && <DropdownMenuSeparator />}
            <DropdownMenuGroup>
              <DropdownMenuLabel className="text-muted-foreground px-2 py-1.5 text-[11px] font-semibold tracking-wider uppercase">
                {t(`categories.${group.id}`)}
              </DropdownMenuLabel>
              {group.types.map((t_type) => {
                const meta = NODE_META[t_type];
                return (
                  <DropdownMenuItem
                    key={t_type}
                    onClick={() => handleAdd(t_type)}
                    className="gap-3 py-2"
                  >
                    <NodeIconChip
                      type={t_type}
                      size={28}
                      iconSize={16}
                      className="rounded-md"
                    />
                    <span className="flex flex-col">
                      <span className="text-popover-foreground text-[13px] font-semibold">
                        {meta.label}
                      </span>
                      <span className="text-muted-foreground text-[11.5px]">
                        {meta.blurb}
                      </span>
                    </span>
                  </DropdownMenuItem>
                );
              })}
            </DropdownMenuGroup>
          </Fragment>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
