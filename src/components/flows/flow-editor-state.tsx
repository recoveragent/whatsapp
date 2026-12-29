"use client";

/**
 * Single source of truth for the flow editor's state.
 *
 * Both views (list and canvas) read and mutate the same `BuilderState`
 * via `useFlowEditor()`. The provider mounts once inside
 * `FlowEditorShell`, so toggling views never resets unsaved edits.
 *
 * What lives here:
 *   - `BuilderState` shape (header fields, trigger config, exit
 *     conditions, nodes).
 *   - Dirty / saving / activating flags so the header save button
 *     and the beforeunload guard share the same source.
 *   - All mutations: name / description / trigger / exit_config /
 *     fallback, addNode / duplicateNode / updateNode / updateNodeConfig /
 *     updateNodePosition / removeNode, setEntryNodeId.
 *   - Side effects: save (PUT), setStatus (POST /activate),
 *     deleteFlow (DELETE then router.push).
 *   - Validation issues + the canActivate boolean.
 *
 * What does NOT live here:
 *   - List-view UI state (expanded card set, scroll refs,
 *     flash-on-jump) — those are list-only and stay in
 *     `flow-builder.tsx`.
 *   - Canvas-view UI state (selected node id, side-sheet open) —
 *     those are canvas-only and stay in `flow-canvas.tsx`.
 *
 * `removeNode` does NOT auto-clean inbound edges. The list-view's
 * NodeKeySelect dropdowns and the validator both surface dangling
 * `next_node_key` references; that visibility is enough for v1. PR 2b
 * (canvas delete via keyboard) will revisit if the canvas adds an
 * implicit-delete affordance that's easier to trip accidentally.
 */

import { DEFAULT_CATALOG_BODY } from "@/lib/whatsapp/catalog-message";
import { buttonRoutesFromConfig } from "@/lib/flows/template-response-trigger";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";

import {
  validateFlowForActivation,
  type ValidationIssue,
} from "@/lib/flows/validate";
import { useTranslations } from "next-intl";
import { renameNodeReferences, unlinkNodeReferences } from "@/lib/flows/edges";
import type { FlowNodeRow, FlowRow } from "@/lib/flows/types";
import type { FlowTriggerType } from "@/lib/flows/trigger-types";
import {
  selectedShipmentStatuses,
  shipmentRoutesFromConfig,
} from "@/lib/flows/trigger-types";
import { defaultFlowWebhookConfig } from "@/lib/flows/webhook-config";
import { parseExitConfig } from "@/lib/flows/exit-conditions";
import { NODE_META, slugify, type BuilderNode, type NodeType } from "./shared";

// ============================================================
// State shape
// ============================================================

export interface BuilderState {
  name: string;
  description: string;
  trigger_type: FlowTriggerType;
  trigger_config: Record<string, unknown>;
  exit_config: import("@/lib/flows/exit-conditions").FlowExitConfig;
  entry_node_id: string | null;
  status: FlowRow["status"];
  nodes: BuilderNode[];
}

export interface FlowEditorContextValue {
  /** Immutable post-load envelope: id, created_at, fallback_policy, etc. */
  flow: FlowRow;

  // Authored state
  state: BuilderState;
  /**
   * Dirty-tracking React setState. Flips `dirty` on every call. Used
   * by the list view's existing subcomponents (Header, TriggerPanel)
   * which mutate multiple fields atomically — granular setters below
   * would force them to fan out the update.
   */
  setState: (
    updaterOrValue:
      | BuilderState
      | ((prev: BuilderState) => BuilderState),
  ) => void;
  dirty: boolean;
  saving: boolean;
  activating: boolean;
  issues: ValidationIssue[];
  canActivate: boolean;

  // Node mutations. addNode / duplicateNode return the generated key
  // so the caller (a NodeCard "Add" button or canvas "+" button) can
  // scroll to / focus / open the new node.
  addNode: (type: NodeType) => string;
  /** Deep-clone a node (config + offset position). Does not change entry. */
  duplicateNode: (key: string) => string | null;
  updateNode: (key: string, patch: Partial<BuilderNode>) => void;
  /** Rename a node key and rewrite inbound edge references. Returns the new key, or null on failure. */
  renameNode: (oldKey: string, rawNewKey: string) => string | null;
  updateNodeConfig: (key: string, patch: Record<string, unknown>) => void;
  updateNodePosition: (key: string, x: number, y: number) => void;
  updateNodePositions: (
    positions: Record<string, { x: number; y: number }>,
  ) => void;
  removeNode: (key: string) => void;

  // Actions
  save: () => Promise<boolean>;
  setStatus: (status: BuilderState["status"]) => Promise<void>;
  deleteFlow: () => Promise<void>;

  /**
   * Transient "look here" signal. Set when the validation panel's
   * issue is clicked — both views subscribe: list scrolls the row
   * into view and flashes its border, canvas pans the viewport to
   * the node and flashes its card. Auto-clears after 1600ms so the
   * flash is a one-shot.
   *
   * Lives in context (not local view state) so the panel can be
   * rendered ONCE in the shell and trigger flashes in whichever
   * view is currently mounted, without per-view plumbing.
   */
  flashKey: string | null;
  requestFlash: (key: string) => void;
}

// ============================================================
// Helpers — node_key generation + per-type default configs
// ============================================================

export function uniqueNodeKey(base: string, existing: BuilderNode[]): string {
  if (!existing.some((n) => n.node_key === base)) return base;
  let i = 2;
  while (existing.some((n) => n.node_key === `${base}_${i}`)) i += 1;
  return `${base}_${i}`;
}

/** Offset applied so a clone doesn't stack exactly on its source. */
const DUPLICATE_OFFSET_PX = 48;

/**
 * Pure helper for cloning a builder node. Keeps outbound edge targets
 * so the copy can be reused as a starting point for a similar branch;
 * generates a fresh `node_key` from the type label (same as addNode).
 */
export function buildDuplicatedNode(
  src: BuilderNode,
  existing: BuilderNode[],
): BuilderNode {
  const meta = NODE_META[src.node_type];
  const base = slugify(meta.label, src.node_type);
  return {
    node_key: uniqueNodeKey(base, existing),
    node_type: src.node_type,
    config: structuredClone(src.config),
    position_x: Math.round((src.position_x ?? 0) + DUPLICATE_OFFSET_PX),
    position_y: Math.round((src.position_y ?? 0) + DUPLICATE_OFFSET_PX),
  };
}

export function defaultConfigFor(type: NodeType): Record<string, unknown> {
  switch (type) {
    case "recover_checkout":
      return { action: 'prepare_cod', cod_mode: 'checkout', ready_next: '', checkout_next: '', failed_next: '' };
    case "collect_payment":
      return { provider: "razorpay", currency: "INR", amount: 199, description: "Order advance", expiry_hours: 24, reminder_minutes: 60, max_reminders: 2, request_template: { template_name: "", language: "en_US", variables: {}, next_node_key: "" }, reminder_template: { template_name: "", language: "en_US", variables: {}, next_node_key: "" }, paid_next: "", expired_next: "", failed_next: "" };
    case "start":
      return { next_node_key: "" };
    case "send_message":
      return { text: "", next_node_key: "" };
    case "send_buttons":
      return {
        text: "",
        buttons: [{ reply_id: "yes", title: "Yes", next_node_key: "" }],
      };
    case "send_list":
      return {
        text: "",
        button_label: "View options",
        sections: [
          {
            title: "",
            rows: [
              { reply_id: "row_1", title: "Option 1", next_node_key: "" },
            ],
          },
        ],
      };
    case "send_media":
      return {
        media_type: "image",
        media_url: "",
        caption: "",
        filename: "",
        next_node_key: "",
      };
    case "send_product":
      return {
        product_source: "fixed",
        shopify_variant_id: "",
        product_title: "",
        variant_id_var: "shopify_variant_id",
        quantity: 1,
        next_node_key: "",
      };
    case "send_catalog":
      return {
        mode: "catalog",
        body_text: DEFAULT_CATALOG_BODY,
        header_text: "",
        footer_text: "",
        products: [],
        next_node_key: "",
      };
    case "collect_input":
      return {
        prompt_text: "",
        var_key: "answer",
        next_node_key: "",
      };
    case "send_address":
      return {
        body_text: "Please share your delivery address.",
        country: "IN",
        var_key: "address",
        header_text: "",
        footer_text: "",
        prefill_from_shopify: true,
        next_node_key: "",
      };
    case "send_flow":
      return {
        body_text: "Please fill out this quick form.",
        flow_id: "",
        flow_cta: "Open form",
        flow_message_version: "3",
        flow_screen: "",
        var_key: "form",
        header_text: "",
        footer_text: "",
        next_node_key: "",
      };
    case "condition":
      return {
        subject: "var",
        subject_key: "",
        operator: "equals",
        value: "",
        true_next: "",
        false_next: "",
      };
    case "switch":
      return {
        branches: [
          {
            branch_id: "case_1",
            label: "Case 1",
            subject: "var",
            subject_key: "",
            operator: "equals",
            value: "",
            next_node_key: "",
          },
        ],
        default_next: "",
      };
    case "shopify_order_tag":
      return { mode: "add", tags: "", next_node_key: "" };
    case "set_tag":
      return { mode: "add", tag_id: "", next_node_key: "" };
    case "handoff":
      return { note: "" };
    case "ai_agent":
      return { goal: "", respond_now: true };
    case "send_template":
      return { template_name: "", language: "en_US", variables: {}, buttons: [], next_node_key: "" };
    case "wait":
      return { amount: 1, unit: "hours", next_node_key: "" };
    case "send_webhook":
    case "http_fetch":
      return { url: "", headers: {}, body_template: "", next_node_key: "" };
    case "update_contact_field":
      return { fields: [{ field: "name", value: "" }], next_node_key: "" };
    case "assign_conversation":
      return { mode: "round_robin", next_node_key: "" };
    case "create_deal":
      return { pipeline_id: "", stage_id: "", title: "{{ vars.name }}", value: 0, next_node_key: "" };
    case "close_conversation":
      return { next_node_key: "" };
    case "end":
      return {};
  }
}

export function applyNodePositions(
  nodes: BuilderNode[],
  positions: Record<string, { x: number; y: number }>,
): BuilderNode[] {
  return nodes.map((n) => {
    const next = positions[n.node_key];
    return next
      ? {
          ...n,
          position_x: Math.round(next.x),
          position_y: Math.round(next.y),
        }
      : n;
  });
}

// ============================================================
// Context
// ============================================================

const FlowEditorCtx = createContext<FlowEditorContextValue | null>(null);

export function useFlowEditor(): FlowEditorContextValue {
  const ctx = useContext(FlowEditorCtx);
  if (!ctx) {
    throw new Error(
      "useFlowEditor must be called inside <FlowEditorProvider>",
    );
  }
  return ctx;
}

// ============================================================
// Provider
// ============================================================

interface ProviderProps {
  initialFlow: FlowRow;
  initialNodes: FlowNodeRow[];
  children: ReactNode;
  saveUrl?: string;
}

export function FlowEditorProvider({
  initialFlow,
  initialNodes,
  children,
  saveUrl,
}: ProviderProps) {
  const router = useRouter();
  const t = useTranslations("Flows.editorState");

  const [state, setStateRaw] = useState<BuilderState>(() => ({
    name: initialFlow.name,
    description: initialFlow.description ?? "",
    trigger_type: initialFlow.trigger_type,
    trigger_config: initialFlow.trigger_config as Record<string, unknown>,
    exit_config: parseExitConfig(initialFlow.exit_config),
    entry_node_id: initialFlow.entry_node_id,
    status: initialFlow.status,
    nodes: initialNodes.map((n) => ({
      node_key: n.node_key,
      node_type: n.node_type as NodeType,
      config: n.config as Record<string, unknown>,
      position_x: n.position_x,
      position_y: n.position_y,
    })),
  }));

  const [saving, setSaving] = useState(false);
  const [activating, setActivating] = useState(false);
  // dirty flips on user edits; status-only updates (after the activate
  // API succeeds) use setStateRaw so they don't falsely re-flag the
  // form as dirty.
  const [dirty, setDirty] = useState(false);
  const setState = useCallback<typeof setStateRaw>((updaterOrValue) => {
    setDirty(true);
    setStateRaw((previous) => {
      const next = typeof updaterOrValue === "function"
        ? updaterOrValue(previous)
        : updaterOrValue;
      // Trigger forms can replace their entire config when the type changes.
      // Canvas placement belongs to the flow, so retain it across those edits.
      if (previous.trigger_config.canvas_position !== undefined &&
          next.trigger_config.canvas_position === undefined) {
        return { ...next, trigger_config: { ...next.trigger_config, canvas_position: previous.trigger_config.canvas_position } };
      }
      return next;
    });
  }, []);

  // Cross-view "look here" signal (see FlowEditorContextValue docs).
  // Tracked via a ref alongside state so a rapid second click on a
  // different issue cancels the previous timeout instead of letting
  // the first flash linger past the new one.
  const [flashKey, setFlashKey] = useState<string | null>(null);
  const flashTimeoutRef = useRef<number | null>(null);
  const requestFlash = useCallback((key: string) => {
    if (flashTimeoutRef.current !== null) {
      window.clearTimeout(flashTimeoutRef.current);
    }
    setFlashKey(key);
    flashTimeoutRef.current = window.setTimeout(() => {
      setFlashKey(null);
      flashTimeoutRef.current = null;
    }, 1600);
  }, []);
  useEffect(
    () => () => {
      if (flashTimeoutRef.current !== null) {
        window.clearTimeout(flashTimeoutRef.current);
      }
    },
    [],
  );

  // Browser-level reload / tab-close / external-link guard. SPA
  // navigation (sidebar links, back button) isn't covered — Next 16
  // routes through the App Router and beforeunload doesn't fire on
  // client-side route changes. That's a follow-up; this catches the
  // accidental refresh / closed-window class of data loss.
  useEffect(() => {
    if (!dirty) return;
    const handler = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      // Modern browsers ignore the return value but require something
      // truthy to actually show the native prompt.
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", handler);
    return () => window.removeEventListener("beforeunload", handler);
  }, [dirty]);

  // ---- Validation ----
  const issues = useMemo<ValidationIssue[]>(
    () =>
      validateFlowForActivation(
        {
          name: state.name,
          trigger_type: state.trigger_type,
          trigger_config: state.trigger_config,
          exit_config: state.exit_config,
          entry_node_id: state.entry_node_id,
        },
        state.nodes,
      ),
    [state],
  );
  const canActivate = useMemo(
    () => issues.every((i) => i.severity !== "error"),
    [issues],
  );

  // ---- Save (PUT) ----
  const save = useCallback(async (): Promise<boolean> => {
    setSaving(true);
    try {
      const res = await fetch(saveUrl ?? `/api/flows/${initialFlow.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: state.name,
          description: state.description || null,
          trigger_type: state.trigger_type,
          trigger_config: state.trigger_config,
          exit_config: state.exit_config,
          entry_node_id: state.entry_node_id,
          nodes: state.nodes,
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(json.error ?? `Save failed: ${res.status}`);
      }
      if (json.flow?.trigger_config) {
        setStateRaw((s) => ({
          ...s,
          trigger_config: json.flow.trigger_config as Record<string, unknown>,
        }));
      }
      setDirty(false);
      toast.success(t("saved"));
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Save failed";
      toast.error(msg);
      return false;
    } finally {
      setSaving(false);
    }
  }, [initialFlow.id, saveUrl, state, t]);

  // ---- Activate / Pause / Archive ----
  const setStatus = useCallback(
    async (next: BuilderState["status"]) => {
      if (next === "active" && !canActivate) {
        toast.error(t("fixIssues"));
        return;
      }
      setActivating(true);
      try {
        // Always save first so the activation validator sees the
        // latest state — the user shouldn't have to remember "save
        // then activate".
        if (next === "active") {
          const saved = await save();
          if (!saved) {
            throw new Error("Save failed — fix the issues and try activating again.");
          }
        }
        const res = await fetch(`/api/flows/${initialFlow.id}/activate`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ status: next }),
        });
        if (!res.ok) {
          const json = await res.json().catch(() => ({}));
          throw new Error(json.error ?? `Status update failed: ${res.status}`);
        }
        setStateRaw((s) => ({ ...s, status: next }));
        toast.success(
          next === "active"
            ? t("statusActivated")
            : next === "archived"
              ? t("statusArchived")
              : t("statusDraft")
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Status update failed";
        toast.error(msg);
      } finally {
        setActivating(false);
      }
    },
    [canActivate, save, initialFlow.id],
  );

  // ---- Delete ----
  const deleteFlow = useCallback(async () => {
    const yes = window.confirm(
      `Delete "${state.name}"? Any active runs end immediately. This can't be undone.`,
    );
    if (!yes) return;
    try {
      const res = await fetch(`/api/flows/${initialFlow.id}`, {
        method: "DELETE",
      });
      if (!res.ok) throw new Error(`Delete failed: ${res.status}`);
      router.push("/flows");
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Delete failed";
      toast.error(msg);
    }
  }, [initialFlow.id, router, state.name]);

  // ---- Node mutations ----
  const updateNode = useCallback(
    (key: string, patch: Partial<BuilderNode>) => {
      setState((s) => ({
        ...s,
        nodes: s.nodes.map((n) =>
          n.node_key === key ? { ...n, ...patch } : n,
        ),
      }));
    },
    [setState],
  );

  const renameNode = useCallback(
    (oldKey: string, rawNewKey: string): string | null => {
      const newKey = slugify(rawNewKey, oldKey);
      if (!newKey || newKey === oldKey) return oldKey;

      let rejected = false;
      setState((s) => {
        if (!s.nodes.some((n) => n.node_key === oldKey)) return s;
        if (s.nodes.some((n) => n.node_key === newKey && n.node_key !== oldKey)) {
          rejected = true;
          return s;
        }

        const routes = { ...shipmentRoutesFromConfig(s.trigger_config) };
        for (const [status, next] of Object.entries(routes)) {
          if (next === oldKey) routes[status] = newKey;
        }
        const buttonRoutes = { ...buttonRoutesFromConfig(s.trigger_config) };
        for (const [label, next] of Object.entries(buttonRoutes)) {
          if (next === oldKey) buttonRoutes[label] = newKey;
        }

        return {
          ...s,
          nodes: renameNodeReferences(s.nodes, oldKey, newKey),
          entry_node_id: s.entry_node_id === oldKey ? newKey : s.entry_node_id,
          trigger_config: {
            ...s.trigger_config,
            shipment_routes: routes,
            ...(Object.keys(buttonRoutes).length > 0 ||
            s.trigger_config.button_routes
              ? { button_routes: buttonRoutes }
              : {}),
          },
        };
      });

      if (rejected) {
        toast.error(`Node name "${newKey}" is already in use.`);
        return null;
      }
      return newKey;
    },
    [setState],
  );

  const updateNodeConfig = useCallback(
    (key: string, configPatch: Record<string, unknown>) => {
      setState((s) => ({
        ...s,
        nodes: s.nodes.map((n) =>
          n.node_key === key
            ? { ...n, config: { ...n.config, ...configPatch } }
            : n,
        ),
      }));
    },
    [setState],
  );

  const updateNodePosition = useCallback(
    (key: string, x: number, y: number) => {
      setState((s) => ({
        ...s,
        nodes: s.nodes.map((n) =>
          n.node_key === key
            ? { ...n, position_x: Math.round(x), position_y: Math.round(y) }
            : n,
        ),
      }));
    },
    [setState],
  );

  const updateNodePositions = useCallback(
    (positions: Record<string, { x: number; y: number }>) => {
      // Initial Dagre layout hydration should not dirty the editor:
      // opening a legacy all-zero flow must not enable Save or arm
      // beforeunload before the user actually edits anything.
      setStateRaw((s) => ({
        ...s,
        nodes: applyNodePositions(s.nodes, positions),
      }));
    },
    [],
  );

  const addNode = useCallback(
    (type: NodeType): string => {
      const meta = NODE_META[type];
      const base = slugify(meta.label, type);
      let createdKey = base;
      setState((s) => {
        const node_key = uniqueNodeKey(base, s.nodes);
        createdKey = node_key;
        const next: BuilderNode = {
          node_key,
          node_type: type,
          config: defaultConfigFor(type),
        };
        if (
          (type === 'condition' || type === 'switch') &&
          s.trigger_type.startsWith('shopify_')
        ) {
          const checkout = s.trigger_type.includes('checkout');
          const predicate = {
            subject: checkout ? 'shopify_checkout' : 'shopify_order',
            subject_key: checkout ? 'total' : 'payment_status',
            operator: checkout ? 'gte' : 'equals',
            value: checkout ? '0' : 'paid',
            data_source: 'snapshot',
          };
          if (type === 'condition')
            next.config = { ...next.config, ...predicate };
          else
            next.config = {
              ...next.config,
              branches: [
                {
                  branch_id: 'case_1',
                  label: 'Case 1',
                  next_node_key: '',
                  ...predicate,
                },
              ],
            };
        }
        return {
          ...s,
          nodes: [...s.nodes, next],
          entry_node_id:
            selectedShipmentStatuses(s.trigger_config).length > 0
              ? s.entry_node_id
              : (s.entry_node_id ?? node_key),
        };
      });
      return createdKey;
    },
    [setState],
  );

  const duplicateNode = useCallback(
    (key: string): string | null => {
      let createdKey: string | null = null;
      setState((s) => {
        const src = s.nodes.find((n) => n.node_key === key);
        if (!src) return s;
        const clone = buildDuplicatedNode(src, s.nodes);
        createdKey = clone.node_key;
        return { ...s, nodes: [...s.nodes, clone] };
      });
      return createdKey;
    },
    [setState],
  );

  const removeNode = useCallback(
    (key: string) => {
      // Auto-unlink inbound references so canvas / list deletes don't
      // leave dangling arrows behind that the validator would flag.
      // Cleared refs become "" (the "no target picked" sentinel the
      // builder forms already use).
      setState((s) => {
        const routes = { ...shipmentRoutesFromConfig(s.trigger_config) };
        for (const [status, next] of Object.entries(routes)) {
          if (next === key) delete routes[status];
        }
        const buttonRoutes = { ...buttonRoutesFromConfig(s.trigger_config) };
        for (const [label, next] of Object.entries(buttonRoutes)) {
          if (next === key) delete buttonRoutes[label];
        }
        return {
          ...s,
          nodes: unlinkNodeReferences(
            s.nodes.filter((n) => n.node_key !== key),
            key,
          ),
          entry_node_id: s.entry_node_id === key ? null : s.entry_node_id,
          trigger_config: {
            ...s.trigger_config,
            shipment_routes: routes,
            ...(Object.keys(buttonRoutes).length > 0 ||
            s.trigger_config.button_routes
              ? { button_routes: buttonRoutes }
              : {}),
          },
        };
      });
    },
    [setState],
  );

  const value = useMemo<FlowEditorContextValue>(
    () => ({
      flow: initialFlow,
      state,
      setState,
      dirty,
      saving,
      activating,
      issues,
      canActivate,
      addNode,
      duplicateNode,
      updateNode,
      renameNode,
      updateNodeConfig,
      updateNodePosition,
      updateNodePositions,
      removeNode,
      save,
      setStatus,
      deleteFlow,
      flashKey,
      requestFlash,
    }),
    [
      initialFlow,
      state,
      setState,
      dirty,
      saving,
      activating,
      issues,
      canActivate,
      addNode,
      duplicateNode,
      updateNode,
      renameNode,
      updateNodeConfig,
      updateNodePosition,
      updateNodePositions,
      removeNode,
      save,
      setStatus,
      deleteFlow,
      flashKey,
      requestFlash,
    ],
  );

  return <FlowEditorCtx.Provider value={value}>{children}</FlowEditorCtx.Provider>;
}
