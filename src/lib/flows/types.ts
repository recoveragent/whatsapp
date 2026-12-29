/**
 * Type definitions for the Flows runtime.
 *
 * These mirror the Supabase schema added in migration 010 (`flows`,
 * `flow_nodes`, `flow_runs`, `flow_run_events`) plus the discriminated
 * unions the engine uses to typecheck node configs.
 *
 * Schema invariants enforced here that the DB CHECK constraints don't:
 *   - Each node_type maps to one config shape — adding a new node_type
 *     requires adding the matching config interface AND extending
 *     `FlowNodeConfig` so the engine's exhaustiveness checks light up.
 *   - Edges live INSIDE the config (each button row / list row carries
 *     `next_node_key`). The DB schema doesn't model this — the
 *     validator (PR #3) catches missing or orphan edges at save time.
 *
 * `next_node_key` is the stable string id stored in `flow_nodes.node_key`,
 * not a UUID, so flows can be cloned / templated without rewriting
 * references in JSONB.
 */

import type { FlowTriggerType } from './trigger-types'

// ============================================================
// Node configs (discriminated union by node_type)
// ============================================================

export interface StartNodeConfig {
  /** Stable node_key of the first real node to advance to. */
  next_node_key: string;
}

export interface SendMessageNodeConfig {
  /** Plain text sent to the customer; can interpolate {{vars.X}}. */
  text: string;
  /** Optional URL CTA, sent as an interactive message. */
  cta_label?: string;
  cta_url?: string;
  /** Auto-advance target after the message lands at Meta. */
  next_node_key: string;
}

export interface SendButtonsNodeConfig {
  text: string;
  /** Optional header / footer lines around the buttons. */
  header_text?: string;
  footer_text?: string;
  /** 1-3 buttons; Meta cap enforced in meta-api validation. */
  buttons: Array<{
    /** Stable id sent back by Meta when this button is tapped. */
    reply_id: string;
    /** Visible label (≤ 20 chars per Meta). */
    title: string;
    /** node_key the runner advances to when this button is tapped. */
    next_node_key: string;
  }>;
}

export interface SendListNodeConfig {
  text: string;
  /** Label of the tap-to-expand button on the message bubble. */
  button_label: string;
  header_text?: string;
  footer_text?: string;
  /** 1-10 rows TOTAL across sections; cap enforced in meta-api. */
  sections: Array<{
    title?: string;
    rows: Array<{
      reply_id: string;
      title: string;
      description?: string;
      next_node_key: string;
    }>;
  }>;
}

/**
 * Sends a single image / video / document via WhatsApp, then
 * auto-advances. The media file is uploaded to the `flow-media`
 * Supabase Storage bucket by the builder; `media_url` is the public
 * URL Meta fetches at send time.
 *
 * Why one node with a `media_type` discriminator (rather than three
 * separate node types): Meta's send-side payload differs only in the
 * top-level key (`image` / `video` / `document`) and the
 * filename-on-document quirk. Modeling three node types would triple
 * the builder forms, engine cases, and add-menu entries for no
 * meaningful behavioural difference.
 */
export interface SendCatalogNodeConfig {
  /** catalog: the whole catalog. products: chosen items (1 card, 2–30 list). */
  mode: "catalog" | "products";
  body_text: string;
  /** Product lists only. */
  header_text?: string;
  footer_text?: string;
  products?: Array<{ shopify_variant_id: string | number; title?: string }>;
  next_node_key: string;
}

export interface SendProductNodeConfig {
  /**
   * fixed: products picked at design time. collection: products pulled from
   * a Shopify collection at send time. variable: variant id(s) from flow vars.
   * One product sends a single card; 2+ send a carousel.
   */
  product_source: "fixed" | "collection" | "variable";
  /** Legacy single pick; mirrors products[0] when product_source is fixed. */
  shopify_variant_id?: string | number;
  /** Picked products (max 10) when product_source is fixed. */
  products?: Array<{ shopify_variant_id: string | number; title?: string }>;
  /** Shopify collection id when product_source is collection. */
  collection_id?: string;
  collection_title?: string;
  /** How many collection products to show (1–10). */
  max_products?: number;
  /** Flow var key when product_source is variable. Defaults to shopify_variant_id. Comma-separated or array values send a carousel. */
  variant_id_var?: string;
  quantity?: number;
  /** Optional text above the product title/price. Supports {{vars}}. */
  message_text?: string;
  /** CTA button label (max 20 chars). Defaults to "Buy now" / "View product". */
  button_label?: string;
  /** checkout (default): cart permalink straight to checkout. product_page: the product's storefront page. */
  link_target?: "checkout" | "product_page";
  next_node_key: string;
}

export interface SendMediaNodeConfig {
  media_type: "image" | "video" | "document";
  /** Public URL Meta will fetch. Uploaded via the builder's file picker. */
  media_url: string;
  /** Optional caption shown under the media (Meta caps at 1024 chars). */
  caption?: string;
  /**
   * Filename shown in the recipient's chat. Documents only — Meta
   * ignores it for image/video. Defaults to the file's original name
   * at upload time; the user can edit it.
   */
  filename?: string;
  /** Auto-advance target after the send lands at Meta. */
  next_node_key: string;
}

export interface HandoffNodeConfig {
  /** Optional internal note written to flow_run_events.payload.note. */
  note?: string;
  /**
   * Optional agent user_id to assign on the conversation when this
   * node fires. Leave unset to flip the status without assignment.
   */
  assign_to?: string;
}

/**
 * Terminal: hands the conversation to the AI agent (see
 * `handOffRunToAiAgent`). The run ends; the agent owns the next replies.
 */
export interface AiAgentNodeConfig {
  /**
   * What the agent should help this customer achieve, e.g. "Help them
   * finish their abandoned checkout". Supports {{vars.X}}. Optional —
   * without it the agent just handles the chat with its usual setup.
   */
  goal?: string;
  /** Answer the customer's latest message right away. Default true. */
  respond_now?: boolean;
}

/**
 * Captures the customer's next free-text reply into
 * `flow_runs.vars[var_key]`, then advances.
 *
 * v1.5 ships without runtime validation (`validation` is accepted on
 * the config for forward compat but ignored by the runner); the
 * builder still surfaces the field so users can author flows that
 * v2 will start enforcing.
 */
export interface CollectInputNodeConfig {
  /** Prompt text sent to the customer before they reply. */
  prompt_text: string;
  /**
   * Key under which to store the captured text in
   * `flow_runs.vars`. Stable identifier — used by downstream
   * `condition` nodes and `handoff` notes via interpolation.
   */
  var_key: string;
  /**
   * Reserved for v2. Accepted on the config but ignored by the v1.5
   * runner — captures any non-empty text.
   */
  validation?: "any" | "email" | "phone" | "regex";
  /** Used only when `validation === 'regex'`. */
  regex?: string;
  /** Node to advance to after capture. */
  next_node_key: string;
}

/**
 * Sends Meta's Address Message form (India / Singapore) and suspends
 * until the customer submits. Captured address is stored under
 * `flow_runs.vars[var_key]` as an object with `formatted` plus the
 * individual field values (city, in_pin_code, etc.).
 */
export interface SendAddressNodeConfig {
  /** Body text above the address CTA. */
  body_text: string;
  header_text?: string;
  footer_text?: string;
  /** Meta country code — drives which form fields appear. */
  country: "IN" | "SG";
  /** Key under which to store the address object in flow_runs.vars. */
  var_key: string;
  /**
   * When true (default), prefill Meta's form from Shopify order vars
   * and/or the customer's Shopify address book when the store is
   * connected.
   */
  prefill_from_shopify?: boolean;
  next_node_key: string;
}

/**
 * Sends a Meta-published WhatsApp Flow form and suspends until the
 * customer submits. Captured answers are stored under
 * `flow_runs.vars[var_key]` as an object with `formatted` plus fields.
 */
export interface SendFlowNodeConfig {
  /** Body text above the form CTA button. */
  body_text: string;
  header_text?: string;
  footer_text?: string;
  /** Meta Flow ID from WhatsApp Manager. */
  flow_id: string;
  /** Label on the CTA button that opens the form. */
  flow_cta: string;
  /** Flow message version — Meta currently expects "3". */
  flow_message_version?: string;
  /** Screen the CTA opens — required by Meta for flow_action navigate. */
  flow_screen?: string;
  /** Optional initial data passed to the first screen. */
  flow_data?: Record<string, string>;
  /** 'draft' sends an unpublished Flow — for testing before publishing. */
  flow_mode?: "published" | "draft";
  /** Display name + submission keys cached from Meta by the builder. */
  flow_name?: string;
  flow_fields?: Array<{ key: string; label?: string }>;
  /** Key under which to store the submission in flow_runs.vars. */
  var_key: string;
  next_node_key: string;
}

export type ConditionOperator =
  | "equals"
  | "not_equals"
  | "contains"
  | "not_contains"
  | "starts_with"
  | "ends_with"
  | "gt"
  | "gte"
  | "lt"
  | "lte"
  | "between"
  | "in"
  | "not_in"
  | "contains_any"
  | "contains_all"
  | "before"
  | "after"
  | "present"
  | "absent";

export type ConditionSubject = | "var" | "tag" | "contact_field" | "shopify_payment" | "shopify_order" | "shopify_checkout";

export interface ConditionPredicate {
  subject: ConditionSubject;
  subject_key: string;
  operator: ConditionOperator;
  value?: string;
  value_to?: string;
  /** Shopify conditions default to the event snapshot. Latest fetches the same resource. */
  data_source?: "snapshot" | "latest";
  /** Comma-separated gateway names, matched exactly, ignoring case. */
  cod_gateways?: string;
  /** Used by line-item quantity conditions to select a product, variant, SKU, product name or collection. */
  item_key?: "product_id" | "variant_id" | "sku" | "title" | "collection_id";
  item_value?: string;
}

/**
 * Routes the run based on a predicate over the contact's tags,
 * profile fields, or stored vars. Always auto-advances — no Meta
 * call, no customer-side input.
 */
export interface ConditionNodeConfig extends ConditionPredicate {
  match?: "all" | "any";
  rules?: ConditionPredicate[];
  subject: ConditionSubject;
  /**
   * For `var`: the key in flow_runs.vars.
   * For `tag`: the tag UUID (matched against contact_tags).
   * For `contact_field`: one of 'name' | 'email' | 'phone' | 'company'.
   * For `shopify_payment`: reads `payment_status` from flow vars (Shopify orders).
   */
  subject_key: string;
  operator: ConditionOperator;
  /** Compared against `subject` for `equals`/`contains`. Ignored for `present`/`absent`. */
  value?: string;
  /** Node to advance to when the predicate evaluates true. */
  true_next: string;
  /** Node to advance to when it evaluates false. */
  false_next: string;
}

/** One branch in a multi-case switch node — first match wins. */
export interface SwitchBranchConfig extends ConditionPredicate {
  match?: "all" | "any";
  rules?: ConditionPredicate[];
  branch_id: string;
  /** Shown on the canvas edge label. */
  label: string;
  subject: ConditionSubject;
  subject_key: string;
  operator: ConditionOperator;
  value?: string;
  next_node_key: string;
}

/**
 * Routes to different nodes based on ordered predicate checks.
 * Evaluates branches top-to-bottom; advances to the first match,
 * otherwise `default_next`.
 */
export interface SwitchNodeConfig {
  branches: SwitchBranchConfig[];
  default_next: string;
}

export interface SetTagNodeConfig {
  mode: "add" | "remove";
  /** Tag UUID. The builder picks from the user's existing tags. */
  tag_id: string;
  next_node_key: string;
}

// Terminal nodes carry no config — they just stop the run.
export type EndNodeConfig = Record<string, never>;

export interface SendTemplateNodeConfig {
  template_name: string;
  language?: string;
  variables?: Record<string, string>;
  /** Quick-reply branches — synced from the approved template. */
  buttons?: Array<{
    reply_id: string;
    title: string;
    next_node_key: string;
  }>;
  /** Optional on canvas when quick-reply buttons exist; used at runtime when the template has no quick-reply buttons. */
  next_node_key: string;
  /** Fail the send when a mapped variable is empty and has no fallback (fallbacks then optional). */
  fail_if_missing_variables?: boolean;
}

export interface WaitNodeConfig {
  amount: number;
  unit: "seconds" | "minutes" | "hours" | "days";
  next_node_key: string;
  /** Relative delay from now (default). Absolute: wait until a datetime var. */
  mode?: "delay" | "until";
  /** Var key holding an ISO datetime (e.g. meeting_start). Used when mode=until. */
  datetime_var?: string;
  /**
   * Minutes relative to datetime_var. Negative = before (e.g. -60 = 1h before).
   * Used when mode=until.
   */
  offset_minutes?: number;
}

export interface SendWebhookNodeConfig {
  url: string;
  headers?: Record<string, string>;
  body_template?: string;
  next_node_key: string;
}

export interface ContactFieldMapping {
  field: string;
  value: string;
}

export interface UpdateContactFieldNodeConfig {
  /** @deprecated Prefer `fields` — kept for older saved flows. */
  field?: string;
  /** @deprecated Prefer `fields` — kept for older saved flows. */
  value?: string;
  fields?: ContactFieldMapping[];
  next_node_key: string;
}

export interface AssignConversationNodeConfig {
  mode: "specific" | "round_robin";
  agent_id?: string;
  next_node_key: string;
}

export interface CreateDealNodeConfig {
  /** Sales pipeline the deal is created in. */
  pipeline_id: string;
  /** Lead stage the new deal is placed in (must belong to `pipeline_id`). */
  stage_id: string;
  /** Supports `{{ vars.* }}` interpolation at runtime. */
  title: string;
  value?: number;
  next_node_key: string;
}

export interface ShopifyOrderTagNodeConfig {
  mode: "add" | "remove";
  tags: string;
  next_node_key: string;
}

export interface CloseConversationNodeConfig {
  next_node_key: string;
}

export interface TagAddedTriggerConfig {
  tag_id: string;
}

export interface TimeBasedTriggerConfig {
  schedule: string;
  timezone?: string;
}

// ============================================================
// Triggers (matches `flows.trigger_type` + `trigger_config`)
// ============================================================

/**
 * Total union — every concrete node_type the engine understands.
 */
export type FlowNodeConfig =
  | { node_type: "collect_payment"; config: import("./payment-config").CollectPaymentNodeConfig }
  | {
      node_type: 'recover_checkout';
      config: import('./checkout-recovery-config').CheckoutRecoveryNodeConfig;
    }
  | { node_type: "start"; config: StartNodeConfig }
  | { node_type: "send_message"; config: SendMessageNodeConfig }
  | { node_type: "send_buttons"; config: SendButtonsNodeConfig }
  | { node_type: "send_list"; config: SendListNodeConfig }
  | { node_type: "send_media"; config: SendMediaNodeConfig }
  | { node_type: "send_product"; config: SendProductNodeConfig }
  | { node_type: "send_catalog"; config: SendCatalogNodeConfig }
  | { node_type: "collect_input"; config: CollectInputNodeConfig }
  | { node_type: "send_address"; config: SendAddressNodeConfig }
  | { node_type: "send_flow"; config: SendFlowNodeConfig }
  | { node_type: "condition"; config: ConditionNodeConfig }
  | { node_type: "switch"; config: SwitchNodeConfig }
  | { node_type: "set_tag"; config: SetTagNodeConfig }
  | { node_type: "handoff"; config: HandoffNodeConfig }
  | { node_type: "ai_agent"; config: AiAgentNodeConfig }
  | { node_type: "send_template"; config: SendTemplateNodeConfig }
  | { node_type: "wait"; config: WaitNodeConfig }
  | { node_type: "send_webhook"; config: SendWebhookNodeConfig }
  | { node_type: "http_fetch"; config: SendWebhookNodeConfig }
  | { node_type: "update_contact_field"; config: UpdateContactFieldNodeConfig }
  | { node_type: "assign_conversation"; config: AssignConversationNodeConfig }
  | { node_type: "create_deal"; config: CreateDealNodeConfig }
  | { node_type: "shopify_order_tag"; config: ShopifyOrderTagNodeConfig }
  | { node_type: "close_conversation"; config: CloseConversationNodeConfig }
  | { node_type: "end"; config: EndNodeConfig };

export type FlowNodeType = FlowNodeConfig["node_type"];

export interface KeywordTriggerConfig {
  /** One or more keywords. Match is case-insensitive by default. */
  keywords: string[];
  /** Defaults to exact; contains must be explicitly selected. */
  match_type?: "exact" | "contains";
  case_sensitive?: boolean;
}

// No knobs in v1 — the trigger has a single semantic. Kept as a type
// alias (not an empty interface) for forward compat without tripping
// the no-empty-object-type lint rule.
export type FirstInboundTriggerConfig = Record<string, never>;

export type FlowTriggerConfig =
  | { trigger_type: "keyword"; config: KeywordTriggerConfig }
  | { trigger_type: "first_inbound_message"; config: FirstInboundTriggerConfig }
  | { trigger_type: "manual"; config: Record<string, never> };

// ============================================================
// DB-row shapes (read by the engine via supabaseAdmin)
// ============================================================

export interface FlowRow {
  id: string;
  /** Account tenancy (NOT NULL post-017). The engine looks up active
   *  flows for inbound dispatch using this field. */
  account_id: string;
  /** Author. Used as a default sender-of-record on engine sends and
   *  preserved on flow_runs for log/audit display. */
  user_id: string;
  name: string;
  description: string | null;
  status: "draft" | "active" | "archived";
  trigger_type: FlowTriggerType;
  trigger_config: KeywordTriggerConfig | FirstInboundTriggerConfig | Record<string, unknown>;
  /**
   * When to stop an in-progress run early. JSONB added in 049;
   * older rows may omit it — treat missing as `{ conditions: [] }`.
   */
  exit_config?: import("./exit-conditions").FlowExitConfig | Record<string, unknown> | null;
  entry_node_id: string | null;
  fallback_policy: FlowFallbackPolicy;
  execution_count: number;
  last_executed_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface FlowNodeRow {
  id: string;
  flow_id: string;
  node_key: string;
  node_type: FlowNodeType;
  config: Record<string, unknown>;
  position_x: number;
  position_y: number;
  created_at: string;
}

export interface FlowRunRow {
  id: string;
  flow_id: string;
  /** Tenancy. Matches flows.account_id; NOT NULL post-017. */
  account_id: string;
  /** Audit. Matches the parent flow.user_id. */
  user_id: string;
  contact_id: string | null;
  conversation_id: string | null;
  status:
    | "active"
    | "waiting"
    | "completed"
    | "handed_off"
    | "timed_out"
    | "paused_by_agent"
    | "failed";
  current_node_key: string | null;
  last_prompt_message_id: string | null;
  vars: Record<string, unknown>;
  reprompt_count: number;
  started_at: string;
  last_advanced_at: string;
  ended_at: string | null;
  end_reason: string | null;
  /** Dedupes concurrent external/inbound starts for the same event. */
  external_idempotency_key?: string | null;
}

// ============================================================
// Fallback policy (matches flows.fallback_policy JSONB)
// ============================================================

export interface FlowFallbackPolicy {
  /** What to do when the customer reply doesn't match any option. */
  on_unknown_reply: "reprompt" | "handoff" | "ignore";
  /** Max reprompts before applying `on_exhaust`. */
  max_reprompts: number;
  /** Stale-run sweep cutoff. */
  on_timeout_hours: number;
  /** What to do once max_reprompts has been hit. */
  on_exhaust: "handoff" | "end";
}

export const DEFAULT_FALLBACK_POLICY: FlowFallbackPolicy = {
  on_unknown_reply: "reprompt",
  max_reprompts: 2,
  on_timeout_hours: 24,
  on_exhaust: "handoff",
};

// ============================================================
// Engine input — what `dispatchInboundToFlows` accepts
// ============================================================

/**
 * Normalised view of an inbound message that the runner needs. The
 * webhook lifts this out of the raw Meta payload before invoking the
 * runner; keeps the runner free of any WhatsApp-API specifics.
 */
export type ParsedInbound =
  | {
      /** A submitted WhatsApp cart. Starts order flows; answers no prompt. */
      kind: "cart_order";
      /** Human-readable item list and total. */
      summary: string;
      cart: import("@/lib/whatsapp/cart-order").CartOrderPayload;
      meta_message_id: string;
    }
  | {
      kind: "text";
      /** The user's typed message body. */
      text: string;
      /** Meta's `messages[0].id` — used for idempotency. */
      meta_message_id: string;
    }
  | {
      kind: "interactive_reply";
      /** The reply_id of the tapped button or list row. */
      reply_id: string;
      /** The visible title of the tapped option (for logging). */
      reply_title: string;
      meta_message_id: string;
      /**
       * True when the tap is a quick-reply button on a WhatsApp *template*
       * (Meta `type: "button"`), as opposed to our own interactive message.
       */
      is_template_button?: boolean;
      /**
       * Name of the template whose button was tapped, resolved from the
       * inbound's reply context. Null/absent when it couldn't be resolved.
       */
      template_name?: string | null;
    }
  | {
      kind: "address_reply";
      /** Human-readable multi-line address from Meta. */
      formatted: string;
      /** Structured field values from the address form. */
      values: Record<string, string>;
      saved_address_id?: string;
      meta_message_id: string;
    }
  | {
      kind: "form_reply";
      /** Human-readable summary from Meta or formatted field list. */
      formatted: string;
      /** Flat field map from the WhatsApp Flow submission. */
      values: Record<string, string>;
      flow_id?: string;
      /** Token from the send_flow message — `<run_id>:<node_key>:<ts>`. */
      flow_token?: string;
      meta_message_id: string;
    };

export interface DispatchInboundInput {
  /** Account tenancy key. Drives the lookup of active flows and the
   *  idempotency check for previously-seen inbound message_ids. */
  accountId: string;
  /** Sender-of-record for the bot's outbound prompts on engine
   *  sends. Set by the webhook to the WhatsApp config owner. */
  userId: string;
  contactId: string;
  conversationId: string;
  message: ParsedInbound;
}

export interface DispatchInboundResult {
  /**
   * True iff the runner handled the message — it either advanced an
   * existing run or started a new one matching a flow trigger.
   * Webhook uses this to decide whether to also fire automations.
   */
  consumed: boolean;
  /** For diagnostics / logging — null when not consumed. */
  flow_run_id?: string;
  /** For diagnostics. */
  outcome?:
    | "advanced"
    | "started"
    | "completed"
    | "handed_off"
    | "fallback_fired"
    | "duplicate_inbound_ignored"
    | "no_match"
    | "ended_by_exit";
  /**
   * When true, the inbound webhook must not flip a closed/followup
   * conversation back to open — e.g. a template quick-reply path that
   * ran `close_conversation`.
   */
  suppress_inbox_reopen?: boolean;
}

// ============================================================
// Helpers — exhaustiveness assertions
// ============================================================

/**
 * Throws a typed compile-time error if the switch over a discriminated
 * union forgets a case. Used in the engine's node-type switch.
 */
export function assertNever(x: never): never {
  throw new Error(`Unhandled node type: ${JSON.stringify(x)}`);
}
