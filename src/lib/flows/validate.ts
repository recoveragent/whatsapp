import { CATALOG_LIMITS } from "@/lib/whatsapp/catalog-message";
import {
  isMediaFallbackUrl,
  MEDIA_FALLBACK_MESSAGE,
  failsOnMissingVariables,
  requiredFallbackIssues,
  variableFallbacks,
  withoutVariableFallbacks,
} from './variable-fallback';
import {
  buttonRoutesFromConfig,
  parseTemplateResponseConfig,
} from "./template-response-trigger";
import { CHECKOUT_RECOVERY_BRANCHES, checkoutRecoveryConfigErrors } from './checkout-recovery-config';
/**
 * Save-time validation for flows.
 *
 * Run before activation (not on every draft save) — drafts are
 * intentionally allowed to be incomplete so users can save progress
 * mid-build. The builder calls these from BOTH client (so the user
 * sees issues live) and server (so a broken POST/PUT can't slip in
 * via direct API call).
 *
 * Three rule categories:
 *   1. Trigger sanity — keyword flows need keywords, etc.
 *   2. Graph integrity — entry node exists, all next_node_key
 *      references resolve, no unreachable nodes, non-terminal nodes
 *      have an outgoing edge.
 *   3. Meta API limits — button title ≤20 chars, ≤3 buttons per
 *      send_buttons, ≤10 list rows total, ≤24 chars per list row
 *      title. Mirrors the runtime checks inside
 *      `src/lib/whatsapp/meta-api.ts` so save-time and send-time
 *      can never disagree.
 *
 * Issues carry enough field info that the builder can highlight the
 * exact input that triggered them. Node-scoped issues include
 * `node_key`; trigger-scoped use `scope: 'trigger'`.
 */

import { shopifyOrderTagConfigError } from "./shopify-order-tag-config";
import { PAYMENT_BRANCHES, paymentConfigErrors } from "./payment-config";
import { validateConditionPredicate, isShopifySubject } from "./conditions";
import type { ConditionNodeConfig, ConditionPredicate } from "./types";
import { INTERACTIVE_LIMITS } from "@/lib/whatsapp/meta-api";
import {
  collectFlowStartNodeKeys,
  selectedShipmentStatuses,
  shipmentRoutesFromConfig,
  SHOPIFY_SHIPMENT_NONE_KEY,
  SHOPIFY_SHIPMENT_STATUS_LABELS,
  SHOPIFY_SHIPMENT_STATUSES,
  WOOCOMMERCE_PAYMENT_TYPE_FILTERS,
} from "./trigger-types";
import {
  parseExitConfig,
  type FlowExitConfig,
} from "./exit-conditions";
import {
  parseReplyTimeout,
  nodeTypeHasReplyTimeoutSlot,
  isReplyTimeoutEnabled,
  hasReplyTimeoutTiming,
} from "./reply-timeout";
import { resolveUpdateContactFieldEntries } from "./extended-nodes-shared";
import {
  ABANDONED_CHECKOUT_SKIP_RECENT_ORDER_DAYS_MAX,
  ABANDONED_CHECKOUT_SKIP_RECENT_ORDER_DAYS_MIN,
} from "./abandoned-checkout-skip-recent-order";
import type { UpdateContactFieldNodeConfig } from "./types";

export interface ValidationIssue {
  severity: "error" | "warning";
  scope: "flow" | "trigger" | "node";
  /** Stable node_key the issue is attached to, when scope === 'node'. */
  node_key?: string;
  /** Dotted path to the bad field, e.g. 'buttons.0.title'. */
  field?: string;
  message: string;
}

interface FlowInput {
  name: string;
  trigger_type: import("@/lib/flows/trigger-types").FlowTriggerType;
  trigger_config: Record<string, unknown>;
  exit_config?: FlowExitConfig | Record<string, unknown> | null;
  entry_node_id: string | null;
}

interface NodeInput {
  node_key: string;
  node_type: string;
  config: Record<string, unknown>;
}

function collectReplyTimeoutIssues(
  node: NodeInput,
  knownKeys: Set<string>,
  issues: ValidationIssue[],
): void {
  const cfg = node.config;
  const next =
    typeof cfg.reply_timeout_next_node_key === "string"
      ? cfg.reply_timeout_next_node_key.trim()
      : "";
  const hasNext = next.length > 0;

  if (!isReplyTimeoutEnabled(cfg)) {
    return;
  }

  if (!hasReplyTimeoutTiming(cfg)) {
    if (hasNext) {
      issues.push({
        severity: "error",
        scope: "node",
        node_key: node.node_key,
        field: "reply_timeout_amount",
        message:
          "Timeout branch needs a duration, or disconnect the Timeout handle on the canvas.",
      });
    }
    return;
  }

  if (!hasNext) {
    issues.push({
      severity: "error",
      scope: "node",
      node_key: node.node_key,
      field: "reply_timeout_next_node_key",
      message: "Connect the Timeout handle on the canvas to a target node.",
    });
    return;
  }

  const parsed = parseReplyTimeout(cfg);
  if (!parsed) return;

  if (!knownKeys.has(parsed.next_node_key)) {
    issues.push({
      severity: "error",
      scope: "node",
      node_key: node.node_key,
      field: "reply_timeout_next_node_key",
      message: `Timeout branch points to non-existent node "${parsed.next_node_key}".`,
    });
  }
}

export function validateFlowForActivation(
  flow: FlowInput,
  nodes: NodeInput[],
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];

  // ---- name ----
  if (!flow.name || !flow.name.trim()) {
    issues.push({
      severity: "error",
      scope: "flow",
      field: "name",
      message: "Flow name is required.",
    });
  }

  // ---- trigger ----
  issues.push(...validateTrigger(flow.trigger_type, flow.trigger_config));
  issues.push(...validateExitConfig(parseExitConfig(flow.exit_config)));

  // ---- graph integrity ----
  const startKeys = collectFlowStartNodeKeys({
    entry_node_id: flow.entry_node_id,
    trigger_config: flow.trigger_config,
  }).filter((key) => nodes.some((n) => n.node_key === key));

  if (nodes.length > 0 && startKeys.length === 0) {
    issues.push({
      severity: "error",
      scope: "flow",
      field: "entry_node_id",
      message: "Connect a node after the trigger before activating.",
    });
  }

  const keys = new Set(nodes.map((n) => n.node_key));
  if (nodes.length === 0) {
    issues.push({
      severity: "error",
      scope: "flow",
      message: "A flow needs at least one node before activating.",
    });
  }

  if (
    flow.entry_node_id &&
    !keys.has(flow.entry_node_id) &&
    startKeys.length === 0
  ) {
    issues.push({
      severity: "error",
      scope: "flow",
      field: "entry_node_id",
      message: `The node connected to the trigger ("${flow.entry_node_id}") doesn't exist.`,
    });
  }

  // Duplicate node_key (the DB UNIQUE constraint catches this on save
  // too, but surfacing it client-side gives a friendlier error path).
  const seen = new Set<string>();
  for (const n of nodes) {
    if (seen.has(n.node_key)) {
      issues.push({
        severity: "error",
        scope: "node",
        node_key: n.node_key,
        message: `Duplicate node_key "${n.node_key}".`,
      });
    }
    seen.add(n.node_key);
  }

  const selectedShipments = selectedShipmentStatuses(flow.trigger_config);
  if (selectedShipments.length > 0) {
    const routes = shipmentRoutesFromConfig(flow.trigger_config);
    for (const status of selectedShipments) {
      const next = routes[status];
      const label =
        status in SHOPIFY_SHIPMENT_STATUS_LABELS
          ? SHOPIFY_SHIPMENT_STATUS_LABELS[
              status as keyof typeof SHOPIFY_SHIPMENT_STATUS_LABELS
            ]
          : status;
      if (!next) {
        if (
          selectedShipments.length === 1 &&
          flow.entry_node_id &&
          keys.has(flow.entry_node_id)
        ) {
          continue;
        }
        issues.push({
          severity: "error",
          scope: "trigger",
          field: `trigger_config.shipment_routes.${status}`,
          message: `Connect a node for ${label}.`,
        });
      } else if (!keys.has(next)) {
        issues.push({
          severity: "error",
          scope: "trigger",
          field: `trigger_config.shipment_routes.${status}`,
          message: `${label} is connected to a missing node "${next}".`,
        });
      }
    }
  }

  if (flow.trigger_type === "template_response") {
    const buttons = parseTemplateResponseConfig(flow.trigger_config).buttons;
    const routes = buttonRoutesFromConfig(flow.trigger_config);
    for (const label of buttons) {
      const next = routes[label];
      if (!next) {
        if (
          buttons.length === 1 &&
          flow.entry_node_id &&
          keys.has(flow.entry_node_id)
        ) {
          continue;
        }
        issues.push({
          severity: "error",
          scope: "trigger",
          field: `trigger_config.button_routes.${label}`,
          message: `Connect a node for the "${label}" button.`,
        });
      } else if (!keys.has(next)) {
        issues.push({
          severity: "error",
          scope: "trigger",
          field: `trigger_config.button_routes.${label}`,
          message: `The "${label}" button is connected to a missing node "${next}".`,
        });
      }
    }
  }

  // Per-node rules (Meta limits + dead-end + edge resolution).
  for (const n of nodes) {
    issues.push(...validateNode(n, keys));
    if (n.node_type === 'recover_checkout' ||
      (n.node_type === 'collect_payment' &&
        n.config.shopify_checkout_recovery === true)
    ) {
      if (
        ![
          'shopify_checkout_abandoned',
          'shopify_checkout_app_abandoned',
          'shopify_draft_order_abandoned',
        ].includes(flow.trigger_type)
      )
        issues.push({
          severity: 'error',
          scope: 'node',
          node_key: n.node_key,
          message: 'Checkout recovery requires an abandoned checkout trigger.',
        });
    }
    if (n.node_type === 'recover_checkout' && n.config.action === 'place_cod') {
      const parents = nodes.filter((parent) =>
        outgoingReplyEdges(parent).includes(n.node_key)
      );
      if (
        !parents.length ||
        parents.some(
          (parent) =>
            parent.node_type !== 'send_buttons' ||
            !/\{\{\s*vars\.checkout_order_summary\s*\}\}/.test(
              withoutVariableFallbacks(String(parent.config.text ?? ''))
            )
        )
      )
        issues.push({
          severity: 'error',
          scope: 'node',
          node_key: n.node_key,
          message:
            'COD order creation must follow confirmation buttons displaying {{ vars.checkout_order_summary }}.',
        });
    }

    if (n.node_type === "condition" || n.node_type === "switch") {
      const groups = n.node_type === "condition" ? [n.config] : Array.isArray(n.config.branches) ? n.config.branches : [];
      for (const group of groups) {
        if (!group || typeof group !== "object") continue;
        const g = group as Record<string, unknown>;
        for (const predicate of Array.isArray(g.rules) ? g.rules : [g]) {
          if (!predicate || typeof predicate !== "object") continue;
          const subject = (predicate as Record<string, unknown>).subject;
          if (typeof subject !== "string" || !isShopifySubject(subject)) continue;
          const checkout = flow.trigger_type.startsWith("shopify_") && flow.trigger_type.includes("checkout");
          const order = flow.trigger_type.startsWith("shopify_order_");
          if ((subject === "shopify_order" && !order) || (subject === "shopify_checkout" && !checkout)) issues.push({ severity: "error", scope: "node", node_key: n.node_key, field: "subject", message: "Shopify condition resource must match this flow’s trigger." });
        }
      }
    }
  }

  // Reachability — every non-orphan node must be reachable from a
  // trigger start (the connected next step, or a shipment branch).
  if (startKeys.length > 0) {
    const reached = reachableFromStarts(startKeys, nodes);
    for (const n of nodes) {
      if (!reached.has(n.node_key)) {
        issues.push({
          severity: "warning",
          scope: "node",
          node_key: n.node_key,
          message: `Node "${n.node_key}" is unreachable from the trigger.`,
        });
      }
    }
  }

  return issues;
}

// ============================================================
// Trigger
// ============================================================

function validateTrigger(
  trigger_type: FlowInput["trigger_type"],
  trigger_config: Record<string, unknown>,
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];

  if (trigger_type === "keyword") {
    const keywords = Array.isArray(trigger_config.keywords)
      ? (trigger_config.keywords as unknown[])
      : null;
    if (!keywords || keywords.length === 0) {
      issues.push({
        severity: "error",
        scope: "trigger",
        field: "trigger_config.keywords",
        message: "Keyword triggers need at least one keyword.",
      });
    } else {
      // Empty / whitespace-only keywords are silent no-ops at match
      // time — call them out so the user doesn't think they configured
      // a keyword that never fires.
      const blanks = keywords.filter(
        (k) => typeof k !== "string" || !k.trim(),
      ).length;
      if (blanks > 0) {
        issues.push({
          severity: "warning",
          scope: "trigger",
          field: "trigger_config.keywords",
          message: `${blanks} keyword${blanks === 1 ? " is" : "s are"} blank — they won't match anything.`,
        });
      }
    }
  }
  if (trigger_type === "template_response") {
    if (!nonEmpty(trigger_config.template_name)) {
      issues.push({
        severity: "error",
        scope: "trigger",
        field: "trigger_config.template_name",
        message: "Template response triggers need a template.",
      });
    }
  }
  if (trigger_type === "tag_added") {
    if (!nonEmpty(trigger_config.tag_id)) {
      issues.push({
        severity: "error",
        scope: "trigger",
        field: "trigger_config.tag_id",
        message: "Tag triggers need a tag id.",
      });
    }
  }
  if (trigger_type === "webhook_received" || trigger_type === "shopify_checkout_app_abandoned") {
    if (!nonEmpty(trigger_config.webhook_token)) {
      issues.push({
        severity: "error",
        scope: "trigger",
        field: "trigger_config.webhook_token",
        message: "Webhook triggers need a token — save the flow first.",
      });
    }
    if (!nonEmpty(trigger_config.phone_path)) {
      issues.push({
        severity: "error",
        scope: "trigger",
        field: "trigger_config.phone_path",
        message: "Webhook triggers need a phone path.",
      });
    }
  }
  if (trigger_type === "shopify_checkout_abandoned") {
    const delay = trigger_config.delay_minutes;
    if (typeof delay !== "number" || !Number.isFinite(delay)) {
      issues.push({
        severity: "error",
        scope: "trigger",
        field: "trigger_config.delay_minutes",
        message: "Abandoned checkout triggers need a delay in minutes.",
      });
    } else if (delay < 5 || delay > 10080) {
      issues.push({
        severity: "error",
        scope: "trigger",
        field: "trigger_config.delay_minutes",
        message: "Delay must be between 5 and 10080 minutes.",
      });
    }
  }
  if (
    trigger_type === "shopify_checkout_abandoned" ||
    trigger_type === "shopify_checkout_app_abandoned" ||
    trigger_type === "shopify_draft_order_abandoned"
  ) {
    issues.push(...validateAbandonedCheckoutSkipRecentOrder(trigger_config));
  }
  if (trigger_type === "time_based") {
    if (!nonEmpty(trigger_config.schedule)) {
      issues.push({
        severity: "error",
        scope: "trigger",
        field: "trigger_config.schedule",
        message: "Time-based triggers need a schedule.",
      });
    }
    if (!nonEmpty(trigger_config.tag_id)) {
      issues.push({
        severity: "error",
        scope: "trigger",
        field: "trigger_config.tag_id",
        message: "Time-based triggers need a tag id (audience).",
      });
    }
  }
  if (
    trigger_type === "shopify_order_placed" ||
    trigger_type === "shopify_order_updated" ||
    trigger_type === "shopify_order_fulfilled" ||
    trigger_type === "shopify_order_cancelled" ||
    trigger_type === "shopify_order_partially_fulfilled"
  ) {
    const ps = trigger_config.payment_status as string | undefined;
    if (
      ps &&
      ps !== "any" &&
      !["paid", "pending", "partially_paid"].includes(ps)
    ) {
      issues.push({
        severity: "error",
        scope: "trigger",
        field: "trigger_config.payment_status",
        message: "Payment status must be any, paid, pending, or partially paid.",
      });
    }
    if (
      trigger_type === "shopify_order_fulfilled" ||
      trigger_type === "shopify_order_partially_fulfilled"
    ) {
      const selected = selectedShipmentStatuses(trigger_config);
      for (const status of selected) {
        if (
          !(SHOPIFY_SHIPMENT_STATUSES as readonly string[]).includes(status) &&
          status !== SHOPIFY_SHIPMENT_NONE_KEY
        ) {
          issues.push({
            severity: "error",
            scope: "trigger",
            field: "trigger_config.shipment_statuses",
            message: `Unknown shipment status "${status}".`,
          });
        }
      }
    }
  }
  if (
    trigger_type === "woocommerce_order_placed" ||
    trigger_type === "woocommerce_order_updated" ||
    trigger_type === "woocommerce_order_completed" ||
    trigger_type === "woocommerce_order_cancelled"
  ) {
    const ps = trigger_config.payment_status as string | undefined;
    if (
      ps &&
      ps !== "any" &&
      ![
        "pending",
        "processing",
        "on-hold",
        "completed",
        "cancelled",
        "refunded",
        "failed",
      ].includes(ps)
    ) {
      issues.push({
        severity: "error",
        scope: "trigger",
        field: "trigger_config.payment_status",
        message:
          "Order status must be any, pending, processing, on-hold, completed, cancelled, refunded, or failed.",
      });
    }
    const pt = trigger_config.payment_type;
    if (
      pt !== undefined &&
      pt !== null &&
      !(WOOCOMMERCE_PAYMENT_TYPE_FILTERS as readonly unknown[]).includes(pt)
    ) {
      issues.push({
        severity: "error",
        scope: "trigger",
        field: "trigger_config.payment_type",
        message: "Payment method must be any, cod, or prepaid.",
      });
    }
    // Prepaid requires proof of payment, which unpaid statuses never carry.
    if (
      pt === "prepaid" &&
      (ps === "pending" || ps === "failed" || ps === "cancelled")
    ) {
      issues.push({
        severity: "warning",
        scope: "trigger",
        field: "trigger_config.payment_type",
        message:
          "Prepaid only matches orders with a confirmed payment, so it will rarely match this order status.",
      });
    }
  }
  if (trigger_type === "google_sheet_row") {
    const sources = Array.isArray(trigger_config.sources)
      ? (trigger_config.sources as unknown[])
      : null;
    // Legacy flat config still validates as one source
    if (!sources) {
      if (!nonEmpty(trigger_config.spreadsheet_id)) {
        issues.push({
          severity: "error",
          scope: "trigger",
          field: "trigger_config.spreadsheet_id",
          message: "Paste a Google Sheet URL and load it.",
        });
      }
      if (!nonEmpty(trigger_config.sheet_name)) {
        issues.push({
          severity: "error",
          scope: "trigger",
          field: "trigger_config.sheet_name",
          message: "Pick a sheet tab.",
        });
      }
      if (!nonEmpty(trigger_config.phone_column)) {
        issues.push({
          severity: "error",
          scope: "trigger",
          field: "trigger_config.phone_column",
          message: "Map a phone column (required).",
        });
      }
    } else if (sources.length === 0) {
      issues.push({
        severity: "error",
        scope: "trigger",
        field: "trigger_config.sources",
        message: "Add at least one Google Sheet source.",
      });
    } else {
      sources.forEach((raw, i) => {
        const s =
          raw && typeof raw === "object"
            ? (raw as Record<string, unknown>)
            : {};
        const prefix = `trigger_config.sources[${i}]`;
        if (!nonEmpty(s.spreadsheet_id)) {
          issues.push({
            severity: "error",
            scope: "trigger",
            field: `${prefix}.spreadsheet_id`,
            message: `Source ${i + 1}: paste a Google Sheet URL and load it.`,
          });
        }
        if (!nonEmpty(s.sheet_name)) {
          issues.push({
            severity: "error",
            scope: "trigger",
            field: `${prefix}.sheet_name`,
            message: `Source ${i + 1}: pick a sheet tab.`,
          });
        }
        if (!nonEmpty(s.phone_column)) {
          issues.push({
            severity: "error",
            scope: "trigger",
            field: `${prefix}.phone_column`,
            message: `Source ${i + 1}: map a phone column (required).`,
          });
        }
      });
    }
  }
  // first_inbound_message / manual / message triggers — no extra config.

  return issues;
}

function validateAbandonedCheckoutSkipRecentOrder(
  trigger_config: Record<string, unknown>,
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  if (!trigger_config.skip_recent_order_enabled) return issues;

  const days = trigger_config.skip_recent_order_days;
  if (days === undefined || days === null) return issues;

  if (typeof days !== "number" || !Number.isFinite(days)) {
    issues.push({
      severity: "error",
      scope: "trigger",
      field: "trigger_config.skip_recent_order_days",
      message: "Recent-order skip needs a number of days.",
    });
    return issues;
  }

  if (
    days < ABANDONED_CHECKOUT_SKIP_RECENT_ORDER_DAYS_MIN ||
    days > ABANDONED_CHECKOUT_SKIP_RECENT_ORDER_DAYS_MAX
  ) {
    issues.push({
      severity: "error",
      scope: "trigger",
      field: "trigger_config.skip_recent_order_days",
      message: `Days must be between ${ABANDONED_CHECKOUT_SKIP_RECENT_ORDER_DAYS_MIN} and ${ABANDONED_CHECKOUT_SKIP_RECENT_ORDER_DAYS_MAX}.`,
    });
  }

  return issues;
}

// ============================================================
// Exit conditions
// ============================================================

function validateExitConfig(config: FlowExitConfig): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  config.conditions.forEach((c, i) => {
    const prefix = `exit_config.conditions.${i}`;
    if (c.type === "tag_added" || c.type === "tag_removed") {
      if (!nonEmpty(c.tag_id)) {
        issues.push({
          severity: "error",
          scope: "trigger",
          field: `${prefix}.tag_id`,
          message: `End condition ${i + 1}: pick a tag.`,
        });
      }
    }
    if (c.type === "deal_stage") {
      if (!nonEmpty(c.stage_id)) {
        issues.push({
          severity: "error",
          scope: "trigger",
          field: `${prefix}.stage_id`,
          message: `End condition ${i + 1}: pick a lead stage.`,
        });
      }
    }
    if (c.type === "keyword") {
      const keywords = (c.keywords ?? []).map((k) => k.trim()).filter(Boolean);
      if (keywords.length === 0) {
        issues.push({
          severity: "error",
          scope: "trigger",
          field: `${prefix}.keywords`,
          message: `End condition ${i + 1}: add at least one keyword.`,
        });
      }
    }
  });
  return issues;
}

// ============================================================
// Per-node
// ============================================================

function validateConditionGroup(
  node: NodeInput,
  cfg: Partial<ConditionNodeConfig>,
  prefix = 'condition'
): ValidationIssue[] {
  const messages: { field: string; message: string }[] = [];
  if (
    cfg.rules !== undefined &&
    (!Array.isArray(cfg.rules) || cfg.rules.length < 1 || cfg.rules.length > 20)
  )
    messages.push({
      field: prefix + '.rules',
      message: 'A condition group needs 1–20 rules.',
    });
  if (cfg.match !== undefined && !['all', 'any'].includes(cfg.match))
    messages.push({
      field: prefix + '.match',
      message: 'Choose ALL or ANY rules.',
    });
  const predicates = Array.isArray(cfg.rules) ? cfg.rules : [cfg];
  predicates.forEach((rule, index) => {
    const field = cfg.rules ? prefix + '.rules.' + index : prefix;
    if (!rule || typeof rule !== 'object') {
      messages.push({ field, message: 'Invalid condition rule.' });
      return;
    }
    // JSON input is untrusted; reject malformed scalar values before validation.
    if (
      [
        'subject',
        'subject_key',
        'operator',
        'value',
        'value_to',
        'data_source',
        'cod_gateways',
        'item_key',
        'item_value',
      ].some(
        (key) =>
          (rule as Record<string, unknown>)[key] !== undefined &&
          typeof (rule as Record<string, unknown>)[key] !== 'string'
      )
    ) {
      messages.push({
        field,
        message: 'Condition fields must be text values.',
      });
      return;
    }
    for (const message of validateConditionPredicate(
      rule as Partial<ConditionPredicate>
    ))
      messages.push({ field, message });
  });
  return messages.map((m) => ({
    ...m,
    scope: 'node',
    node_key: node.node_key,
    severity: 'error',
  }));
}

function validateNode(
  node: NodeInput,
  knownKeys: Set<string>,
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const fallbackOptional = failsOnMissingVariables(node.config);
  for (const issue of requiredFallbackIssues(node.config)) {
    if (issue.path === 'variables.header_media') continue;
    issues.push({ severity: "error", scope: "node", node_key: node.node_key,
      field: issue.path, message: fallbackOptional
        ? `The fallback for ${issue.key} must be plain text.`
        : `Enter a required fallback for ${issue.key}.` });
  }
  const headerMedia = (node.config as { variables?: { header_media?: unknown } } | null)
    ?.variables?.header_media;
  // Header media fallbacks are uploaded images; Meta rejects plain-text links.
  if (
    typeof headerMedia === 'string' &&
    variableFallbacks(headerMedia).some(
      ({ fallback }) =>
        !(fallbackOptional && !fallback.trim()) && !isMediaFallbackUrl(fallback)
    )
  )
    issues.push({ severity: "error", scope: "node", node_key: node.node_key,
      field: 'variables.header_media', message: MEDIA_FALLBACK_MESSAGE });


  // Meta rejects interactive messages whose footer is over the limit, which
  // fails the run mid-flow — catch it at save time for every node with one.
  const footer = (node.config as { footer_text?: unknown } | null)?.footer_text;
  if (
    typeof footer === "string" &&
    footer.length > INTERACTIVE_LIMITS.footerMaxLength
  ) {
    issues.push({
      severity: "error",
      scope: "node",
      node_key: node.node_key,
      field: "footer_text",
      message: `Footer is ${footer.length} chars; WhatsApp allows at most ${INTERACTIVE_LIMITS.footerMaxLength}.`,
    });
  }

  switch (node.node_type) {
    case 'recover_checkout': {
      for (const issue of checkoutRecoveryConfigErrors(node.config))
        issues.push({
          ...issue,
          severity: 'error',
          scope: 'node',
          node_key: node.node_key,
        });
      for (const b of CHECKOUT_RECOVERY_BRANCHES) {
        if (b.id === 'address' && !node.config[b.field]) continue;
        if (
          typeof node.config[b.field] !== 'string' ||
          !knownKeys.has(node.config[b.field] as string)
        )
          issues.push({
            severity: 'error',
            scope: 'node',
            node_key: node.node_key,
            field: b.field,
            message: `Connect the ${b.label} branch.`,
          });
      }
      break;
    }
    case "collect_payment": {
      for (const issue of paymentConfigErrors(node.config)) issues.push({ ...issue, severity: "error", scope: "node", node_key: node.node_key });
      for (const b of PAYMENT_BRANCHES) {
        if (typeof node.config[b.field] !== "string" || !knownKeys.has(node.config[b.field] as string)) issues.push({ severity: "error", scope: "node", node_key: node.node_key, field: b.field, message: `Connect the ${b.label} branch.` });
      }
      break;
    }
    case "start": {
      const cfg = node.config as { next_node_key?: string };
      if (!cfg.next_node_key) {
        issues.push({
          severity: "error",
          scope: "node",
          node_key: node.node_key,
          field: "next_node_key",
          message: "Start node must point to a next node.",
        });
      } else if (!knownKeys.has(cfg.next_node_key)) {
        issues.push({
          severity: "error",
          scope: "node",
          node_key: node.node_key,
          field: "next_node_key",
          message: `Start points to non-existent node "${cfg.next_node_key}".`,
        });
      }
      break;
    }

    case "send_message": {
      const cfg = node.config as { text?: string; cta_label?: string; cta_url?: string; next_node_key?: string };
      if (!cfg.text?.trim()) {
        issues.push({
          severity: "error",
          scope: "node",
          node_key: node.node_key,
          field: "text",
          message: "Send-message node needs a text body.",
        });
      }
      if (cfg.cta_label?.trim() || cfg.cta_url?.trim()) {
        if (!cfg.cta_label?.trim() || cfg.cta_label.length > 20) {
          issues.push({ severity: "error", scope: "node", node_key: node.node_key, field: "cta_label", message: "URL button needs a label of up to 20 characters." });
        }
        if (!cfg.cta_url?.trim() || (!cfg.cta_url.trim().startsWith("https://") && !cfg.cta_url.includes("{{"))) {
          issues.push({ severity: "error", scope: "node", node_key: node.node_key, field: "cta_url", message: "URL button needs an https:// URL or a URL variable." });
        }
        if (cfg.text && cfg.text.length > INTERACTIVE_LIMITS.bodyMaxLength) {
          issues.push({ severity: "error", scope: "node", node_key: node.node_key, field: "text", message: `URL button message body must be at most ${INTERACTIVE_LIMITS.bodyMaxLength} characters.` });
        }
      }
      if (!cfg.next_node_key) {
        issues.push({
          severity: "error",
          scope: "node",
          node_key: node.node_key,
          field: "next_node_key",
          message: "Send-message node must point to a next node.",
        });
      } else if (!knownKeys.has(cfg.next_node_key)) {
        issues.push({
          severity: "error",
          scope: "node",
          node_key: node.node_key,
          field: "next_node_key",
          message: `Send-message points to non-existent node "${cfg.next_node_key}".`,
        });
      }
      break;
    }

    case "send_media": {
      const cfg = node.config as {
        media_type?: "image" | "video" | "document";
        media_url?: string;
        caption?: string;
        next_node_key?: string;
      };
      if (
        !cfg.media_type ||
        !["image", "video", "document"].includes(cfg.media_type)
      ) {
        issues.push({
          severity: "error",
          scope: "node",
          node_key: node.node_key,
          field: "media_type",
          message: "Send-media node needs a media type (image, video, or document).",
        });
      }
      if (!cfg.media_url?.trim()) {
        issues.push({
          severity: "error",
          scope: "node",
          node_key: node.node_key,
          field: "media_url",
          message: "Send-media node needs a file (upload one before activating).",
        });
      }
      // Caption cap mirrors Meta's interactive body cap; documented as a
      // hard limit in the WhatsApp Cloud API media-message reference.
      if (cfg.caption && cfg.caption.length > INTERACTIVE_LIMITS.bodyMaxLength) {
        issues.push({
          severity: "error",
          scope: "node",
          node_key: node.node_key,
          field: "caption",
          message: `Caption exceeds ${INTERACTIVE_LIMITS.bodyMaxLength} chars (WhatsApp limit).`,
        });
      }
      if (!cfg.next_node_key) {
        issues.push({
          severity: "error",
          scope: "node",
          node_key: node.node_key,
          field: "next_node_key",
          message: "Send-media node must point to a next node.",
        });
      } else if (!knownKeys.has(cfg.next_node_key)) {
        issues.push({
          severity: "error",
          scope: "node",
          node_key: node.node_key,
          field: "next_node_key",
          message: `Send-media points to non-existent node "${cfg.next_node_key}".`,
        });
      }
      break;
    }

    case "send_product": {
      const cfg = node.config as {
        product_source?: "fixed" | "collection" | "variable";
        shopify_variant_id?: string | number;
        products?: Array<{ shopify_variant_id?: string | number }>;
        collection_id?: string;
        max_products?: number;
        variant_id_var?: string;
        quantity?: number;
        next_node_key?: string;
      };
      if (
        cfg.product_source !== "fixed" &&
        cfg.product_source !== "collection" &&
        cfg.product_source !== "variable"
      ) {
        issues.push({
          severity: "error",
          scope: "node",
          node_key: node.node_key,
          field: "product_source",
          message: "Send-product node needs a product source (products, collection or variable).",
        });
      } else if (cfg.product_source === "collection") {
        if (!cfg.collection_id?.trim()) {
          issues.push({
            severity: "error",
            scope: "node",
            node_key: node.node_key,
            field: "collection_id",
            message: "Pick a Shopify collection for this send-product node.",
          });
        }
        if (
          cfg.max_products != null &&
          (!Number.isInteger(cfg.max_products) || cfg.max_products < 1 || cfg.max_products > 10)
        ) {
          issues.push({
            severity: "error",
            scope: "node",
            node_key: node.node_key,
            field: "max_products",
            message: "Products to show must be between 1 and 10.",
          });
        }
      } else if (cfg.product_source === "fixed") {
        if ((cfg.products?.length ?? 0) > 10) {
          issues.push({
            severity: "error",
            scope: "node",
            node_key: node.node_key,
            field: "products",
            message: "A product carousel can show at most 10 products.",
          });
        }
        if (
          !cfg.products?.some((p) => String(p.shopify_variant_id ?? "").trim() !== "") &&
          (cfg.shopify_variant_id == null || String(cfg.shopify_variant_id).trim() === "")
        ) {
          issues.push({
            severity: "error",
            scope: "node",
            node_key: node.node_key,
            field: "shopify_variant_id",
            message: "Pick a Shopify product for this send-product node.",
          });
        }
      } else if (!cfg.variant_id_var?.trim()) {
        issues.push({
          severity: "warning",
          scope: "node",
          node_key: node.node_key,
          field: "variant_id_var",
          message:
            'Variable source uses vars.shopify_variant_id by default — set variant_id_var if your flow uses a different key.',
        });
      }
      if (
        cfg.quantity != null &&
        (!Number.isFinite(cfg.quantity) || cfg.quantity < 1)
      ) {
        issues.push({
          severity: "error",
          scope: "node",
          node_key: node.node_key,
          field: "quantity",
          message: "Quantity must be at least 1.",
        });
      }
      const buttonLabel = (node.config as { button_label?: string }).button_label?.trim();
      if (buttonLabel && buttonLabel.length > 20) {
        issues.push({
          severity: "error",
          scope: "node",
          node_key: node.node_key,
          field: "button_label",
          message: "Product button label must be 20 characters or fewer.",
        });
      }
      if (!cfg.next_node_key) {
        issues.push({
          severity: "error",
          scope: "node",
          node_key: node.node_key,
          field: "next_node_key",
          message: "Send-product node must point to a next node.",
        });
      } else if (!knownKeys.has(cfg.next_node_key)) {
        issues.push({
          severity: "error",
          scope: "node",
          node_key: node.node_key,
          field: "next_node_key",
          message: `Send-product points to non-existent node "${cfg.next_node_key}".`,
        });
      }
      break;
    }

    case "send_buttons": {
      const cfg = node.config as {
        text?: string;
        buttons?: Array<{
          reply_id?: string;
          title?: string;
          next_node_key?: string;
        }>;
      };
      if (!cfg.text?.trim()) {
        issues.push({
          severity: "error",
          scope: "node",
          node_key: node.node_key,
          field: "text",
          message: "Send-buttons node needs a text body.",
        });
      }
      const btns = cfg.buttons ?? [];
      if (btns.length < 1) {
        issues.push({
          severity: "error",
          scope: "node",
          node_key: node.node_key,
          field: "buttons",
          message: "Send-buttons needs at least one button.",
        });
      }
      if (btns.length > INTERACTIVE_LIMITS.maxButtons) {
        issues.push({
          severity: "error",
          scope: "node",
          node_key: node.node_key,
          field: "buttons",
          message: `WhatsApp allows at most ${INTERACTIVE_LIMITS.maxButtons} buttons per message.`,
        });
      }
      const seenIds = new Set<string>();
      btns.forEach((b, i) => {
        const field = `buttons.${i}`;
        if (!b.reply_id?.trim()) {
          issues.push({
            severity: "error",
            scope: "node",
            node_key: node.node_key,
            field: `${field}.reply_id`,
            message: `Button ${i + 1} needs a reply id.`,
          });
        } else if (seenIds.has(b.reply_id)) {
          issues.push({
            severity: "error",
            scope: "node",
            node_key: node.node_key,
            field: `${field}.reply_id`,
            message: `Duplicate button reply id "${b.reply_id}".`,
          });
        }
        if (b.reply_id) seenIds.add(b.reply_id);

        if (!b.title?.trim()) {
          issues.push({
            severity: "error",
            scope: "node",
            node_key: node.node_key,
            field: `${field}.title`,
            message: `Button ${i + 1} needs a title.`,
          });
        } else if (b.title.length > INTERACTIVE_LIMITS.buttonTitleMaxLength) {
          issues.push({
            severity: "error",
            scope: "node",
            node_key: node.node_key,
            field: `${field}.title`,
            message: `Button ${i + 1} title is over ${INTERACTIVE_LIMITS.buttonTitleMaxLength} chars (WhatsApp limit).`,
          });
        }

        if (!b.next_node_key) {
          issues.push({
            severity: "error",
            scope: "node",
            node_key: node.node_key,
            field: `${field}.next_node_key`,
            message: `Button ${i + 1} needs a next node.`,
          });
        } else if (!knownKeys.has(b.next_node_key)) {
          issues.push({
            severity: "error",
            scope: "node",
            node_key: node.node_key,
            field: `${field}.next_node_key`,
            message: `Button ${i + 1} points to non-existent node "${b.next_node_key}".`,
          });
        }
      });
      break;
    }

    case "send_list": {
      const cfg = node.config as {
        text?: string;
        button_label?: string;
        sections?: Array<{
          title?: string;
          rows?: Array<{
            reply_id?: string;
            title?: string;
            description?: string;
            next_node_key?: string;
          }>;
        }>;
      };
      if (!cfg.text?.trim()) {
        issues.push({
          severity: "error",
          scope: "node",
          node_key: node.node_key,
          field: "text",
          message: "Send-list node needs a text body.",
        });
      }
      if (!cfg.button_label?.trim()) {
        issues.push({
          severity: "error",
          scope: "node",
          node_key: node.node_key,
          field: "button_label",
          message: "Send-list needs a button label (the tap-to-expand text).",
        });
      }
      const sections = cfg.sections ?? [];
      const totalRows = sections.reduce(
        (sum, s) => sum + (s.rows?.length ?? 0),
        0,
      );
      if (totalRows < 1) {
        issues.push({
          severity: "error",
          scope: "node",
          node_key: node.node_key,
          field: "sections",
          message: "Send-list needs at least one row.",
        });
      }
      if (totalRows > INTERACTIVE_LIMITS.maxListRowsTotal) {
        issues.push({
          severity: "error",
          scope: "node",
          node_key: node.node_key,
          field: "sections",
          message: `Send-list allows at most ${INTERACTIVE_LIMITS.maxListRowsTotal} rows total across sections.`,
        });
      }
      const seenIds = new Set<string>();
      sections.forEach((section, si) => {
        const rows = section.rows ?? [];
        rows.forEach((row, ri) => {
          const field = `sections.${si}.rows.${ri}`;
          if (!row.reply_id?.trim()) {
            issues.push({
              severity: "error",
              scope: "node",
              node_key: node.node_key,
              field: `${field}.reply_id`,
              message: `Row ${ri + 1} in section ${si + 1} needs a reply id.`,
            });
          } else if (seenIds.has(row.reply_id)) {
            issues.push({
              severity: "error",
              scope: "node",
              node_key: node.node_key,
              field: `${field}.reply_id`,
              message: `Duplicate list row id "${row.reply_id}".`,
            });
          }
          if (row.reply_id) seenIds.add(row.reply_id);

          if (!row.title?.trim()) {
            issues.push({
              severity: "error",
              scope: "node",
              node_key: node.node_key,
              field: `${field}.title`,
              message: `Row ${ri + 1} needs a title.`,
            });
          } else if (
            row.title.length > INTERACTIVE_LIMITS.listRowTitleMaxLength
          ) {
            issues.push({
              severity: "error",
              scope: "node",
              node_key: node.node_key,
              field: `${field}.title`,
              message: `Row ${ri + 1} title exceeds ${INTERACTIVE_LIMITS.listRowTitleMaxLength} chars.`,
            });
          }
          if (
            row.description &&
            row.description.length >
              INTERACTIVE_LIMITS.listRowDescriptionMaxLength
          ) {
            issues.push({
              severity: "error",
              scope: "node",
              node_key: node.node_key,
              field: `${field}.description`,
              message: `Row ${ri + 1} description exceeds ${INTERACTIVE_LIMITS.listRowDescriptionMaxLength} chars.`,
            });
          }
          if (!row.next_node_key) {
            issues.push({
              severity: "error",
              scope: "node",
              node_key: node.node_key,
              field: `${field}.next_node_key`,
              message: `Row ${ri + 1} needs a next node.`,
            });
          } else if (!knownKeys.has(row.next_node_key)) {
            issues.push({
              severity: "error",
              scope: "node",
              node_key: node.node_key,
              field: `${field}.next_node_key`,
              message: `Row ${ri + 1} points to non-existent node "${row.next_node_key}".`,
            });
          }
        });
      });
      break;
    }

    case "collect_input": {
      const cfg = node.config as {
        prompt_text?: string;
        var_key?: string;
        next_node_key?: string;
      };
      if (!cfg.prompt_text?.trim()) {
        issues.push({
          severity: "error",
          scope: "node",
          node_key: node.node_key,
          field: "prompt_text",
          message: "Collect-input needs a prompt to send the customer.",
        });
      }
      if (!cfg.var_key?.trim()) {
        issues.push({
          severity: "error",
          scope: "node",
          node_key: node.node_key,
          field: "var_key",
          message: "Collect-input needs a var_key to store the answer under.",
        });
      } else if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(cfg.var_key)) {
        issues.push({
          severity: "error",
          scope: "node",
          node_key: node.node_key,
          field: "var_key",
          message: `var_key "${cfg.var_key}" must be alphanumeric+underscore and start with a letter or underscore.`,
        });
      }
      if (!cfg.next_node_key) {
        issues.push({
          severity: "error",
          scope: "node",
          node_key: node.node_key,
          field: "next_node_key",
          message: "Collect-input must point to a next node.",
        });
      } else if (!knownKeys.has(cfg.next_node_key)) {
        issues.push({
          severity: "error",
          scope: "node",
          node_key: node.node_key,
          field: "next_node_key",
          message: `Collect-input points to non-existent node "${cfg.next_node_key}".`,
        });
      }
      break;
    }

    case "send_catalog": {
      const cfg = node.config as {
        mode?: string;
        body_text?: string;
        header_text?: string;
        footer_text?: string;
        products?: unknown[];
        next_node_key?: string;
      };
      const error = (field: string, message: string) =>
        issues.push({
          severity: "error",
          scope: "node",
          node_key: node.node_key,
          field,
          message,
        });
      if (!cfg.body_text?.trim()) {
        error("body_text", "Catalog messages need message text.");
      } else if (cfg.body_text.length > CATALOG_LIMITS.body) {
        error("body_text", `Message text is over ${CATALOG_LIMITS.body} characters.`);
      }
      if ((cfg.footer_text?.length ?? 0) > CATALOG_LIMITS.footer) {
        error("footer_text", `Footer is over ${CATALOG_LIMITS.footer} characters.`);
      }
      if ((cfg.header_text?.length ?? 0) > CATALOG_LIMITS.header) {
        error("header_text", `Header is over ${CATALOG_LIMITS.header} characters.`);
      }
      if (cfg.mode === "products") {
        const count = cfg.products?.length ?? 0;
        if (count === 0) error("products", "Choose at least one product.");
        if (count > CATALOG_LIMITS.products) {
          error("products", `Choose at most ${CATALOG_LIMITS.products} products.`);
        }
      }
      if (!cfg.next_node_key) {
        error("next_node_key", "Choose the step that follows.");
      }
      break;
    }

    case "send_address": {
      const cfg = node.config as {
        body_text?: string;
        country?: string;
        var_key?: string;
        next_node_key?: string;
        header_text?: string;
        footer_text?: string;
      };
      if (!cfg.body_text?.trim()) {
        issues.push({
          severity: "error",
          scope: "node",
          node_key: node.node_key,
          field: "body_text",
          message: "Address message needs body text for the customer.",
        });
      }
      if (cfg.country !== "IN" && cfg.country !== "SG") {
        issues.push({
          severity: "error",
          scope: "node",
          node_key: node.node_key,
          field: "country",
          message: 'Address message country must be "IN" or "SG".',
        });
      }
      if (!cfg.var_key?.trim()) {
        issues.push({
          severity: "error",
          scope: "node",
          node_key: node.node_key,
          field: "var_key",
          message: "Address message needs a var_key to store the address under.",
        });
      } else if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(cfg.var_key)) {
        issues.push({
          severity: "error",
          scope: "node",
          node_key: node.node_key,
          field: "var_key",
          message: `var_key "${cfg.var_key}" must be alphanumeric+underscore and start with a letter or underscore.`,
        });
      }
      if (!cfg.next_node_key) {
        issues.push({
          severity: "error",
          scope: "node",
          node_key: node.node_key,
          field: "next_node_key",
          message: "Address message must point to a next node.",
        });
      } else if (!knownKeys.has(cfg.next_node_key)) {
        issues.push({
          severity: "error",
          scope: "node",
          node_key: node.node_key,
          field: "next_node_key",
          message: `Address message points to non-existent node "${cfg.next_node_key}".`,
        });
      }
      break;
    }

    case "send_flow": {
      const cfg = node.config as {
        body_text?: string;
        flow_id?: string;
        flow_cta?: string;
        var_key?: string;
        next_node_key?: string;
        header_text?: string;
        footer_text?: string;
        flow_screen?: string;
        flow_mode?: string;
      };
      if (!cfg.body_text?.trim()) {
        issues.push({
          severity: "error",
          scope: "node",
          node_key: node.node_key,
          field: "body_text",
          message: "WhatsApp Flow message needs body text for the customer.",
        });
      }
      if (!cfg.flow_id?.trim()) {
        issues.push({
          severity: "error",
          scope: "node",
          node_key: node.node_key,
          field: "flow_id",
          message: "WhatsApp Flow message needs a Flow ID from Meta.",
        });
      }
      if (!cfg.flow_cta?.trim()) {
        issues.push({
          severity: "error",
          scope: "node",
          node_key: node.node_key,
          field: "flow_cta",
          message: "WhatsApp Flow message needs a CTA button label.",
        });
      }
      if (!cfg.flow_screen?.trim()) {
        issues.push({
          severity: "error",
          scope: "node",
          node_key: node.node_key,
          field: "flow_screen",
          message: "WhatsApp Flow message needs the first screen ID — pick the form again to fill it in.",
        });
      }
      if (cfg.flow_mode === "draft") {
        issues.push({
          severity: "warning",
          scope: "node",
          node_key: node.node_key,
          field: "flow_mode",
          message: "WhatsApp Flow is sent in draft mode — publish it in WhatsApp Manager and switch to published before going live.",
        });
      }
      if (!cfg.var_key?.trim()) {
        issues.push({
          severity: "error",
          scope: "node",
          node_key: node.node_key,
          field: "var_key",
          message: "WhatsApp Flow message needs a var_key to store the submission under.",
        });
      } else if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(cfg.var_key)) {
        issues.push({
          severity: "error",
          scope: "node",
          node_key: node.node_key,
          field: "var_key",
          message: `var_key "${cfg.var_key}" must be alphanumeric+underscore and start with a letter or underscore.`,
        });
      }
      if (!cfg.next_node_key) {
        issues.push({
          severity: "error",
          scope: "node",
          node_key: node.node_key,
          field: "next_node_key",
          message: "WhatsApp Flow message must point to a next node.",
        });
      } else if (!knownKeys.has(cfg.next_node_key)) {
        issues.push({
          severity: "error",
          scope: "node",
          node_key: node.node_key,
          field: "next_node_key",
          message: `WhatsApp Flow message points to non-existent node "${cfg.next_node_key}".`,
        });
      }
      break;
    }

    case "condition": {
      const cfg = node.config as unknown as ConditionNodeConfig;
      issues.push(...validateConditionGroup(node, cfg));
      for (const branch of ["true_next", "false_next"] as const) {
        const key = cfg[branch];
        if (!key) {
          issues.push({
            severity: "error",
            scope: "node",
            node_key: node.node_key,
            field: branch,
            message: `Condition needs a node for the "${branch === "true_next" ? "true" : "false"}" branch.`,
          });
        } else if (!knownKeys.has(key)) {
          issues.push({
            severity: "error",
            scope: "node",
            node_key: node.node_key,
            field: branch,
            message: `Condition's "${branch}" points to non-existent node "${key}".`,
          });
        }
      }
      break;
    }

    case "switch": {
      const cfg = node.config as unknown as import("./types").SwitchNodeConfig;
      const branches = cfg.branches ?? [];
      if (branches.length === 0) {
        issues.push({
          severity: "error",
          scope: "node",
          node_key: node.node_key,
          field: "branches",
          message: "Switch needs at least one condition branch.",
        });
      }
      branches.forEach((branch, index) => {
        const prefix = `branches[${index}]`;
        if (!branch.branch_id?.trim()) {
          issues.push({
            severity: "error",
            scope: "node",
            node_key: node.node_key,
            field: `${prefix}.branch_id`,
            message: "Each switch branch needs an internal id.",
          });
        }
        issues.push(...validateConditionGroup(node, branch, prefix));
        if (!branch.next_node_key) {
          issues.push({
            severity: "error",
            scope: "node",
            node_key: node.node_key,
            field: `${prefix}.next_node_key`,
            message: "Each switch branch must point to a next node.",
          });
        } else if (!knownKeys.has(branch.next_node_key)) {
          issues.push({
            severity: "error",
            scope: "node",
            node_key: node.node_key,
            field: `${prefix}.next_node_key`,
            message: `Switch branch points to non-existent node "${branch.next_node_key}".`,
          });
        }
      });
      if (!cfg.default_next) {
        issues.push({
          severity: "error",
          scope: "node",
          node_key: node.node_key,
          field: "default_next",
          message: "Switch needs a default (else) branch.",
        });
      } else if (!knownKeys.has(cfg.default_next)) {
        issues.push({
          severity: "error",
          scope: "node",
          node_key: node.node_key,
          field: "default_next",
          message: `Switch default points to non-existent node "${cfg.default_next}".`,
        });
      }
      break;
    }

    case "set_tag": {
      const cfg = node.config as {
        mode?: "add" | "remove";
        tag_id?: string;
        next_node_key?: string;
      };
      if (!cfg.mode || !["add", "remove"].includes(cfg.mode)) {
        issues.push({
          severity: "error",
          scope: "node",
          node_key: node.node_key,
          field: "mode",
          message: "Set-tag needs a mode (add or remove).",
        });
      }
      if (!cfg.tag_id) {
        issues.push({
          severity: "error",
          scope: "node",
          node_key: node.node_key,
          field: "tag_id",
          message: "Set-tag needs a tag to apply.",
        });
      }
      if (!cfg.next_node_key) {
        issues.push({
          severity: "error",
          scope: "node",
          node_key: node.node_key,
          field: "next_node_key",
          message: "Set-tag must point to a next node.",
        });
      } else if (!knownKeys.has(cfg.next_node_key)) {
        issues.push({
          severity: "error",
          scope: "node",
          node_key: node.node_key,
          field: "next_node_key",
          message: `Set-tag points to non-existent node "${cfg.next_node_key}".`,
        });
      }
      break;
    }

    case "send_template": {
      const cfg = node.config as {
        template_name?: string;
        next_node_key?: string;
        buttons?: Array<{ reply_id?: string; next_node_key?: string }>;
      };
      if (!cfg.template_name?.trim()) {
        issues.push({
          severity: "error",
          scope: "node",
          node_key: node.node_key,
          field: "template_name",
          message: "Send-template node needs a template name.",
        });
      }
      const qrButtons = Array.isArray(cfg.buttons) ? cfg.buttons : [];
      if (qrButtons.length > 0) {
        for (const [i, btn] of qrButtons.entries()) {
          if (!btn.next_node_key) {
            issues.push({
              severity: "error",
              scope: "node",
              node_key: node.node_key,
              field: `buttons.${i}.next_node_key`,
              message: `Quick-reply button "${btn.reply_id ?? i + 1}" needs a next node.`,
            });
          } else if (!knownKeys.has(btn.next_node_key)) {
            issues.push({
              severity: "error",
              scope: "node",
              node_key: node.node_key,
              field: `buttons.${i}.next_node_key`,
              message: `Button "${btn.reply_id}" points to non-existent node "${btn.next_node_key}".`,
            });
          }
        }
      }
      if (qrButtons.length === 0) {
        if (!cfg.next_node_key) {
          issues.push({
            severity: "error",
            scope: "node",
            node_key: node.node_key,
            field: "next_node_key",
            message: "Send-template must connect Next step to a target node.",
          });
        } else if (!knownKeys.has(cfg.next_node_key)) {
          issues.push({
            severity: "error",
            scope: "node",
            node_key: node.node_key,
            field: "next_node_key",
            message: `Send-template Next step points to non-existent node "${cfg.next_node_key}".`,
          });
        }
      } else if (
        cfg.next_node_key &&
        !knownKeys.has(cfg.next_node_key)
      ) {
        issues.push({
          severity: "error",
          scope: "node",
          node_key: node.node_key,
          field: "next_node_key",
          message: `Send-template Next step points to non-existent node "${cfg.next_node_key}".`,
        });
      }
      break;
    }

    case "wait":
    case "send_webhook":
    case "http_fetch":
    case "update_contact_field":
    case "assign_conversation":
    case "shopify_order_tag":
    case "create_deal":
    case "close_conversation": {
      const cfg = node.config as { next_node_key?: string; url?: string };
      if (node.node_type === "send_webhook" || node.node_type === "http_fetch") {
        if (!cfg.url?.trim()) {
          issues.push({
            severity: "error",
            scope: "node",
            node_key: node.node_key,
            field: "url",
            message: "Outbound webhook node needs a URL.",
          });
        }
      }
      if (node.node_type === "shopify_order_tag") {
        const issue = shopifyOrderTagConfigError(node.config);
        if (issue) {
          issues.push({ severity: "error", scope: "node", node_key: node.node_key, ...issue });
        }
      }
      if (node.node_type === "create_deal") {
        const deal = node.config as {
          pipeline_id?: string;
          stage_id?: string;
          title?: string;
        };
        if (!nonEmpty(deal.pipeline_id)) {
          issues.push({
            severity: "error",
            scope: "node",
            node_key: node.node_key,
            field: "pipeline_id",
            message: "Create-deal node needs a sales pipeline.",
          });
        }
        if (!nonEmpty(deal.stage_id)) {
          issues.push({
            severity: "error",
            scope: "node",
            node_key: node.node_key,
            field: "stage_id",
            message: "Create-deal node needs a lead stage.",
          });
        }
        if (!nonEmpty(deal.title)) {
          issues.push({
            severity: "error",
            scope: "node",
            node_key: node.node_key,
            field: "title",
            message: "Create-deal node needs a title.",
          });
        }
      }
      if (node.node_type === "update_contact_field") {
        const updateCfg = node.config as unknown as UpdateContactFieldNodeConfig;
        const entries = resolveUpdateContactFieldEntries(updateCfg);
        if (entries.length === 0) {
          issues.push({
            severity: "error",
            scope: "node",
            node_key: node.node_key,
            field: "fields",
            message: "Update-contact-field node needs at least one field.",
          });
        }
        entries.forEach((entry, index) => {
          if (!nonEmpty(entry.field)) {
            issues.push({
              severity: "error",
              scope: "node",
              node_key: node.node_key,
              field: `fields.${index}.field`,
              message: "Each field mapping needs a contact field selected.",
            });
          }
          if (entry.value === undefined || entry.value === null || entry.value === "") {
            issues.push({
              severity: "error",
              scope: "node",
              node_key: node.node_key,
              field: `fields.${index}.value`,
              message: "Each field mapping needs a value.",
            });
          }
        });
      }
      if (!cfg.next_node_key) {
        issues.push({
          severity: "error",
          scope: "node",
          node_key: node.node_key,
          field: "next_node_key",
          message: "Node must point to a next node.",
        });
      } else if (!knownKeys.has(cfg.next_node_key)) {
        issues.push({
          severity: "error",
          scope: "node",
          node_key: node.node_key,
          field: "next_node_key",
          message: `Node points to non-existent node "${cfg.next_node_key}".`,
        });
      }
      break;
    }

    case "ai_agent": {
      const goal = (node.config as { goal?: string }).goal ?? "";
      if (goal.length > 2000) {
        issues.push({
          severity: "error",
          scope: "node",
          node_key: node.node_key,
          field: "goal",
          message: "AI agent goal must be 2,000 characters or fewer.",
        });
      }
      break;
    }

    case "handoff":
    case "end":
      // Terminal nodes have no outgoing edges; nothing to validate
      // beyond their existence.
      break;

    default:
      issues.push({
        severity: "error",
        scope: "node",
        node_key: node.node_key,
        message: `Unknown node type "${node.node_type}".`,
      });
  }

  if (nodeTypeHasReplyTimeoutSlot(node.node_type)) {
    collectReplyTimeoutIssues(node, knownKeys, issues);
  }

  return issues;
}

// ============================================================
// Reachability — BFS from the entry, follow outgoing edges per node
// ============================================================

export function reachableFromEntry(
  entryKey: string,
  nodes: NodeInput[],
): Set<string> {
  return reachableFromStarts([entryKey], nodes);
}

export function reachableFromStarts(
  startKeys: string[],
  nodes: NodeInput[],
): Set<string> {
  const byKey = new Map<string, NodeInput>();
  for (const n of nodes) byKey.set(n.node_key, n);

  const visited = new Set<string>();
  const queue: string[] = [...startKeys];
  while (queue.length > 0) {
    const key = queue.shift() as string;
    if (visited.has(key)) continue;
    visited.add(key);
    const node = byKey.get(key);
    if (!node) continue;
    for (const next of outgoingEdges(node)) {
      if (!visited.has(next)) queue.push(next);
    }
  }
  return visited;
}

function nonEmpty(v: unknown): boolean {
  return typeof v === "string" && v.trim().length > 0;
}

function outgoingEdges(node: NodeInput): string[] {
  const out = outgoingReplyEdges(node);
  const timeout = nodeTypeHasReplyTimeoutSlot(node.node_type)
    ? parseReplyTimeout(node.config)
    : null;
  if (timeout) out.push(timeout.next_node_key);
  return out;
}

function outgoingReplyEdges(node: NodeInput): string[] {
  switch (node.node_type) {
    case 'recover_checkout':
      return CHECKOUT_RECOVERY_BRANCHES.map((b) => node.config[b.field]).filter(
        (v): v is string => typeof v === 'string' && !!v
      );
    case "collect_payment":
      return PAYMENT_BRANCHES.map(b => node.config[b.field]).filter((v): v is string => typeof v === "string" && !!v);
    case "start":
    case "send_message":
    case "send_media":
    case "send_product":
    case "send_catalog":
    case "wait":
    case "send_webhook":
    case "http_fetch":
    case "update_contact_field":
    case "assign_conversation":
    case "shopify_order_tag":
    case "create_deal":
    case "close_conversation":
    case "collect_input":
    case "send_address":
    case "send_flow":
    case "set_tag": {
      const cfg = node.config as { next_node_key?: string };
      return cfg.next_node_key ? [cfg.next_node_key] : [];
    }
    case "send_template": {
      const cfg = node.config as {
        next_node_key?: string;
        buttons?: Array<{ next_node_key?: string }>;
      };
      const out: string[] = [];
      if (cfg.next_node_key) out.push(cfg.next_node_key);
      for (const b of cfg.buttons ?? []) {
        if (b.next_node_key) out.push(b.next_node_key);
      }
      return out;
    }
    case "condition": {
      const cfg = node.config as {
        true_next?: string;
        false_next?: string;
      };
      const out: string[] = [];
      if (cfg.true_next) out.push(cfg.true_next);
      if (cfg.false_next) out.push(cfg.false_next);
      return out;
    }
    case "switch": {
      const cfg = node.config as {
        default_next?: string;
        branches?: Array<{ next_node_key?: string }>;
      };
      const out: string[] = [];
      if (cfg.default_next) out.push(cfg.default_next);
      for (const b of cfg.branches ?? []) {
        if (b.next_node_key) out.push(b.next_node_key);
      }
      return out;
    }
    case "send_buttons": {
      const cfg = node.config as {
        buttons?: Array<{ next_node_key?: string }>;
      };
      return (cfg.buttons ?? [])
        .map((b) => b.next_node_key)
        .filter((k): k is string => !!k);
    }
    case "send_list": {
      const cfg = node.config as {
        sections?: Array<{ rows?: Array<{ next_node_key?: string }> }>;
      };
      const out: string[] = [];
      for (const s of cfg.sections ?? []) {
        for (const r of s.rows ?? []) {
          if (r.next_node_key) out.push(r.next_node_key);
        }
      }
      return out;
    }
    case "handoff":
    case "end":
    default:
      return [];
  }
}
