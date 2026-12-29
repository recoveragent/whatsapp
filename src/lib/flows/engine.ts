import { executeCheckoutRecovery } from './execute-checkout-recovery';
import {
  matchesTemplateResponseTrigger,
  parseTemplateResponseConfig,
  resolveTemplateResponseStartKey,
} from './template-response-trigger';
import { assertNoOrderSinceRecoveryStarted, confirmRecoveryCod, refreshStaleCodQuote, RecoveryAlreadyOrderedError } from '@/lib/shopify/recovery-orders';
import { withoutVariableFallbacks } from './variable-fallback';
import { beginPaymentCollection } from "@/lib/payments/collect-payment";
import { releaseCheckoutPayment } from "@/lib/payments/release-checkout-payment";
/**
 * Flow runner.
 *
 * The single entry point `dispatchInboundToFlows` is called by the
 * WhatsApp webhook on every inbound message *for an account that has
 * opted into the Flows beta*. It decides whether the message belongs
 * to an active conversation flow (advance it) or matches the entry
 * trigger of an active flow (start a new run) — and reports back to
 * the webhook so the webhook knows whether to also fire automations.
 *
 * Architecture in a sentence: the runner walks the customer through
 * a DB-stored node graph, suspending only at nodes that need
 * customer input. Each tap or text reply wakes it back up.
 *
 * What lives here vs elsewhere:
 *   - Pure decision logic (which button matched, where to advance to,
 *     when to fallback) — here.
 *   - DB shape (table reads/writes) — here.
 *   - Meta API calls — `meta-send.ts` (engineSendInteractive*).
 *   - Policy resolution (reprompt vs handoff vs end) — `fallback.ts`.
 *   - Type definitions — `types.ts`.
 *
 * Concurrency model:
 *   - Idempotency on `meta_message_id`: the runner refuses to advance
 *     an active run twice for the same Meta message — protects against
 *     Meta's retries.
 *   - Optimistic UPDATE with `current_node_key` precondition: two
 *     simultaneous taps for the same run collide at the DB layer; the
 *     second is a no-op.
 *   - `external_idempotency_key` on flow_runs: duplicate external
 *     webhook deliveries for the same order/event return the existing
 *     run instead of starting a second copy of the same flow.
 *   - Multiple active runs per contact are allowed; inbound replies
 *     are routed to the run whose current node matches the message.
 */

import { createHash } from "node:crypto";
import { sendProductNode } from "@/lib/shopify/send-product-node";
import { sendCatalog } from "@/lib/whatsapp/send-catalog";
import { supabaseAdmin } from "./admin-client";
import { compareCondition } from "./conditions";
import { createConditionEvaluator } from "./condition-runtime";
import {
  engineSendInteractiveButtons,
  engineSendInteractiveList,
  engineSendMedia,
  engineSendText,
  engineSendAddressMessage,
  engineSendFlowMessage,
} from "./meta-send";
import { decideFallback, resolveFallbackPolicy } from "./fallback";
import { ensureFlowOutboundPersisted } from "./backfill-outbound-prompt";
import { ensureConversation } from "@/lib/shopify/ensure-contact";
import { addContactTagAndDispatch } from "@/lib/contacts/tag-events";
import { removeContactTag } from "@/lib/contacts/tag-write";
import { handOffRunToAiAgent } from "./ai-agent-node";
import { insertConversationStatusMessage } from "@/lib/inbox/status-system-message";
import {
  type AiAgentNodeConfig,
  type CollectInputNodeConfig,
  type ConditionNodeConfig,
  type DispatchInboundInput,
  type DispatchInboundResult,
  type FlowNodeRow,
  type FlowRow,
  type FlowRunRow,
  type ParsedInbound,
  type SendAddressNodeConfig,
  type SendFlowNodeConfig,
  type SendButtonsNodeConfig,
  type SendListNodeConfig,
  type SendMediaNodeConfig,
  type SendCatalogNodeConfig,
  type SendProductNodeConfig,
  type SendMessageNodeConfig,
  type SetTagNodeConfig,
  type StartNodeConfig,
  type SwitchNodeConfig,
  type KeywordTriggerConfig,
} from "./types";
import { addressReplyToFlowVar } from "@/lib/whatsapp/address-message";
import { flowFormReplyToFlowVar } from "@/lib/whatsapp/flow-form-message";
import { cartFlowVars } from "@/lib/whatsapp/cart-order";
import { resolveShopifyAddressPrefill } from "./shopify-address-prefill";
import {
  executeExtendedNode,
  enqueueFlowWait,
  isExtendedNodeType,
  resolveFlowInterpolationVars,
} from "./extended-nodes";
import {
  applyFlowExitEventWithClient,
} from "./apply-exit";
import {
  buildExternalIdempotencyKey,
  isExternalIdempotencyConflict,
} from "./external-idempotency";
import {
  parseFlowFormToken,
  pickSuspendingRunForFallback,
  routeInboundToActiveRun,
  type InboundRunCandidate,
} from "./inbound-router";
import { parseExitConfig, exitConfigMatchesEvent } from "./exit-conditions";
import { resolveFlowStartNodeKey } from "./trigger-types";
import {
  cancelAllReplyTimeouts,
  isSuspendingNodeType,
  parseReplyTimeout,
  scheduleReplyTimeout,
} from "./reply-timeout";

// ============================================================
// Pure helpers — extracted so engine.test.ts can exercise them
// without a Supabase / Meta mock.
// ============================================================

function normalizeQuickReplyLabel(value: string | undefined): string {
  return (value ?? "").trim().toLowerCase();
}

function sendTemplateButtonsMatch(
  buttons: Array<{
    reply_id?: string;
    title?: string;
    next_node_key?: string;
  }>,
  reply_id: string,
  reply_title?: string,
): string | null {
  const candidates = [reply_id, reply_title]
    .map(normalizeQuickReplyLabel)
    .filter(Boolean);
  if (candidates.length === 0) return null;

  const hit = buttons.find((b) => {
    const labels = [b.reply_id, b.title]
      .map(normalizeQuickReplyLabel)
      .filter(Boolean);
    return labels.some((label) => candidates.includes(label));
  });
  const next = hit?.next_node_key?.trim();
  return next ? next : null;
}

/**
 * Given a node + the customer's reply_id, return the next_node_key
 * to advance to, or `null` if no option matches.
 */
export function matchReplyId(
  node: { node_type: string; config: Record<string, unknown> },
  reply_id: string,
  reply_title?: string,
): string | null {
  if (node.node_type === "send_buttons") {
    const cfg = node.config as unknown as SendButtonsNodeConfig;
    const hit = cfg.buttons?.find((b) => b.reply_id === reply_id);
    return hit?.next_node_key ?? null;
  }
  if (node.node_type === "send_list") {
    const cfg = node.config as unknown as SendListNodeConfig;
    for (const section of cfg.sections ?? []) {
      const hit = section.rows?.find((r) => r.reply_id === reply_id);
      if (hit) return hit.next_node_key;
    }
    return null;
  }
  if (node.node_type === "send_template") {
    const buttons = Array.isArray(
      (node.config as { buttons?: unknown }).buttons,
    )
      ? ((node.config as {
          buttons: Array<{
            reply_id?: string;
            title?: string;
            next_node_key?: string;
          }>;
        }).buttons)
      : [];
    return sendTemplateButtonsMatch(buttons, reply_id, reply_title);
  }
  return null;
}

/**
 * Case-insensitive contains/exact match against a list of keywords.
 * Used by the trigger evaluator. Stable enough that the v3 builder
 * UI can preview matches by passing canned strings.
 */
export function matchesKeywordTrigger(
  text: string,
  cfg: KeywordTriggerConfig,
): boolean {
  if (!text || !cfg.keywords?.length) return false;
  const matchType = cfg.match_type ?? "exact";
  const haystack = cfg.case_sensitive ? text : text.toLowerCase();
  for (const raw of cfg.keywords) {
    if (!raw) continue;
    const needle = cfg.case_sensitive ? raw : raw.toLowerCase();
    if (matchType === "exact" ? haystack === needle : haystack.includes(needle)) {
      return true;
    }
  }
  return false;
}

/**
 * The strings an inbound message offers to a flow's *entry* trigger.
 *
 * Typed text offers itself. A button / list tap offers two: the visible
 * title — what the customer would have typed had the button not been
 * there — and the stable reply_id, because the automation engine's
 * `interactive_reply` trigger routes on the id, so an author moving a
 * menu into a flow reaches for the same value.
 *
 * Matching the id does mean a keyword that happens to be a substring of
 * an id can fire (ids are author-controlled slugs, defaulting to
 * `btn_1`). That is the same substring semantic keyword triggers
 * already have for typed text, and the alternative — ignoring the id —
 * silently breaks the author who keyed on it.
 */
export function entryTriggerTexts(message: ParsedInbound): string[] {
  if (message.kind === "text") return [message.text];
  if (message.kind === "interactive_reply") {
    return [...new Set([message.reply_title, message.reply_id])].filter(
      (v): v is string => Boolean(v && v.trim()),
    );
  }
  return [];
}

/** Nodes that advance to a next_node_key without waiting for input. */
export function isAutoAdvancing(node_type: string): boolean {
  return (
    node_type === "start" ||
    node_type === "send_message" ||
    node_type === "send_media" ||
    node_type === "send_product" ||
    node_type === "send_catalog" ||
    node_type === "recover_checkout" ||
    node_type === "condition" ||
    node_type === "switch" ||
    node_type === "set_tag" ||
    node_type === "send_template" ||
    node_type === "send_webhook" ||
    node_type === "http_fetch" ||
    node_type === "update_contact_field" ||
    node_type === "assign_conversation" ||
    node_type === "shopify_order_tag" ||
    node_type === "create_deal" ||
    node_type === "close_conversation"
  );
}

/** Nodes that send a prompt and suspend awaiting a customer reply. */
export function isSuspending(node_type: string): boolean {
  return (
    node_type === "send_buttons" ||
    node_type === "send_list" ||
    node_type === "collect_input" ||
    node_type === "send_address" ||
    node_type === "send_flow"
  );
}

/** Nodes that end the run. */
export function isTerminal(node_type: string): boolean {
  return node_type === "handoff" || node_type === "end" || node_type === "ai_agent";
}

/**
 * Evaluate a `condition` node's predicate against the current run
 * state. Exported pure for unit testing — the engine wraps it with a
 * DB lookup for `tag` / `contact_field` subjects.
 */
export function evaluateConditionPredicate(args: {
  operator: ConditionNodeConfig["operator"];
  /**
   * Resolved value of the subject. `undefined` means the subject is
   * absent (no var with that key / no such tag / contact field is
   * null). Pure function: caller does the DB lookup.
   */
  subjectValue: string | undefined;
  /** The configured comparison value, when applicable. */
  configValue: string | undefined;
}): boolean {
  return compareCondition(args);
}

// ============================================================
// DB I/O — wrapped in tiny helpers so the dispatch flow stays
// readable. Errors surface as thrown — the entry point catches.
// ============================================================

type AdminClient = ReturnType<typeof supabaseAdmin>;

async function loadActiveRunsForContact(
  db: AdminClient,
  accountId: string,
  contactId: string,
): Promise<FlowRunRow[]> {
  const { data, error } = await db
    .from("flow_runs")
    .select("*")
    .eq("account_id", accountId)
    .eq("contact_id", contactId)
    .in("status", ["active", "waiting"])
    .order("last_advanced_at", { ascending: false });
  if (error) {
    console.error("[flows] loadActiveRunsForContact error:", error.message);
    return [];
  }
  return (data as FlowRunRow[] | null) ?? [];
}

async function findActiveRunByIdempotencyKey(
  db: AdminClient,
  accountId: string,
  flowId: string,
  idempotencyKey: string,
): Promise<FlowRunRow | null> {
  const { data, error } = await db
    .from("flow_runs")
    .select("*")
    .eq("account_id", accountId)
    .eq("flow_id", flowId)
    .eq("external_idempotency_key", idempotencyKey)
    .in("status", ["active", "waiting"])
    .order("started_at", { ascending: false })
    .limit(1);
  if (error) {
    console.error("[flows] findActiveRunByIdempotencyKey error:", error.message);
    return null;
  }
  const rows = (data as FlowRunRow[] | null) ?? [];
  return rows[0] ?? null;
}

async function buildInboundRunCandidates(
  db: AdminClient,
  runs: FlowRunRow[],
): Promise<InboundRunCandidate[]> {
  const candidates: InboundRunCandidate[] = [];
  for (const run of runs) {
    const nodes = await loadAllNodes(db, run.flow_id);
    const currentNode = run.current_node_key
      ? nodes.get(run.current_node_key) ?? null
      : null;
    candidates.push({ run, currentNode });
  }
  return candidates;
}

async function loadFlow(
  db: AdminClient,
  flowId: string,
): Promise<FlowRow | null> {
  const { data, error } = await db
    .from("flows")
    .select("*")
    .eq("id", flowId)
    .maybeSingle();
  if (error) {
    console.error("[flows] loadFlow error:", error.message);
    return null;
  }
  return (data as FlowRow | null) ?? null;
}

/**
 * Load every node of a flow in one round trip and key them by
 * `node_key`. The advance loop is then in-memory — a 5-node
 * auto-advancing chain costs one SELECT, not five.
 *
 * Returns an empty map on error so the caller can still dispatch
 * cleanly (every subsequent .get() returns undefined → the run
 * fails with node_not_found, same as the old per-node lookup).
 */
async function loadAllNodes(
  db: AdminClient,
  flowId: string,
): Promise<Map<string, FlowNodeRow>> {
  const { data, error } = await db
    .from("flow_nodes")
    .select("*")
    .eq("flow_id", flowId);
  if (error) {
    console.error("[flows] loadAllNodes error:", error.message);
    return new Map();
  }
  const map = new Map<string, FlowNodeRow>();
  for (const row of (data ?? []) as FlowNodeRow[]) {
    map.set(row.node_key, row);
  }
  return map;
}

async function logEvent(
  db: AdminClient,
  flowRunId: string,
  event_type:
    | "started"
    | "node_entered"
    | "message_sent"
    | "reply_received"
    | "fallback_fired"
    | "handoff"
    | "timeout"
    | "error"
    | "completed",
  node_key: string | null,
  payload: Record<string, unknown> = {},
): Promise<void> {
  const { error } = await db.from("flow_run_events").insert({
    flow_run_id: flowRunId,
    event_type,
    node_key,
    payload,
  });
  if (error) {
    // Logging failure is non-fatal — surface but don't throw.
    console.error("[flows] logEvent error:", error.message);
  }
}

async function resolveFlowRunConversation(
  db: AdminClient,
  run: FlowRunRow,
): Promise<string | null> {
  if (run.conversation_id) return run.conversation_id;
  if (!run.contact_id) return null;

  const conv = await ensureConversation(
    db,
    run.account_id,
    run.user_id,
    run.contact_id,
  );
  if (!conv?.id) return null;

  await db.from("flow_runs").update({ conversation_id: conv.id }).eq("id", run.id);
  run.conversation_id = conv.id;
  return conv.id;
}

/** Persist the inbox bubble, then log `message_sent` for audit/backfill. */
async function logMessageSent(
  db: AdminClient,
  run: FlowRunRow,
  node_key: string,
  payload: Record<string, unknown>,
): Promise<void> {
  const wamid =
    typeof payload.whatsapp_message_id === "string"
      ? payload.whatsapp_message_id
      : null;
  const conversationId = await resolveFlowRunConversation(db, run);
  if (wamid && conversationId && run.contact_id) {
    await ensureFlowOutboundPersisted({
      db,
      accountId: run.account_id,
      contactId: run.contact_id,
      conversationId,
      metaMessageId: wamid,
      eventPayload: payload,
    });
  }
  await logEvent(db, run.id, "message_sent", node_key, payload);
}

/**
 * Idempotency check — has a `reply_received` event with this Meta
 * message_id already been recorded for any of the contact's flow
 * runs? If yes, the inbound is a duplicate (Meta retry) and we
 * exit without re-advancing.
 *
 * Implementation note: scoped to runs belonging to this user/contact
 * so the lookup is cheap (the index on flow_run_events(flow_run_id,
 * event_type) plus the small set of runs per contact).
 */
async function isDuplicateInbound(
  db: AdminClient,
  accountId: string,
  contactId: string,
  metaMessageId: string,
): Promise<boolean> {
  // Fetch ALL run ids for this contact in this account (active +
  // historical). Bounded by how many flows the customer has been
  // through — small.
  const { data: runs } = await db
    .from("flow_runs")
    .select("id")
    .eq("account_id", accountId)
    .eq("contact_id", contactId);
  if (!runs?.length) return false;
  const runIds = runs.map((r) => (r as { id: string }).id);

  const { count } = await db
    .from("flow_run_events")
    .select("id", { count: "exact", head: true })
    .in("flow_run_id", runIds)
    .eq("event_type", "reply_received")
    .filter("payload->>meta_message_id", "eq", metaMessageId);
  return (count ?? 0) > 0;
}

async function findEntryFlow(
  db: AdminClient,
  accountId: string,
  message: ParsedInbound,
  isFirstInbound: boolean,
): Promise<FlowRow | null> {
  // A tap used to be rejected outright here, on the reasoning that
  // interactive replies are responses to existing prompts. That holds
  // only while a prompt is outstanding — and this function runs solely
  // when the contact has NO active run, so there is nothing the tap
  // could be answering. What it actually blocked was issue #490: an
  // *automation* sends the buttons, the customer taps one, and the flow
  // whose keyword matches that button never starts. Retyping the label
  // by hand worked, which is the tell — same words, different envelope.
  const candidates = entryTriggerTexts(message);

  // Pull all active flows for this account. Active set is bounded
  // (the builder discourages double-trigger overlap; partial index
  // makes the lookup index-supported).
  const { data: flows, error } = await db
    .from("flows")
    .select("*")
    .eq("account_id", accountId)
    .eq("status", "active")
    .order("created_at", { ascending: true });
  if (error || !flows) return null;

  const typed = flows as FlowRow[];

  // Template response triggers win over everything else: when the customer
  // taps "Call me now" on a template, the flow bound to that template's
  // button runs — not a keyword flow that happens to share the label.
  const templateFlow = findTemplateResponseFlow(typed, message);
  if (templateFlow) return templateFlow;

  // A cart goes to the order flow ahead of catch-all message triggers.
  const orderFlow = findCartOrderFlow(typed, message);
  if (orderFlow) return orderFlow;

  for (const flow of typed) {
    if (flow.trigger_type === "keyword") {
      const cfg = flow.trigger_config as KeywordTriggerConfig;
      if (candidates.some((text) => matchesKeywordTrigger(text, cfg))) {
        return flow;
      }
    } else if (flow.trigger_type === "first_inbound_message" && isFirstInbound) {
      // Also reachable by a tap now: a broadcast template with a
      // quick-reply button can genuinely be what prompts a contact's
      // first-ever inbound. The automations dispatcher has always
      // treated a tap that way (the webhook pushes
      // `first_inbound_message` regardless of envelope) — flows were
      // the inconsistent half.
      return flow;
    } else if (flow.trigger_type === "new_message_received") {
      return flow;
    }
    // 'manual' triggers do not auto-start from inbound messages.
  }
  return null;
}

/**
 * First active `template_response` flow whose template + button matches
 * this template quick-reply tap. Only template-button taps qualify — a
 * typed "Call me now" or a tap on our own interactive buttons doesn't.
 */
export function findTemplateResponseFlow(
  flows: FlowRow[],
  message: ParsedInbound,
): FlowRow | null {
  if (message.kind !== "interactive_reply" || !message.is_template_button) {
    return null;
  }
  const tap = {
    template_name: message.template_name ?? null,
    reply_id: message.reply_id,
    reply_title: message.reply_title,
  };
  const candidates = flows.filter(
    (f) =>
      f.trigger_type === "template_response" &&
      matchesTemplateResponseTrigger(
        f.trigger_config as Record<string, unknown>,
        tap,
      ),
  );
  if (candidates.length === 0) return null;
  // Prefer a flow pinned to the exact button over a catch-all
  // "any button" flow for the same template.
  const specific = candidates.find(
    (f) =>
      parseTemplateResponseConfig(f.trigger_config as Record<string, unknown>)
        .buttons.length > 0,
  );
  return specific ?? candidates[0]!;
}

/** First active order flow, for a submitted cart. */
export function findCartOrderFlow(
  flows: FlowRow[],
  message: ParsedInbound,
): FlowRow | null {
  if (message.kind !== "cart_order") return null;
  return (
    flows.find((f) => f.trigger_type === "whatsapp_order_received") ?? null
  );
}

async function findCartOrderEntryFlow(
  db: AdminClient,
  accountId: string,
  message: ParsedInbound,
): Promise<FlowRow | null> {
  const { data: flows, error } = await db
    .from("flows")
    .select("*")
    .eq("account_id", accountId)
    .eq("status", "active")
    .eq("trigger_type", "whatsapp_order_received")
    .order("created_at", { ascending: true });
  if (error || !flows) return null;
  return findCartOrderFlow(flows as FlowRow[], message);
}

async function findTemplateResponseEntryFlow(
  db: AdminClient,
  accountId: string,
  message: ParsedInbound,
): Promise<FlowRow | null> {
  if (message.kind !== "interactive_reply" || !message.is_template_button) {
    return null;
  }
  const { data: flows, error } = await db
    .from("flows")
    .select("*")
    .eq("account_id", accountId)
    .eq("status", "active")
    .eq("trigger_type", "template_response")
    .order("created_at", { ascending: true });
  if (error || !flows) return null;
  return findTemplateResponseFlow(flows as FlowRow[], message);
}

// ============================================================
// Node executors — each handles ONE node type. send_buttons and
// send_list also persist `last_prompt_message_id` so the inbox
// thread can quote the prompt the customer is replying to.
// ============================================================

async function sendButtonsAndSuspend(
  db: AdminClient,
  run: FlowRunRow,
  node: FlowNodeRow,
): Promise<{ outcome: "advanced"; node_key: string }> {
  const cfg = node.config as unknown as SendButtonsNodeConfig;
  const { whatsapp_message_id } = await engineSendInteractiveButtons({
    accountId: run.account_id,
    userId: run.user_id,
    conversationId: run.conversation_id!,
    contactId: run.contact_id!,
    bodyText: interpolateVars(cfg.text, varsFor(run)),
    headerText: cfg.header_text,
    footerText: cfg.footer_text,
    buttons: cfg.buttons.map((b) => ({ id: b.reply_id, title: b.title })),
  });
  await logMessageSent(db, run, node.node_key, {
    node_type: "send_buttons",
    whatsapp_message_id,
  });
  // Look up our internal message id so we can stash it on the run.
  // Cheap — indexed on `messages.message_id`.
  const { data: msg } = await db
    .from("messages")
    .select("id")
    .eq("message_id", whatsapp_message_id)
    .maybeSingle();
  await db
    .from("flow_runs")
    .update({
      last_prompt_message_id: (msg as { id: string } | null)?.id ?? null,
    })
    .eq("id", run.id);
  return { outcome: "advanced", node_key: node.node_key };
}

async function sendListAndSuspend(
  db: AdminClient,
  run: FlowRunRow,
  node: FlowNodeRow,
): Promise<{ outcome: "advanced"; node_key: string }> {
  const cfg = node.config as unknown as SendListNodeConfig;
  const { whatsapp_message_id } = await engineSendInteractiveList({
    accountId: run.account_id,
    userId: run.user_id,
    conversationId: run.conversation_id!,
    contactId: run.contact_id!,
    bodyText: cfg.text,
    buttonLabel: cfg.button_label,
    headerText: cfg.header_text,
    footerText: cfg.footer_text,
    sections: cfg.sections.map((s) => ({
      title: s.title,
      rows: s.rows.map((r) => ({
        id: r.reply_id,
        title: r.title,
        description: r.description,
      })),
    })),
  });
  await logMessageSent(db, run, node.node_key, {
    node_type: "send_list",
    whatsapp_message_id,
  });
  const { data: msg } = await db
    .from("messages")
    .select("id")
    .eq("message_id", whatsapp_message_id)
    .maybeSingle();
  await db
    .from("flow_runs")
    .update({
      last_prompt_message_id: (msg as { id: string } | null)?.id ?? null,
    })
    .eq("id", run.id);
  return { outcome: "advanced", node_key: node.node_key };
}

async function executeHandoff(
  db: AdminClient,
  run: FlowRunRow,
  node: FlowNodeRow,
): Promise<void> {
  const cfg = node.config as { assign_to?: string; note?: string };
  const convUpdate: Record<string, unknown> = {
    status: "pending",
    updated_at: new Date().toISOString(),
  };
  if (cfg.assign_to) convUpdate.assigned_agent_id = cfg.assign_to;
  if (run.conversation_id) {
    await db
      .from("conversations")
      .update(convUpdate)
      .eq("id", run.conversation_id);
  }
  await logEvent(db, run.id, "handoff", node.node_key, {
    note: cfg.note ?? null,
    assigned_to: cfg.assign_to ?? null,
  });
  await endRun(db, run.id, "handed_off", "handoff_node");
}

/**
 * Tiny `{{vars.foo}}` interpolation. Used by send_message + collect_input
 * prompt text so a captured `name` can show up in the next prompt
 * ("Thanks {{vars.name}}, what's your email?"). Missing vars render as
 * empty string — the same behavior as the automations engine.
 *
 * Address/form captures store an object with `formatted` plus field keys;
 * interpolating that var prefers `formatted` so messages stay readable,
 * and `{{vars.<key>.<field>}}` reads a single field.
 */
function interpolateVars(template: string, vars: Record<string, unknown>): string {
  if (!template) return "";
  // `{{vars.form.full_name}}` reads a field of a captured form/address;
  // `{{ vars.first_name | "there" }}` falls back when the value is empty.
  return template.replace(
    /\{\{\s*vars\.([a-zA-Z0-9_]+(?:\.[a-zA-Z0-9_-]+)*)\s*(?:\|\s*(?:"([^"]*)"|'([^']*)')\s*)?\}\}/g,
    (_, path: string, dq?: string, sq?: string) => {
      let v: unknown = vars;
      for (const part of path.split(".")) {
        v = v && typeof v === "object" ? (v as Record<string, unknown>)[part] : undefined;
      }
      let out = "";
      if (v !== undefined && v !== null) {
        if (typeof v === "object" && !Array.isArray(v)) {
          const obj = v as Record<string, unknown>;
          out = typeof obj.formatted === "string" ? obj.formatted : JSON.stringify(v);
        } else {
          out = String(v);
        }
      }
      return out.trim() ? out : (dq ?? sq ?? out);
    },
  );
}

/**
 * Contact attributes (name, first_name, phone, email, company) for the
 * run's contact, loaded once per advance and never persisted into vars.
 */
const contactVarsByRun = new WeakMap<FlowRunRow, Record<string, unknown>>();

async function primeContactVars(db: AdminClient, run: FlowRunRow): Promise<void> {
  try {
    contactVarsByRun.set(run, await resolveFlowInterpolationVars(db, run));
  } catch {
    // Interpolation falls back to run.vars alone.
  }
}

/** Run vars layered over contact attributes — run vars win. */
function varsFor(run: FlowRunRow): Record<string, unknown> {
  return { ...(contactVarsByRun.get(run) ?? {}), ...(run.vars ?? {}) };
}

/** Smart Retry statuses where the failed prompt may still reach the customer. */
const LIVE_RECOVERY_STATUSES = [
  "prompting",
  "awaiting_acceptance",
  "retrying",
  "resent",
  "delivered",
];

/**
 * True when the run's waiting prompt failed at Meta and no Smart Retry
 * recovery is in flight to re-deliver it.
 */
async function promptWasUndelivered(
  db: AdminClient,
  run: FlowRunRow,
): Promise<boolean> {
  if (!run.last_prompt_message_id) return false;
  const { data: prompt } = await db
    .from("messages")
    .select("status, message_id")
    .eq("id", run.last_prompt_message_id)
    .maybeSingle();
  if (prompt?.status !== "failed") return false;
  if (!prompt.message_id) return true;
  const { data: recovery } = await db
    .from("smart_retry_messages")
    .select("id")
    .eq("original_message_id", prompt.message_id)
    .in("status", LIVE_RECOVERY_STATUSES)
    .limit(1);
  return !recovery?.length;
}

async function endRun(
  db: AdminClient,
  runId: string,
  status: "completed" | "handed_off" | "timed_out" | "failed",
  reason: string,
): Promise<void> {
  await db
    .from("flow_runs")
    .update({
      status,
      ended_at: new Date().toISOString(),
      end_reason: reason,
    })
    .eq("id", runId);
  await db
    .from("flow_pending_executions")
    .update({ status: "failed" })
    .eq("flow_run_id", runId)
    .eq("status", "pending");
}

// ============================================================
// The synchronous advance loop. Walks through auto-advance nodes
// until it hits one that suspends (send_buttons/send_list) or
// terminates (handoff/end). Each suspending node persists the
// new current_node_key before returning.
// ============================================================

async function advanceFromNodeKey(
  db: AdminClient,
  run: FlowRunRow,
  startNodeKey: string,
  nodes: Map<string, FlowNodeRow>,
): Promise<{
  outcome: "advanced" | "completed" | "handed_off";
  closed_conversation?: boolean;
}> {
  let currentKey: string | null = startNodeKey;
  let closedConversation = false;
  await primeContactVars(db, run);
  const finish = (
    outcome: "advanced" | "completed" | "handed_off",
  ): {
    outcome: "advanced" | "completed" | "handed_off";
    closed_conversation?: boolean;
  } =>
    closedConversation ? { outcome, closed_conversation: true } : { outcome };
  const finishAlreadyOrdered = async (nodeKey: string) => {
    try {
      const { whatsapp_message_id } = await engineSendText({
        accountId: run.account_id, userId: run.user_id,
        conversationId: run.conversation_id!, contactId: run.contact_id!,
        text: 'We recently received an order from you after this checkout reminder. There is no need to place another order. Thank you!',
      });
      await logMessageSent(db, run, nodeKey, { node_type: 'send_message', whatsapp_message_id });
      await endRun(db, run.id, 'completed', 'order_already_placed');
    } catch (err) {
      await logEvent(db, run.id, 'error', nodeKey, { reason: 'send_text_failed', detail: err instanceof Error ? err.message : String(err) });
      await endRun(db, run.id, 'failed', 'send_text_failed');
    }
    return finish('completed');
  };
  // Defensive cap — if a flow has a cycle (which the validator
  // SHOULD catch but doesn't yet in v1), we bail rather than loop.
  for (let safety = 0; safety < 64; safety += 1) {
    if (!currentKey) {
      await logEvent(db, run.id, "error", null, {
        reason: "next_node_key was null mid-advance",
      });
      await endRun(db, run.id, "failed", "missing_next_node");
      return finish("completed");
    }
    const node: FlowNodeRow | null = nodes.get(currentKey) ?? null;
    if (!node) {
      await logEvent(db, run.id, "error", currentKey, {
        reason: "node_not_found",
      });
      await endRun(db, run.id, "failed", "node_not_found");
      return finish("completed");
    }
    await logEvent(db, run.id, "node_entered", node.node_key, {
      node_type: node.node_type,
    });

    if (node.node_type === "start") {
      currentKey = (node.config as unknown as StartNodeConfig).next_node_key;
      continue;
    }
    if (node.node_type === "collect_payment") {
      try {
        if (node.config.shopify_checkout_recovery === true)
          await assertNoOrderSinceRecoveryStarted(db, run);
        await beginPaymentCollection(db, run, node);
        return finish("advanced");
      } catch (err) {
        if (err instanceof RecoveryAlreadyOrderedError) return finishAlreadyOrdered(node.node_key);
        await logEvent(db, run.id, "error", node.node_key, {
          reason: err instanceof Error ? err.message : "Payment setup failed",
          ...(err instanceof Error && typeof err.cause === "string" && err.cause ? { cause: err.cause } : {}),
        });
        run.vars = { ...run.vars, payment_collection_status: "failed" };
        await db.from("flow_runs").update({ vars: run.vars }).eq("id", run.id);
        currentKey = typeof node.config.failed_next === "string" ? node.config.failed_next : null;
        continue;
      }
    }
    if (node.node_type === 'recover_checkout') {
      const result = await executeCheckoutRecovery(db, run, node);
      if (typeof result !== 'string') return finishAlreadyOrdered(node.node_key);
      currentKey = result;
      continue;
    }
    if (node.node_type === "send_message") {
      const cfg = node.config as unknown as SendMessageNodeConfig;
      try {
        const { whatsapp_message_id } = await engineSendText({
          accountId: run.account_id,
    userId: run.user_id,
          conversationId: run.conversation_id!,
          contactId: run.contact_id!,
          text: interpolateVars(cfg.text, varsFor(run)),
          ...(cfg.cta_label?.trim() || cfg.cta_url?.trim() ? { cta: {
            label: interpolateVars(cfg.cta_label ?? "", varsFor(run)),
            url: interpolateVars(cfg.cta_url ?? "", varsFor(run)),
          } } : {}),
        });
        await logMessageSent(db, run, node.node_key, {
          node_type: "send_message",
          whatsapp_message_id,
        });
      } catch (err) {
        await logEvent(db, run.id, "error", node.node_key, {
          reason: "send_text_failed",
          detail: err instanceof Error ? err.message : String(err),
        });
        await endRun(db, run.id, "failed", "send_text_failed");
        return finish("completed");
      }
      currentKey = cfg.next_node_key;
      continue;
    }
    if (node.node_type === "send_media") {
      const cfg = node.config as unknown as SendMediaNodeConfig;
      try {
        const { whatsapp_message_id } = await engineSendMedia({
          accountId: run.account_id,
    userId: run.user_id,
          conversationId: run.conversation_id!,
          contactId: run.contact_id!,
          kind: cfg.media_type,
          link: cfg.media_url,
          caption: cfg.caption
            ? interpolateVars(cfg.caption, varsFor(run))
            : undefined,
          filename: cfg.filename,
        });
        await logMessageSent(db, run, node.node_key, {
          node_type: "send_media",
          media_type: cfg.media_type,
          whatsapp_message_id,
        });
      } catch (err) {
        await logEvent(db, run.id, "error", node.node_key, {
          reason: "send_media_failed",
          detail: err instanceof Error ? err.message : String(err),
        });
        await endRun(db, run.id, "failed", "send_media_failed");
        return finish("completed");
      }
      currentKey = cfg.next_node_key;
      continue;
    }
    if (node.node_type === "send_catalog") {
      const cfg = node.config as unknown as SendCatalogNodeConfig;
      const text = (value: string | undefined) =>
        value ? interpolateVars(value, varsFor(run)) : undefined;
      try {
        if (cfg.mode === "products" && !cfg.products?.length) {
          throw new Error("No products are chosen for this step.");
        }
        const result = await sendCatalog({
          db,
          accountId: run.account_id,
          conversationId: run.conversation_id!,
          variantIds:
            cfg.mode === "products"
              ? (cfg.products ?? []).map((p) => p.shopify_variant_id)
              : [],
          bodyText: text(cfg.body_text) ?? "",
          headerText: text(cfg.header_text),
          footerText: text(cfg.footer_text),
        });
        await logMessageSent(db, run, node.node_key, {
          node_type: "send_catalog",
          whatsapp_message_id: result.whatsapp_message_id,
          product_count: result.product_count,
        });
      } catch (err) {
        await logEvent(db, run.id, "error", node.node_key, {
          reason: "send_catalog_failed",
          detail: err instanceof Error ? err.message : String(err),
        });
        await endRun(db, run.id, "failed", "send_catalog_failed");
        return finish("completed");
      }
      currentKey = cfg.next_node_key;
      continue;
    }
    if (node.node_type === "send_product") {
      const cfg = node.config as unknown as SendProductNodeConfig;
      try {
        const result = await sendProductNode({
          db,
          accountId: run.account_id,
          userId: run.user_id,
          conversationId: run.conversation_id!,
          contactId: run.contact_id!,
          flowRunId: run.id,
          cfg,
          vars: run.vars as Record<string, unknown>,
          introText: cfg.message_text
            ? interpolateVars(cfg.message_text, varsFor(run))
            : undefined,
        });
        await logMessageSent(db, run, node.node_key, {
          node_type: "send_product",
          whatsapp_message_id: result.whatsapp_message_id,
          mode: result.mode,
          shopify_variant_id: result.shopify_variant_ids[0],
          shopify_variant_ids: result.shopify_variant_ids,
          checkout_url: result.checkout_url,
        });
      } catch (err) {
        await logEvent(db, run.id, "error", node.node_key, {
          reason: "send_product_failed",
          detail: err instanceof Error ? err.message : String(err),
        });
        await endRun(db, run.id, "failed", "send_product_failed");
        return finish("completed");
      }
      currentKey = cfg.next_node_key;
      continue;
    }
    if (node.node_type === "collect_input") {
      // Send the prompt and suspend. Customer's next TEXT reply will
      // wake us up via handleReplyForActiveRun's collect_input branch.
      const cfg = node.config as unknown as CollectInputNodeConfig;
      try {
        const { whatsapp_message_id } = await engineSendText({
          accountId: run.account_id,
    userId: run.user_id,
          conversationId: run.conversation_id!,
          contactId: run.contact_id!,
          text: interpolateVars(cfg.prompt_text, varsFor(run)),
        });
        await logMessageSent(db, run, node.node_key, {
          node_type: "collect_input",
          whatsapp_message_id,
        });
        const { data: msg } = await db
          .from("messages")
          .select("id")
          .eq("message_id", whatsapp_message_id)
          .maybeSingle();
        await db
          .from("flow_runs")
          .update({
            last_prompt_message_id: (msg as { id: string } | null)?.id ?? null,
          })
          .eq("id", run.id);
      } catch (err) {
        await logEvent(db, run.id, "error", node.node_key, {
          reason: "collect_input_prompt_failed",
          detail: err instanceof Error ? err.message : String(err),
        });
        await endRun(db, run.id, "failed", "collect_input_prompt_failed");
        return finish("completed");
      }
      const advanced = await advanceCurrentNodeKey(
        db,
        run.id,
        run.current_node_key,
        node.node_key,
      );
      if (!advanced) {
        await logEvent(db, run.id, "error", node.node_key, {
          reason: "lost_race_during_advance",
        });
      } else {
        await scheduleSuspendingNodePaths(db, run, node, true);
      }
      return finish("advanced");
    }
    if (node.node_type === "send_address") {
      // Send Meta's address form and suspend until nfm_reply arrives.
      const cfg = node.config as unknown as SendAddressNodeConfig;
      try {
        const prefill =
          cfg.prefill_from_shopify === false
            ? { values: undefined, savedAddresses: undefined, sourceCount: 0 }
            : await resolveShopifyAddressPrefill({
                accountId: run.account_id,
                contactId: run.contact_id!,
                country: cfg.country,
                vars: run.vars,
                fetchFromShopify: true,
              });
        const { whatsapp_message_id } = await engineSendAddressMessage({
          accountId: run.account_id,
          userId: run.user_id,
          conversationId: run.conversation_id!,
          contactId: run.contact_id!,
          bodyText: interpolateVars(cfg.body_text, varsFor(run)),
          country: cfg.country,
          headerText: cfg.header_text
            ? interpolateVars(cfg.header_text, varsFor(run))
            : undefined,
          footerText: cfg.footer_text
            ? interpolateVars(cfg.footer_text, varsFor(run))
            : undefined,
          values: prefill.values,
          savedAddresses: prefill.savedAddresses,
        });
        await logMessageSent(db, run, node.node_key, {
          node_type: "send_address",
          whatsapp_message_id,
          country: cfg.country,
          shopify_prefill_count: prefill.savedAddresses?.length ?? 0,
          shopify_source_count: prefill.sourceCount,
        });
        const { data: msg } = await db
          .from("messages")
          .select("id")
          .eq("message_id", whatsapp_message_id)
          .maybeSingle();
        await db
          .from("flow_runs")
          .update({
            last_prompt_message_id: (msg as { id: string } | null)?.id ?? null,
          })
          .eq("id", run.id);
      } catch (err) {
        await logEvent(db, run.id, "error", node.node_key, {
          reason: "send_address_failed",
          detail: err instanceof Error ? err.message : String(err),
        });
        await endRun(db, run.id, "failed", "send_address_failed");
        return finish("completed");
      }
      const advanced = await advanceCurrentNodeKey(
        db,
        run.id,
        run.current_node_key,
        node.node_key,
      );
      if (!advanced) {
        await logEvent(db, run.id, "error", node.node_key, {
          reason: "lost_race_during_advance",
        });
      } else {
        await scheduleSuspendingNodePaths(db, run, node, true);
      }
      return finish("advanced");
    }
    if (node.node_type === "send_flow") {
      const cfg = node.config as unknown as SendFlowNodeConfig;
      try {
        const flowToken = `${run.id}:${node.node_key}:${Date.now()}`;
        const { whatsapp_message_id } = await engineSendFlowMessage({
          accountId: run.account_id,
          userId: run.user_id,
          conversationId: run.conversation_id!,
          contactId: run.contact_id!,
          bodyText: interpolateVars(cfg.body_text, varsFor(run)),
          flowId: interpolateVars(cfg.flow_id, varsFor(run)),
          flowCta: interpolateVars(cfg.flow_cta, varsFor(run)),
          flowToken,
          flowMessageVersion: cfg.flow_message_version ?? "3",
          mode: cfg.flow_mode === "draft" ? "draft" : undefined,
          headerText: cfg.header_text
            ? interpolateVars(cfg.header_text, varsFor(run))
            : undefined,
          footerText: cfg.footer_text
            ? interpolateVars(cfg.footer_text, varsFor(run))
            : undefined,
          flowScreen: cfg.flow_screen
            ? interpolateVars(cfg.flow_screen, varsFor(run))
            : undefined,
          flowData: cfg.flow_data
            ? Object.fromEntries(
                Object.entries(cfg.flow_data).map(([k, v]) => [
                  k,
                  interpolateVars(v, varsFor(run)),
                ]),
              )
            : undefined,
        });
        await logMessageSent(db, run, node.node_key, {
          node_type: "send_flow",
          whatsapp_message_id,
          flow_id: cfg.flow_id,
        });
        const { data: msg } = await db
          .from("messages")
          .select("id")
          .eq("message_id", whatsapp_message_id)
          .maybeSingle();
        await db
          .from("flow_runs")
          .update({
            last_prompt_message_id: (msg as { id: string } | null)?.id ?? null,
          })
          .eq("id", run.id);
      } catch (err) {
        await logEvent(db, run.id, "error", node.node_key, {
          reason: "send_flow_failed",
          detail: err instanceof Error ? err.message : String(err),
        });
        await endRun(db, run.id, "failed", "send_flow_failed");
        return finish("completed");
      }
      const advanced = await advanceCurrentNodeKey(
        db,
        run.id,
        run.current_node_key,
        node.node_key,
      );
      if (!advanced) {
        await logEvent(db, run.id, "error", node.node_key, {
          reason: "lost_race_during_advance",
        });
      } else {
        await scheduleSuspendingNodePaths(db, run, node, true);
      }
      return finish("advanced");
    }
    if (node.node_type === "condition") {
      const cfg = node.config as unknown as ConditionNodeConfig;
      let branch: "true" | "false";
      const evaluator = createConditionEvaluator(db, run);
      try {
        branch = (await evaluator.group(cfg))
          ? "true"
          : "false";
      } catch (err) {
        await logEvent(db, run.id, "error", node.node_key, {
          condition_checks: evaluator.traces,
          reason: "condition_evaluation_failed",
          detail: err instanceof Error ? err.message : String(err),
        });
        await endRun(db, run.id, "failed", "condition_evaluation_failed");
        return finish("completed");
      }
      currentKey =
        branch === "true" ? cfg.true_next : cfg.false_next;
      await logEvent(db, run.id, "node_entered", node.node_key, {
        condition_result: branch,
        condition_match: cfg.rules ? (cfg.match ?? "all") : undefined,
        condition_rule_count: cfg.rules?.length ?? 1,
        condition_checks: evaluator.traces,
        advancing_to: currentKey,
      });
      continue;
    }
    if (node.node_type === "switch") {
      const cfg = node.config as unknown as SwitchNodeConfig;
      let nextKey = cfg.default_next;
      let matchedBranch: string | null = null;
      const evaluator = createConditionEvaluator(db, run);
      try {
        for (const branch of cfg.branches ?? []) {
          const matches = await evaluator.group(branch);
          if (matches) {
            nextKey = branch.next_node_key;
            matchedBranch = branch.branch_id;
            break;
          }
        }
      } catch (err) {
        await logEvent(db, run.id, "error", node.node_key, {
          condition_checks: evaluator.traces,
          reason: "switch_evaluation_failed",
          detail: err instanceof Error ? err.message : String(err),
        });
        await endRun(db, run.id, "failed", "switch_evaluation_failed");
        return finish("completed");
      }
      currentKey = nextKey;
      await logEvent(db, run.id, "node_entered", node.node_key, {
        switch_branch: matchedBranch,
        condition_checks: evaluator.traces,
        advancing_to: currentKey,
      });
      continue;
    }
    if (node.node_type === "set_tag") {
      const cfg = node.config as unknown as SetTagNodeConfig;
      try {
        if (cfg.mode === "add") {
          await addContactTagAndDispatch({
            db,
            accountId: run.account_id,
            contactId: run.contact_id!,
            tagId: cfg.tag_id,
            context: {
              conversation_id: run.conversation_id ?? undefined,
              vars: run.vars,
            },
          });
        } else {
          await removeContactTag(db, {
            accountId: run.account_id,
            contactId: run.contact_id!,
            tagId: cfg.tag_id,
          });
        }
      } catch (err) {
        // Non-fatal — log + advance. A tag-write failure shouldn't
        // strand the customer mid-flow.
        await logEvent(db, run.id, "error", node.node_key, {
          reason: "set_tag_failed",
          detail: err instanceof Error ? err.message : String(err),
        });
      }
      currentKey = cfg.next_node_key;
      continue;
    }
    if (node.node_type === "send_buttons") {
      try {
        await sendButtonsAndSuspend(db, run, node);
      } catch (err) {
        await logEvent(db, run.id, "error", node.node_key, {
          reason: "send_buttons_failed",
          detail: err instanceof Error ? err.message : String(err),
        });
        await endRun(db, run.id, "failed", "send_buttons_failed");
        return finish("completed");
      }
      // Persist the new current_node_key via optimistic UPDATE.
      const advanced = await advanceCurrentNodeKey(
        db,
        run.id,
        run.current_node_key,
        node.node_key,
      );
      if (!advanced) {
        await logEvent(db, run.id, "error", node.node_key, {
          reason: "lost_race_during_advance",
        });
      } else {
        await scheduleSuspendingNodePaths(db, run, node, true);
      }
      return finish("advanced");
    }
    if (node.node_type === "send_list") {
      try {
        await sendListAndSuspend(db, run, node);
      } catch (err) {
        await logEvent(db, run.id, "error", node.node_key, {
          reason: "send_list_failed",
          detail: err instanceof Error ? err.message : String(err),
        });
        await endRun(db, run.id, "failed", "send_list_failed");
        return finish("completed");
      }
      const advanced = await advanceCurrentNodeKey(
        db,
        run.id,
        run.current_node_key,
        node.node_key,
      );
      if (!advanced) {
        await logEvent(db, run.id, "error", node.node_key, {
          reason: "lost_race_during_advance",
        });
      } else {
        await scheduleSuspendingNodePaths(db, run, node, true);
      }
      return finish("advanced");
    }
    if (node.node_type === "handoff") {
      await executeHandoff(db, run, node);
      return finish("handed_off");
    }
    if (isExtendedNodeType(node.node_type)) {
      const ext = await executeExtendedNode(db, run, node);
      if (ext.kind === "error") {
        await logEvent(db, run.id, "error", node.node_key, { reason: ext.message });
        await endRun(db, run.id, "failed", "extended_node_failed");
        return finish("completed");
      }
      if (ext.kind === "wait") {
        await enqueueFlowWait(db, run, node.node_key, ext.nextKey, ext.runAt);
        await logEvent(db, run.id, "node_entered", node.node_key, {
          waiting_until: ext.runAt,
        });
        return finish("advanced");
      }
      if (ext.kind === "suspend") {
        const advanced = await advanceCurrentNodeKey(
          db,
          run.id,
          run.current_node_key,
          node.node_key,
        );
        if (!advanced) {
          await logEvent(db, run.id, "error", node.node_key, {
            reason: "lost_race_during_advance",
          });
        } else {
          await scheduleSuspendingNodePaths(db, run, node, true);
        }
        return finish("advanced");
      }
      if (node.node_type === "close_conversation") {
        closedConversation = true;
      }
      currentKey = ext.nextKey;
      continue;
    }
    if (node.node_type === "end") {
      await logEvent(db, run.id, "completed", node.node_key);
      await endRun(db, run.id, "completed", "end_node");
      return finish("completed");
    }
    if (node.node_type === "ai_agent") {
      const cfg = node.config as AiAgentNodeConfig;
      // End the run first so the agent's reply (and the customer's next
      // message) isn't treated as input to this flow.
      await endRun(db, run.id, "completed", "ai_agent_node");
      try {
        const { responded } = await handOffRunToAiAgent(
          db,
          run,
          cfg,
          interpolateVars(cfg.goal ?? "", varsFor(run)),
        );
        await logEvent(db, run.id, "completed", node.node_key, {
          reason: "handed_to_ai_agent",
          responded_now: responded,
        });
      } catch (err) {
        await logEvent(db, run.id, "error", node.node_key, {
          reason: "ai_agent_handoff_failed",
          detail: err instanceof Error ? err.message : String(err),
        });
      }
      return finish("completed");
    }
    // Unknown node type — shouldn't happen given the CHECK constraint.
    await logEvent(db, run.id, "error", node.node_key, {
      reason: `unknown_node_type:${node.node_type}`,
    });
    await endRun(db, run.id, "failed", "unknown_node_type");
    return finish("completed");
  }
  // Safety break — log + fail.
  await logEvent(db, run.id, "error", currentKey, {
    reason: "advance_loop_safety_break",
  });
  await endRun(db, run.id, "failed", "advance_loop_overflow");
  return finish("completed");
}

/**
 * Optimistic UPDATE — only advance current_node_key when it matches
 * the value we read at the top of dispatch. If another webhook beat
 * us, the row's pointer has already moved and our UPDATE returns
 * zero rows; we treat that as a no-op and let the other run continue.
 */
async function advanceCurrentNodeKey(
  db: AdminClient,
  runId: string,
  expectedOldKey: string | null,
  newKey: string,
): Promise<boolean> {
  // PostgREST: when expectedOldKey is null we can't `.eq` (would match
  // any row); use `.is('current_node_key', null)` instead.
  let q = db
    .from("flow_runs")
    .update({
      current_node_key: newKey,
      last_advanced_at: new Date().toISOString(),
    })
    .eq("id", runId)
    .eq("status", "active");
  if (expectedOldKey === null) {
    q = q.is("current_node_key", null);
  } else {
    q = q.eq("current_node_key", expectedOldKey);
  }
  const { data, error } = await q.select("id");
  if (error) {
    console.error("[flows] advanceCurrentNodeKey error:", error.message);
    return false;
  }
  return Array.isArray(data) && data.length > 0;
}

async function scheduleSuspendingNodePaths(
  db: AdminClient,
  run: FlowRunRow,
  node: FlowNodeRow,
  advanced: boolean,
): Promise<void> {
  if (!advanced) return;
  const cfg = parseReplyTimeout(node.config as Record<string, unknown>);
  if (cfg) await scheduleReplyTimeout(db, run, node.node_key, cfg);
  // Capture nodes advance on the customer's submission so Next step can
  // read the captured vars; only reply-branch nodes fork immediately.
  if (CAPTURE_NODE_TYPES.has(node.node_type)) return;
  await startIndependentNextStep(db, run, node);
}

/** Nodes whose Next step waits for the customer's reply. */
const CAPTURE_NODE_TYPES = new Set(["collect_input", "send_address", "send_flow"]);

/**
 * Runs suspended before capture nodes waited for the reply already forked
 * Next step when the prompt was sent — don't execute it a second time.
 */
async function nextStepAlreadyStarted(
  db: AdminClient,
  runId: string,
  nodeKey: string,
): Promise<boolean> {
  const { data } = await db
    .from("flow_run_events")
    .select("id")
    .eq("event_type", "started")
    .filter("payload->>parent_run_id", "eq", runId)
    .filter("payload->>source_node_key", "eq", nodeKey)
    .limit(1);
  return Array.isArray(data) && data.length > 0;
}

/** A reply branch ending must not cancel the unconditional Next step path. */
async function startIndependentNextStep(
  db: AdminClient,
  run: FlowRunRow,
  node: FlowNodeRow
): Promise<void> {
  const next = node.config.next_node_key;
  if (typeof next !== 'string' || !next.trim()) return;
  const depth = run.external_idempotency_key?.startsWith('next_step:')
    ? Number(run.external_idempotency_key.split(':')[1]) + 1
    : 1;
  if (depth > 64) {
    await logEvent(db, run.id, 'error', node.node_key, {
      reason: 'next_step_branch_limit',
    });
    return;
  }
  const { data: source } = await db
    .from('flow_runs')
    .select('*')
    .eq('id', run.id)
    .maybeSingle();
  if (!source) return;
  // Stable across concurrent attempts for the same prompt, including after
  // the child completes (the existing external-key index only covers live runs).
  const hash = createHash('sha256')
    .update(
      `${run.id}:${node.node_key}:${source.last_advanced_at}:${source.last_prompt_message_id}`
    )
    .digest('hex');
  const id = `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
  const { data: child, error } = await db
    .from('flow_runs')
    .insert({
      id,
      flow_id: run.flow_id,
      account_id: run.account_id,
      user_id: run.user_id,
      contact_id: run.contact_id,
      conversation_id: source.conversation_id,
      status: 'active',
      current_node_key: next.trim(),
      vars: source.vars ?? {},
      external_idempotency_key: `next_step:${depth}:${run.id}:${node.node_key}:${id}`,
    })
    .select('*')
    .single();
  if (error?.code === '23505') return;
  if (error || !child) {
    await logEvent(db, run.id, 'error', node.node_key, {
      reason: 'next_step_start_failed',
      detail: error?.message,
    });
    return;
  }
  await logEvent(db, child.id, 'started', next.trim(), {
    source: 'next_step',
    parent_run_id: run.id,
    source_node_key: node.node_key,
  });
  const nodes = await loadAllNodes(db, run.flow_id);
  await advanceFromNodeKey(db, child as FlowRunRow, next.trim(), nodes);
}

// ============================================================
// Public entry point — the webhook calls this on every inbound.
// ============================================================

export async function dispatchInboundToFlows(
  input: DispatchInboundInput & { isFirstInboundMessage: boolean },
): Promise<DispatchInboundResult> {
  const db = supabaseAdmin();
  try {
    const activeRuns = await loadActiveRunsForContact(
      db,
      input.accountId,
      input.contactId,
    );

    if (activeRuns.length > 0) {
      const dupe = await isDuplicateInbound(
        db,
        input.accountId,
        input.contactId,
        input.message.meta_message_id,
      );
      if (dupe) {
        return {
          consumed: true,
          flow_run_id: activeRuns[0]!.id,
          outcome: "duplicate_inbound_ignored",
        };
      }

      const candidates = await buildInboundRunCandidates(db, activeRuns);

      // Any customer response ends silence for all outstanding prompts,
      // including independent Next step paths. Unconditional waits survive.
      for (const activeRun of activeRuns) {
        await cancelAllReplyTimeouts(db, activeRun.id);
      }

      // A cart answers no prompt: start the order flow, and never count it
      // as a wrong reply against a run that is waiting for something else.
      if (input.message.kind === "cart_order") {
        const orderFlow = await findCartOrderEntryFlow(
          db,
          input.accountId,
          input.message,
        );
        if (orderFlow?.entry_node_id) {
          const nodes = await loadAllNodes(db, orderFlow.id);
          return startNewRun(db, orderFlow, input, nodes);
        }
        return { consumed: false, outcome: "no_match" };
      }

      if (input.message.kind === "text") {
        const keywordExit = await applyFlowExitEventWithClient(db, {
          accountId: input.accountId,
          contactId: input.contactId,
          event: { type: "keyword", text: input.message.text },
        });
        const endedActive = activeRuns.find((run) =>
          keywordExit.endedRunIds.includes(run.id),
        );
        if (endedActive) {
          return startMatchingFlowAfterExit(db, input, endedActive.id);
        }

        const suspending = pickSuspendingRunForFallback(candidates);
        if (suspending) {
          const yielded = await maybeYieldActiveRunToAnotherFlow(
            db,
            suspending,
            input,
          );
          if (yielded) return yielded;
        }
      }

      const matchedRun = routeInboundToActiveRun(
        candidates,
        input.message,
        matchReplyId,
      );
      if (matchedRun) {
        const nodes = await loadAllNodes(db, matchedRun.flow_id);
        return handleReplyForActiveRun(db, matchedRun, input, nodes);
      }

      // A template quick-reply tap no in-progress step is waiting for
      // (e.g. a broadcast template while another flow is mid-way): start
      // the template-response flow for it instead of feeding the tap to
      // the unrelated run's fallback.
      const templateFlow = await findTemplateResponseEntryFlow(
        db,
        input.accountId,
        input.message,
      );
      if (templateFlow?.entry_node_id) {
        const nodes = await loadAllNodes(db, templateFlow.id);
        return startNewRun(db, templateFlow, input, nodes);
      }

      // Stale submission of a form this engine sent: the run it belongs to
      // is no longer waiting on it, so don't hand it to another run.
      const staleForm =
        input.message.kind === "form_reply" &&
        parseFlowFormToken(input.message.flow_token) != null;
      const fallbackRun = staleForm
        ? null
        : pickSuspendingRunForFallback(candidates);
      if (fallbackRun) {
        const nodes = await loadAllNodes(db, fallbackRun.flow_id);
        return handleReplyForActiveRun(db, fallbackRun, input, nodes);
      }

      return {
        consumed: true,
        flow_run_id: activeRuns[0]!.id,
        outcome: "no_match",
      };
    }

    if (input.message.kind === "text") {
      await applyFlowExitEventWithClient(db, {
        accountId: input.accountId,
        contactId: input.contactId,
        event: { type: "keyword", text: input.message.text },
      });
    }

    const flow = await findEntryFlow(
      db,
      input.accountId,
      input.message,
      input.isFirstInboundMessage,
    );
    if (!flow || !flow.entry_node_id) {
      return { consumed: false, outcome: "no_match" };
    }
    const nodes = await loadAllNodes(db, flow.id);
    return startNewRun(db, flow, input, nodes);
  } catch (err) {
    console.error(
      "[flows] dispatchInboundToFlows threw:",
      err instanceof Error ? err.message : err,
    );
    return { consumed: false, outcome: "no_match" };
  }
}

/**
 * Active run's flow opted into "end when they enter another flow",
 * and this inbound text matches a *different* flow's start trigger.
 * End the current run so the unique index frees, then start the other.
 */
async function maybeYieldActiveRunToAnotherFlow(
  db: AdminClient,
  activeRun: FlowRunRow,
  input: DispatchInboundInput & { isFirstInboundMessage: boolean },
): Promise<DispatchInboundResult | null> {
  const other = await findEntryFlow(
    db,
    input.accountId,
    input.message,
    input.isFirstInboundMessage,
  );
  if (!other || other.id === activeRun.flow_id || !other.entry_node_id) {
    return null;
  }
  const current = await loadFlow(db, activeRun.flow_id);
  if (!current) return null;
  const exits = parseExitConfig(current.exit_config);
  if (
    !exitConfigMatchesEvent(
      exits,
      { type: "another_flow", incomingFlowId: other.id },
      current.id,
    )
  ) {
    return null;
  }
  await applyFlowExitEventWithClient(db, {
    accountId: input.accountId,
    contactId: input.contactId,
    event: { type: "another_flow", incomingFlowId: other.id },
    exceptFlowId: other.id,
  });
  const nodes = await loadAllNodes(db, other.id);
  return startNewRun(db, other, input, nodes);
}

/** After a keyword exit killed the active run, try to start a matching flow. */
async function startMatchingFlowAfterExit(
  db: AdminClient,
  input: DispatchInboundInput & { isFirstInboundMessage: boolean },
  endedRunId: string,
): Promise<DispatchInboundResult> {
  const flow = await findEntryFlow(
    db,
    input.accountId,
    input.message,
    input.isFirstInboundMessage,
  );
  if (!flow || !flow.entry_node_id) {
    return {
      consumed: true,
      flow_run_id: endedRunId,
      outcome: "ended_by_exit",
    };
  }
  const nodes = await loadAllNodes(db, flow.id);
  return startNewRun(db, flow, input, nodes);
}

/**
 * The payment buttons on the first recovery message stay tappable, so a
 * customer can change their mind at any later step. Returns the review step
 * for the tapped method.
 */
function findPaymentSwitch(
  currentNode: FlowNodeRow,
  nodes: Map<string, FlowNodeRow>,
  message: ParsedInbound,
): FlowNodeRow | null {
  if (
    message.kind !== "interactive_reply" ||
    !["send_buttons", "send_address", "collect_payment"].includes(currentNode.node_type)
  ) return null;
  for (const node of nodes.values()) {
    if (node.node_type !== "send_template") continue;
    const key = matchReplyId(node, message.reply_id, message.reply_title);
    const target = key ? nodes.get(key) : null;
    if (target?.node_type !== "recover_checkout") continue;
    // Tapping UPI again while its link is open changes nothing.
    if (currentNode.node_type === "collect_payment" && target.config.action !== "prepare_cod")
      return null;
    return target;
  }
  return null;
}

async function handleReplyForActiveRun(
  db: AdminClient,
  run: FlowRunRow,
  input: DispatchInboundInput,
  nodes: Map<string, FlowNodeRow>,
): Promise<DispatchInboundResult> {
  const message = input.message;
  await primeContactVars(db, run);

  // Any customer response ends the no-response timer, even without a branch match.
  await cancelAllReplyTimeouts(db, run.id);

  // Inbound may land on the canonical inbox thread while the run still
  // points at an older duplicate shell — keep them aligned so close
  // and outbound sends hit the conversation the agent sees.
  if (
    run.conversation_id &&
    run.conversation_id !== input.conversationId
  ) {
    const { error: syncErr } = await db
      .from("flow_runs")
      .update({ conversation_id: input.conversationId })
      .eq("id", run.id);
    if (!syncErr) {
      run.conversation_id = input.conversationId;
    }
  }

  // Note: we intentionally do NOT persist the raw customer text. A
  // `collect_input` prompt that asks "what's your card number?" would
  // otherwise leave the PAN sitting in flow_run_events.payload forever,
  // visible to anyone with access to the runs viewer or the events
  // table. Length is enough for "did they actually reply?" debugging;
  // for the captured value itself, the `node_entered` event already
  // records `captured_key` + `captured_length` after the var is stored.
  await logEvent(db, run.id, "reply_received", run.current_node_key, {
    meta_message_id: message.meta_message_id,
    reply_kind: message.kind,
    reply_id: message.kind === "interactive_reply" ? message.reply_id : null,
    text_length: message.kind === "text" ? message.text.length : null,
    address_fields:
      message.kind === "address_reply"
        ? Object.keys(message.values).length
        : null,
  });

  if (!run.current_node_key) {
    // Defensive — a run with status='active' but no current node is
    // malformed. Fail the run rather than spin.
    await endRun(db, run.id, "failed", "active_run_missing_current_node");
    return {
      consumed: true,
      flow_run_id: run.id,
      outcome: "no_match",
    };
  }

  const currentNode = nodes.get(run.current_node_key) ?? null;
  if (!currentNode) {
    await endRun(db, run.id, "failed", "current_node_not_found");
    return { consumed: true, flow_run_id: run.id, outcome: "no_match" };
  }

  const switchTo = findPaymentSwitch(currentNode, nodes, message);
  if (switchTo && currentNode.node_type === "collect_payment") {
    if ((await releaseCheckoutPayment(db, run)) === "kept") {
      await engineSendText({
        accountId: run.account_id,
        userId: run.user_id,
        conversationId: run.conversation_id!,
        contactId: run.contact_id!,
        text: "Your UPI payment is already in progress, so we have kept it. If you have not paid yet, you can still use the payment link above.",
      });
      return { consumed: true, flow_run_id: run.id, outcome: "advanced" };
    }
    await db.from("flow_runs").update({ status: "active" }).eq("id", run.id).eq("status", "waiting");
    run.status = "active";
    const switched = await advanceFromNodeKey(db, run, switchTo.node_key, nodes);
    return { consumed: true, flow_run_id: run.id, outcome: switched.outcome };
  }

  // Payment is confirmed only by the gateway. Questions and "I paid" replies
  // must not exhaust the reply fallback policy or cancel unpaid reminders.
  if (currentNode.node_type === "collect_payment") {
    return { consumed: false, flow_run_id: run.id, outcome: "no_match" };
  }

  // A wait step asks nothing, so messages sent meanwhile aren't wrong
  // replies. Exhausting the fallback policy here would cancel whatever is
  // scheduled after the wait.
  if (currentNode.node_type === "wait") {
    return { consumed: false, flow_run_id: run.id, outcome: "no_match" };
  }

  // Ways a reply can advance:
  //   1. Interactive button/list tap on send_buttons/send_list/send_template.
  //   2. Text that matches a send_template quick-reply label (typed or quoted).
  //   3. Text reply on a collect_input node — capture into vars.
  //   4. Address form submit on a send_address node — capture into vars.
  //
  // Everything else falls through to the fallback policy below.
  let matched: string | null = null;
  if (
    message.kind === "interactive_reply" &&
    (currentNode.node_type === "send_buttons" ||
      currentNode.node_type === "send_list" ||
      currentNode.node_type === "send_template")
  ) {
    matched = matchReplyId(
      currentNode,
      message.reply_id,
      message.reply_title,
    );
  } else if (
    message.kind === "text" &&
    currentNode.node_type === "send_template"
  ) {
    const trimmed = message.text.trim();
    if (trimmed) {
      matched = matchReplyId(currentNode, trimmed, trimmed);
    }
  } else if (
    message.kind === "text" &&
    currentNode.node_type === "collect_input"
  ) {
    const cfg = currentNode.config as unknown as CollectInputNodeConfig;
    const captured = message.text.trim();
    if (captured.length > 0 && cfg.var_key) {
      // Persist captured value + reset reprompt count atomically.
      const newVars = { ...run.vars, [cfg.var_key]: captured };
      const { error: capErr } = await db
        .from("flow_runs")
        .update({
          vars: newVars,
          reprompt_count: 0,
        })
        .eq("id", run.id);
      if (!capErr) {
        // Mirror the UPDATE in-memory so downstream interpolation in
        // the advance loop sees the captured var without us having to
        // re-SELECT the whole row.
        run.vars = newVars;
        run.reprompt_count = 0;
        await logEvent(db, run.id, "node_entered", currentNode.node_key, {
          captured_key: cfg.var_key,
          captured_length: captured.length,
        });
        matched = cfg.next_node_key;
      }
    }
  } else if (
    message.kind === "address_reply" &&
    currentNode.node_type === "send_address"
  ) {
    const cfg = currentNode.config as unknown as SendAddressNodeConfig;
    if (cfg.var_key && message.formatted.trim()) {
      const captured = addressReplyToFlowVar({
        formatted: message.formatted,
        values: message.values,
        saved_address_id: message.saved_address_id,
      });
      const newVars = { ...run.vars, [cfg.var_key]: captured };
      const { error: capErr } = await db
        .from("flow_runs")
        .update({
          vars: newVars,
          reprompt_count: 0,
        })
        .eq("id", run.id);
      if (!capErr) {
        run.vars = newVars;
        run.reprompt_count = 0;
        await logEvent(db, run.id, "node_entered", currentNode.node_key, {
          captured_key: cfg.var_key,
          captured_length: message.formatted.length,
          address_fields: Object.keys(message.values).length,
        });
        matched = cfg.next_node_key;
      }
    }
  } else if (
    message.kind === "form_reply" &&
    currentNode.node_type === "send_flow"
  ) {
    const cfg = currentNode.config as unknown as SendFlowNodeConfig;
    if (cfg.var_key && message.formatted.trim()) {
      const captured = flowFormReplyToFlowVar({
        formatted: message.formatted,
        values: message.values,
        flow_id: message.flow_id,
      });
      const newVars = { ...run.vars, [cfg.var_key]: captured };
      const { error: capErr } = await db
        .from("flow_runs")
        .update({
          vars: newVars,
          reprompt_count: 0,
        })
        .eq("id", run.id);
      if (!capErr) {
        run.vars = newVars;
        run.reprompt_count = 0;
        await logEvent(db, run.id, "node_entered", currentNode.node_key, {
          captured_key: cfg.var_key,
          captured_length: message.formatted.length,
          form_fields: Object.keys(message.values).length,
        });
        matched = cfg.next_node_key;
      }
    }
  }

  matched ??= switchTo?.node_key ?? null;

  if (matched) {
    const target = nodes.get(matched);
    if (
      target?.node_type === 'recover_checkout' &&
      target.config.action === 'place_cod'
    ) {
      // COD creation requires a fresh button tap on the displayed summary.
      if (
        message.kind !== 'interactive_reply' ||
        currentNode.node_type !== 'send_buttons' ||
        !/\{\{\s*vars\.checkout_order_summary\s*\}\}/.test(
          withoutVariableFallbacks(String(currentNode.config.text ?? ''))
        )
      )
        return { consumed: true, flow_run_id: run.id, outcome: 'no_match' };
      try {
        if (await refreshStaleCodQuote(db, run)) {
          // Nothing is ordered on an old quote: show the summary again.
          await engineSendText({
            accountId: run.account_id,
            userId: run.user_id,
            conversationId: run.conversation_id!,
            contactId: run.contact_id!,
            text: 'It has been a while, so we checked your order again. Please review it and confirm once more.',
          });
          await sendButtonsAndSuspend(db, run, currentNode);
          await scheduleSuspendingNodePaths(db, run, currentNode, true);
          return { consumed: true, flow_run_id: run.id, outcome: 'advanced' };
        }
        await confirmRecoveryCod(db, run);
      } catch (error) {
        run.vars = {
          ...run.vars,
          checkout_recovery_error:
            error instanceof Error ? error.message : 'COD confirmation failed.',
        };
        await db.from('flow_runs').update({ vars: run.vars }).eq('id', run.id);
        matched = String(target.config.failed_next ?? '');
      }
    }
    if (
      CAPTURE_NODE_TYPES.has(currentNode.node_type) &&
      (await nextStepAlreadyStarted(db, run.id, currentNode.node_key))
    ) {
      await cancelAllReplyTimeouts(db, run.id);
      await endRun(db, run.id, 'completed', 'input_received');
      return { consumed: true, flow_run_id: run.id, outcome: 'completed' };
    }
    // Reset reprompt count on a successful match. Skip the write when
    // already 0 — the collect_input capture branch above already
    // zeroed it, and interactive-reply matches against a fresh run
    // (post-prior-reset) are also already 0. The previous re-read of
    // the whole row was needed only because we weren't mirroring the
    // capture UPDATE into the in-memory `run`; now that we do, the
    // local copy is the source of truth.
    if (run.reprompt_count !== 0) {
      const { error } = await db
        .from("flow_runs")
        .update({ reprompt_count: 0 })
        .eq("id", run.id);
      if (!error) run.reprompt_count = 0;
    }
    await cancelAllReplyTimeouts(db, run.id);
    const advanceResult = await advanceFromNodeKey(db, run, matched, nodes);
    return {
      consumed: true,
      flow_run_id: run.id,
      outcome: advanceResult.outcome,
      suppress_inbox_reopen: advanceResult.closed_conversation,
    };
  }

  // The customer can't be answering a prompt Meta never delivered (e.g.
  // 131049). End the run so it stops capturing their messages, and let the
  // AI / automations respond instead.
  if (await promptWasUndelivered(db, run)) {
    await logEvent(db, run.id, "fallback_fired", run.current_node_key, {
      action: "release",
      reason: "prompt_undelivered",
    });
    await endRun(db, run.id, "failed", "prompt_undelivered");
    return { consumed: false, flow_run_id: run.id, outcome: "no_match" };
  }

  // No match → fallback. Apply the policy.
  const policy = resolveFallbackPolicy(
    (await loadFlow(db, run.flow_id))?.fallback_policy,
  );

  // A template can't be re-sent as a reprompt (it's a paid, possibly
  // throttled send), so "reprompt" on one would silently swallow the
  // message. Leave the run waiting for a button tap and pass it on.
  if (
    currentNode.node_type === "send_template" &&
    policy.on_unknown_reply === "reprompt"
  ) {
    await logEvent(db, run.id, "fallback_fired", run.current_node_key, {
      action: "ignore",
      reason: "template_not_repromptable",
    });
    return { consumed: false, flow_run_id: run.id, outcome: "no_match" };
  }

  const newReprompts = run.reprompt_count + 1;
  await db
    .from("flow_runs")
    .update({ reprompt_count: newReprompts })
    .eq("id", run.id);

  const action = decideFallback({ policy, reprompt_count: newReprompts });
  await logEvent(db, run.id, "fallback_fired", run.current_node_key, {
    action: action.type,
    reprompt_count: newReprompts,
  });
  if (action.type === "ignore") {
    // Don't consume — let automations have a shot at it.
    return { consumed: false, flow_run_id: run.id, outcome: "no_match" };
  }
  if (action.type === "reprompt") {
    // Re-send the same prompt. Same node, no current_node_key change.
    if (currentNode.node_type === "send_buttons") {
      await sendButtonsAndSuspend(db, run, currentNode);
    } else if (currentNode.node_type === "send_list") {
      await sendListAndSuspend(db, run, currentNode);
    } else if (currentNode.node_type === "collect_input") {
      // Customer typed something we couldn't accept (empty after trim,
      // or var_key missing — rare). Re-send the prompt so they try again.
      const cfg = currentNode.config as unknown as CollectInputNodeConfig;
      try {
        await engineSendText({
          accountId: run.account_id,
    userId: run.user_id,
          conversationId: run.conversation_id!,
          contactId: run.contact_id!,
          text: interpolateVars(cfg.prompt_text, varsFor(run)),
        });
      } catch (err) {
        await logEvent(db, run.id, "error", currentNode.node_key, {
          reason: "reprompt_send_failed",
          detail: err instanceof Error ? err.message : String(err),
        });
      }
    } else if (currentNode.node_type === "send_address") {
      const cfg = currentNode.config as unknown as SendAddressNodeConfig;
      try {
        const prefill =
          cfg.prefill_from_shopify === false
            ? { values: undefined, savedAddresses: undefined }
            : await resolveShopifyAddressPrefill({
                accountId: run.account_id,
                contactId: run.contact_id!,
                country: cfg.country,
                vars: run.vars,
                fetchFromShopify: true,
              });
        await engineSendAddressMessage({
          accountId: run.account_id,
          userId: run.user_id,
          conversationId: run.conversation_id!,
          contactId: run.contact_id!,
          bodyText: interpolateVars(cfg.body_text, varsFor(run)),
          country: cfg.country,
          headerText: cfg.header_text
            ? interpolateVars(cfg.header_text, varsFor(run))
            : undefined,
          footerText: cfg.footer_text
            ? interpolateVars(cfg.footer_text, varsFor(run))
            : undefined,
          values: prefill.values,
          savedAddresses: prefill.savedAddresses,
        });
      } catch (err) {
        await logEvent(db, run.id, "error", currentNode.node_key, {
          reason: "reprompt_send_failed",
          detail: err instanceof Error ? err.message : String(err),
        });
      }
    } else if (currentNode.node_type === "send_flow") {
      const cfg = currentNode.config as unknown as SendFlowNodeConfig;
      try {
        const flowToken = `${run.id}:${currentNode.node_key}:${Date.now()}`;
        await engineSendFlowMessage({
          accountId: run.account_id,
          userId: run.user_id,
          conversationId: run.conversation_id!,
          contactId: run.contact_id!,
          bodyText: interpolateVars(cfg.body_text, varsFor(run)),
          flowId: interpolateVars(cfg.flow_id, varsFor(run)),
          flowCta: interpolateVars(cfg.flow_cta, varsFor(run)),
          flowToken,
          flowMessageVersion: cfg.flow_message_version ?? "3",
          mode: cfg.flow_mode === "draft" ? "draft" : undefined,
          headerText: cfg.header_text
            ? interpolateVars(cfg.header_text, varsFor(run))
            : undefined,
          footerText: cfg.footer_text
            ? interpolateVars(cfg.footer_text, varsFor(run))
            : undefined,
          flowScreen: cfg.flow_screen
            ? interpolateVars(cfg.flow_screen, varsFor(run))
            : undefined,
          flowData: cfg.flow_data
            ? Object.fromEntries(
                Object.entries(cfg.flow_data).map(([k, v]) => [
                  k,
                  interpolateVars(v, varsFor(run)),
                ]),
              )
            : undefined,
        });
      } catch (err) {
        await logEvent(db, run.id, "error", currentNode.node_key, {
          reason: "reprompt_send_failed",
          detail: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return { consumed: true, flow_run_id: run.id, outcome: "fallback_fired" };
  }
  if (action.type === "handoff") {
    if (run.conversation_id) {
      // Hand the thread to an agent in the Open filter. A `pending` status
      // here hid the conversation from the default inbox view entirely.
      const { data: reopened } = await db
        .from("conversations")
        .update({ status: "open", updated_at: new Date().toISOString() })
        .eq("id", run.conversation_id)
        .neq("status", "open")
        .select("id");
      if (reopened?.length) {
        await insertConversationStatusMessage({
          db,
          conversationId: run.conversation_id,
          status: "open",
          actor: { kind: "flow" },
        });
      }
    }
    await logEvent(db, run.id, "handoff", run.current_node_key, {
      reason: "fallback_exhausted",
    });
    await endRun(db, run.id, "handed_off", "fallback_exhausted");
    return { consumed: true, flow_run_id: run.id, outcome: "handed_off" };
  }
  // action.type === 'end'
  await endRun(db, run.id, "completed", "fallback_exhausted_end");
  return { consumed: true, flow_run_id: run.id, outcome: "completed" };
}

async function startNewRun(
  db: AdminClient,
  flow: FlowRow,
  input: DispatchInboundInput,
  nodes: Map<string, FlowNodeRow>,
): Promise<DispatchInboundResult> {
  await applyFlowExitEventWithClient(db, {
    accountId: input.accountId,
    contactId: input.contactId,
    event: { type: "another_flow", incomingFlowId: flow.id },
    exceptFlowId: flow.id,
  });

  const idempotencyKey = `inbound:${flow.id}:${input.message.meta_message_id}`;
  const existing = await findActiveRunByIdempotencyKey(
    db,
    flow.account_id,
    flow.id,
    idempotencyKey,
  );
  if (existing) {
    return {
      consumed: true,
      flow_run_id: existing.id,
      outcome: "duplicate_inbound_ignored",
    };
  }

  // A template-response flow can branch per button: start on the tapped
  // button's node rather than the shared entry node.
  const startKey =
    flow.trigger_type === "template_response" &&
    input.message.kind === "interactive_reply"
      ? resolveTemplateResponseStartKey({
          entry_node_id: flow.entry_node_id,
          trigger_config: flow.trigger_config as Record<string, unknown>,
          reply_id: input.message.reply_id,
          reply_title: input.message.reply_title,
        })
      : flow.entry_node_id;
  if (!startKey || !nodes.has(startKey)) {
    return { consumed: false, outcome: "no_match" };
  }

  const { data: inserted, error: insErr } = await db
    .from("flow_runs")
    .insert({
      flow_id: flow.id,
      account_id: flow.account_id,
      user_id: flow.user_id,
      contact_id: input.contactId,
      conversation_id: input.conversationId,
      status: "active",
      current_node_key: startKey,
      external_idempotency_key: idempotencyKey,
      ...(input.message.kind === "cart_order" && {
        vars: cartFlowVars(input.message.cart),
      }),
    })
    .select("*")
    .maybeSingle();
  if (insErr || !inserted) {
    if (isExternalIdempotencyConflict(insErr)) {
      const raced = await findActiveRunByIdempotencyKey(
        db,
        flow.account_id,
        flow.id,
        idempotencyKey,
      );
      if (raced) {
        return {
          consumed: true,
          flow_run_id: raced.id,
          outcome: "duplicate_inbound_ignored",
        };
      }
    }
    if (insErr) {
      console.error("[flows] startNewRun insert error:", insErr.message);
    }
    return { consumed: false, outcome: "no_match" };
  }
  const run = inserted as FlowRunRow;
  await logEvent(db, run.id, "started", startKey, {
    flow_id: flow.id,
    trigger_type: flow.trigger_type,
    meta_message_id: input.message.meta_message_id,
  });
  // Bump the flow's execution counter — used by the builder UI to
  // surface "X runs since activation" on the flow card.
  //
  // Atomic RPC (migration 012) rather than read-modify-write: two
  // concurrent webhooks starting runs for different contacts on the
  // same flow would otherwise both read N and both write N+1, losing
  // a count. Mirrors the automations engine's use of
  // `increment_automation_execution_count` (migration 007).
  const { error: incErr } = await db.rpc("increment_flow_execution_count", {
    p_flow_id: flow.id,
  });
  if (incErr) {
    // Non-fatal — the run itself succeeded; only the counter is off.
    console.error("[flows] execution_count rpc error:", incErr.message);
  }

  // Run the advance loop starting from the entry node.
  const outcome = await advanceFromNodeKey(db, run, startKey, nodes);
  return {
    consumed: true,
    flow_run_id: run.id,
    outcome: outcome.outcome === "advanced" ? "started" : outcome.outcome,
    suppress_inbox_reopen: outcome.closed_conversation,
  };
}

/**
 * Start a flow from an external trigger (webhook, Shopify, tag, etc.).
 */
export async function startFlowForExternalEvent(input: {
  flow: FlowRow;
  contactId: string;
  conversationId: string;
  initialVars?: Record<string, unknown>;
  messageText?: string;
  /** When set, start here instead of `flow.entry_node_id` (shipment branches). */
  startNodeKey?: string | null;
}): Promise<{ ok: boolean; flow_run_id?: string }> {
  const db = supabaseAdmin();
  const nodes = await loadAllNodes(db, input.flow.id);
  const startKey =
    input.startNodeKey?.trim() ||
    resolveFlowStartNodeKey({
      entry_node_id: input.flow.entry_node_id,
      trigger_type: input.flow.trigger_type,
      trigger_config: input.flow.trigger_config as Record<string, unknown>,
      vars: input.initialVars,
    });
  if (!startKey || !nodes.has(startKey)) {
    return { ok: false };
  }

  const idempotencyKey = buildExternalIdempotencyKey(
    input.flow,
    input.initialVars,
  );
  if (idempotencyKey) {
    const existing = await findActiveRunByIdempotencyKey(
      db,
      input.flow.account_id,
      input.flow.id,
      idempotencyKey,
    );
    if (existing) {
      return { ok: true, flow_run_id: existing.id };
    }
  }

  await applyFlowExitEventWithClient(db, {
    accountId: input.flow.account_id,
    contactId: input.contactId,
    event: { type: "another_flow", incomingFlowId: input.flow.id },
    exceptFlowId: input.flow.id,
  });

  const { data: inserted, error: insErr } = await db
    .from("flow_runs")
    .insert({
      flow_id: input.flow.id,
      account_id: input.flow.account_id,
      user_id: input.flow.user_id,
      contact_id: input.contactId,
      conversation_id: input.conversationId,
      status: "active",
      current_node_key: startKey,
      vars: input.initialVars ?? {},
      external_idempotency_key: idempotencyKey,
    })
    .select("*")
    .maybeSingle();

  if (insErr || !inserted) {
    if (idempotencyKey && isExternalIdempotencyConflict(insErr)) {
      const raced = await findActiveRunByIdempotencyKey(
        db,
        input.flow.account_id,
        input.flow.id,
        idempotencyKey,
      );
      if (raced) return { ok: true, flow_run_id: raced.id };
    }
    if (insErr) {
      console.error("[flows] startFlowForExternalEvent:", insErr?.message);
    }
    return { ok: false };
  }

  const run = inserted as FlowRunRow;
  await logEvent(db, run.id, "started", startKey, {
    flow_id: input.flow.id,
    trigger_type: input.flow.trigger_type,
    source: "external",
  });

  await db.rpc("increment_flow_execution_count", { p_flow_id: input.flow.id });

  await advanceFromNodeKey(db, run, startKey, nodes);
  return { ok: true, flow_run_id: run.id };
}

/**
 * Resume flow runs parked at wait nodes. Called from flows cron.
 */
export async function resumeFlowPendingExecutions(flowRunId?: string): Promise<number> {
  const db = supabaseAdmin();
  const now = new Date().toISOString();
  let pendingQuery = db.from("flow_pending_executions").select("*").eq("status", "pending").lte("run_at", now);
  if (flowRunId) pendingQuery = pendingQuery.eq("flow_run_id", flowRunId);
  const { data: pending } = await pendingQuery.limit(50);

  let resumed = 0;
  for (const row of pending ?? []) {
    const p = row as {
      id: string
      flow_run_id: string
      flow_id: string
      next_node_key: string
      vars: Record<string, unknown>
      execution_kind?: string
      source_node_key?: string | null
    };

    const kind = p.execution_kind ?? "wait";

    // The due list is a snapshot. A reply may have cancelled a timeout,
    // or another cron invocation may already have picked up this row.
    const { data: claimed } = await db
      .from('flow_pending_executions')
      .update({ status: 'done' })
      .eq('id', p.id)
      .eq('status', 'pending')
      .select('id')
      .maybeSingle();
    if (!claimed) continue;

    if (kind === "reply_timeout") {
      const { data: runRow } = await db
        .from("flow_runs")
        .select("*")
        .eq("id", p.flow_run_id)
        .eq("status", "active")
        .maybeSingle();

      if (!runRow) {
        await db
          .from("flow_pending_executions")
          .update({ status: "failed" })
          .eq("id", p.id);
        continue;
      }

      const nodes = await loadAllNodes(db, p.flow_id);
      const sourceNode = p.source_node_key
        ? nodes.get(p.source_node_key) ?? null
        : null;
      const mustStayOnSource =
        sourceNode != null && isSuspendingNodeType(sourceNode.node_type);
      if (mustStayOnSource && runRow.current_node_key !== p.source_node_key) {
        await db
          .from("flow_pending_executions")
          .update({ status: "failed" })
          .eq("id", p.id);
        continue;
      }

      const run = runRow as FlowRunRow;
      await logEvent(db, run.id, "timeout", p.source_node_key ?? null, {
        reason: "no_reply",
      });
      await advanceFromNodeKey(db, run, p.next_node_key, nodes);
      await db
        .from("flow_pending_executions")
        .update({ status: "done" })
        .eq("id", p.id);
      resumed += 1;
      continue;
    }

    if (kind !== "wait") {
      await db
        .from("flow_pending_executions")
        .update({ status: "failed" })
        .eq("id", p.id);
      continue;
    }

    const { data: runRow } = await db
      .from("flow_runs")
      .select("*")
      .eq("id", p.flow_run_id)
      .eq("status", "waiting")
      .maybeSingle();

    if (!runRow) {
      await db.from("flow_pending_executions").update({ status: "failed" }).eq("id", p.id);
      continue;
    }

    if (p.source_node_key && runRow.current_node_key !== p.source_node_key) continue;
    const run = { ...(runRow as FlowRunRow), vars: p.vars, status: "active" as const, current_node_key: p.next_node_key };
    let resumeQuery = db.from("flow_runs").update({
      status: "active", vars: p.vars, current_node_key: p.next_node_key, last_advanced_at: now,
    }).eq("id", p.flow_run_id).eq("status", "waiting");
    if (p.source_node_key) resumeQuery = resumeQuery.eq("current_node_key", p.source_node_key);
    const { data: activated } = await resumeQuery.select("id").maybeSingle();
    if (!activated) continue;

    const nodes = await loadAllNodes(db, p.flow_id);
    await advanceFromNodeKey(db, run, p.next_node_key, nodes);
    await db.from("flow_pending_executions").update({ status: "done" }).eq("id", p.id);
    resumed += 1;
  }
  return resumed;
}
