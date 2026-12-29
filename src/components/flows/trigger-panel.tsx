"use client";

import { useState } from "react";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";
import {
  ABANDONED_CHECKOUT_SKIP_RECENT_ORDER_DAYS_DEFAULT,
  ABANDONED_CHECKOUT_SKIP_RECENT_ORDER_DAYS_MAX,
  ABANDONED_CHECKOUT_SKIP_RECENT_ORDER_DAYS_MIN,
  isAbandonedCheckoutFlowTrigger,
} from "@/lib/flows/abandoned-checkout-skip-recent-order";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { type ValidationIssue } from "@/lib/flows/validate";
import {
  FLOW_TRIGGER_LABELS,
  flowTriggersForBrand,
  isShopifyFulfillmentFlowTrigger,
  isShopifyOrderFlowTrigger,
  isShopifyCheckoutAbandonmentFlowTrigger,
  defaultShopifyTriggerConfig,
  defaultShopifyCheckoutAbandonedTriggerConfig,
  defaultWooCommerceTriggerConfig,
  isWooCommerceOrderFlowTrigger,
  SHOPIFY_PAYMENT_STATUSES,
  SHOPIFY_PAYMENT_STATUS_LABELS,
  SHOPIFY_CHECKOUT_ABANDONMENT_DELAY_MIN,
  SHOPIFY_CHECKOUT_ABANDONMENT_DELAY_MAX,
  WOOCOMMERCE_ORDER_STATUSES,
  WOOCOMMERCE_ORDER_STATUS_LABELS,
  WOOCOMMERCE_PAYMENT_TYPE_FILTERS,
  WOOCOMMERCE_PAYMENT_TYPE_LABELS,
  woocommercePaymentTypeFilter,
  selectedShipmentStatuses,
  shipmentHandleId,
  shipmentStatusFilterLabel,
  type FlowTriggerType,
  type ShopifyPaymentStatus,
  type WooCommerceOrderStatus,
  type WooCommercePaymentTypeFilter,
} from "@/lib/flows/trigger-types";
import {
  defaultFlowWebhookConfig,
  type FlowWebhookTriggerConfig,
} from "@/lib/flows/webhook-config";
import { defaultCheckoutAppTriggerConfig } from "@/lib/flows/checkout-app-webhook";
import { defaultGoogleSheetRowConfig } from "@/lib/google-sheets/trigger-config";
import { FlowWebhookTriggerPanel } from "./webhook-trigger-panel";
import { FlowGoogleSheetTriggerPanel } from "./google-sheet-trigger-panel";
import { TemplateResponseTriggerPanel } from "./template-response-trigger-panel";
import {
  buttonHandleId,
  defaultTemplateResponseTriggerConfig,
  parseTemplateResponseConfig,
  summarizeTemplateResponseTrigger,
} from "@/lib/flows/template-response-trigger";
import { IssueLine } from "./validation-panel";
import { ExitConditionsPanel } from "./exit-panel";
import { FulfillmentStatusInsights } from "./fulfillment-status-insights";
import type { BuilderState } from "./flow-editor-state";
import type { GoogleSheetRowTriggerConfig } from "@/lib/google-sheets/trigger-config";
import { parseExitConfig } from "@/lib/flows/exit-conditions";
import { NEXT_STEP_LABEL } from "@/lib/flows/reply-timeout";
import { useAuth } from "@/hooks/use-auth";

/** Stable React-Flow id for the virtual trigger node on the canvas. */
export const TRIGGER_NODE_ID = "__flow_trigger__";

export function triggerOutgoingSlots(
  triggerType: FlowTriggerType,
  config: Record<string, unknown>,
): Array<{ id: string; label: string }> {
  if (triggerType === "template_response") {
    const buttons = parseTemplateResponseConfig(config).buttons;
    if (buttons.length > 0) {
      return buttons.map((label) => ({ id: buttonHandleId(label), label }));
    }
  }
  if (isShopifyFulfillmentFlowTrigger(triggerType)) {
    const selected = selectedShipmentStatuses(config);
    if (selected.length > 0) {
      return selected.map((status) => ({
        id: shipmentHandleId(status),
        label: shipmentStatusFilterLabel(status),
      }));
    }
  }
  return [{ id: "next", label: NEXT_STEP_LABEL }];
}

export function summarizeTrigger(
  triggerType: FlowTriggerType,
  triggerConfig: Record<string, unknown>,
): string {
  switch (triggerType) {
    case "keyword": {
      const kws = Array.isArray(triggerConfig.keywords)
        ? (triggerConfig.keywords as string[])
        : [];
      return kws.length > 0 ? kws.join(", ") : "No keywords set";
    }
    case "template_response":
      return summarizeTemplateResponseTrigger(triggerConfig);
    case "webhook_received":
      return "External webhook POST";
    case "google_sheet_row": {
      const sources = Array.isArray(triggerConfig.sources)
        ? (triggerConfig.sources as Array<{ label?: string; sheet_name?: string }>)
        : [];
      if (sources.length > 1) {
        return `${sources.length} Google Sheets`;
      }
      const one = sources[0];
      const sheet =
        (typeof one?.label === "string" && one.label.trim()) ||
        (typeof one?.sheet_name === "string" && one.sheet_name) ||
        (typeof triggerConfig.sheet_name === "string" ? triggerConfig.sheet_name : "");
      return sheet ? `Sheet · ${sheet}` : "Map Google Sheet columns";
    }
    case "tag_added":
      return typeof triggerConfig.tag_id === "string" && triggerConfig.tag_id
        ? `Tag ${triggerConfig.tag_id.slice(0, 8)}…`
        : "Pick a tag";
    case "time_based":
      return typeof triggerConfig.schedule === "string" && triggerConfig.schedule
        ? `Daily at ${triggerConfig.schedule}`
        : "Set schedule";
    case "first_inbound_message":
      return "First inbound (never contacted them)";
    case "new_message_received":
      return "Any new message";
    case "manual":
      return "Manual start only";
    case "whatsapp_order_received":
      return "Customer sends a WhatsApp cart";
    case "conversation_assigned":
      return "When conversation is assigned";
    default:
      if (isShopifyCheckoutAbandonmentFlowTrigger(triggerType)) {
        const delay =
          typeof triggerConfig.delay_minutes === "number"
            ? triggerConfig.delay_minutes
            : null;
        const base = FLOW_TRIGGER_LABELS[triggerType] ?? triggerType;
        const bits = [delay != null ? `${base} · ${delay} min delay` : base];
        if (triggerConfig.skip_recent_order_enabled) {
          const days =
            typeof triggerConfig.skip_recent_order_days === "number"
              ? triggerConfig.skip_recent_order_days
              : ABANDONED_CHECKOUT_SKIP_RECENT_ORDER_DAYS_DEFAULT;
          bits.push(`skip if ordered in ${days}d`);
        }
        return bits.join(" · ");
      }
      if (
        triggerType === "shopify_checkout_app_abandoned" ||
        triggerType === "shopify_draft_order_abandoned"
      ) {
        const bits = [
          triggerType === "shopify_draft_order_abandoned"
            ? "Draft orders from Recover Agent"
            : "Checkout app webhook (GoKwik, Fastrr, …)",
        ];
        if (triggerConfig.skip_recent_order_enabled) {
          const days =
            typeof triggerConfig.skip_recent_order_days === "number"
              ? triggerConfig.skip_recent_order_days
              : ABANDONED_CHECKOUT_SKIP_RECENT_ORDER_DAYS_DEFAULT;
          bits.push(`skip if ordered in ${days}d`);
        }
        return bits.join(" · ");
      }
      if (isShopifyOrderFlowTrigger(triggerType)) {
        const ps = triggerConfig.payment_status as ShopifyPaymentStatus | undefined;
        const base = FLOW_TRIGGER_LABELS[triggerType] ?? triggerType;
        const bits = [base];
        if (ps && ps !== "any") bits.push(SHOPIFY_PAYMENT_STATUS_LABELS[ps]);
        const shipments = selectedShipmentStatuses(triggerConfig);
        if (shipments.length > 0) {
          bits.push(shipments.map((s) => shipmentStatusFilterLabel(s)).join(", "));
        }
        return bits.join(" · ");
      }
      if (isWooCommerceOrderFlowTrigger(triggerType)) {
        const ps = triggerConfig.payment_status as WooCommerceOrderStatus | undefined;
        const base = FLOW_TRIGGER_LABELS[triggerType] ?? triggerType;
        const bits = [base];
        if (ps && ps !== "any") bits.push(WOOCOMMERCE_ORDER_STATUS_LABELS[ps]);
        const pt = woocommercePaymentTypeFilter(triggerConfig);
        if (pt !== "any") bits.push(WOOCOMMERCE_PAYMENT_TYPE_LABELS[pt]);
        return bits.join(" · ");
      }
      return FLOW_TRIGGER_LABELS[triggerType] ?? triggerType;
  }
}

function KeywordsInput({
  keywords,
  onChange,
}: {
  keywords: string[];
  onChange: (keywords: string[]) => void;
}) {
  const [draft, setDraft] = useState(keywords.join(", "));

  function commit() {
    const parsed = draft
      .split(",")
      .map((k) => k.trim())
      .filter(Boolean);
    setDraft(parsed.join(", "));
    onChange(parsed);
  }

  return (
    <Input
      value={draft}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          commit();
        }
      }}
      placeholder="support, help, hi"
      className="bg-muted"
    />
  );
}

export function TriggerPanel({
  flowId,
  state,
  setState,
  triggerIssues,
  /** When true, skip the outer section chrome (used inside canvas sheet). */
  embedded = false,
}: {
  flowId: string;
  state: BuilderState;
  setState: React.Dispatch<React.SetStateAction<BuilderState>>;
  triggerIssues: ValidationIssue[];
  embedded?: boolean;
}) {
  const { brandCategory, ecommercePlatform } = useAuth();
  const triggerOptions = flowTriggersForBrand(
    brandCategory,
    state.trigger_type,
    ecommercePlatform,
  );
  const body = (
    <>
      <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
        <div className={cn(embedded && "md:col-span-2")}>
          <label className="mb-1 block text-xs text-muted-foreground">When…</label>
          <Select
            value={state.trigger_type}
            onValueChange={(v) =>
              setState((s) => ({
                ...s,
                trigger_type: v as BuilderState["trigger_type"],
                trigger_config:
                  v === "keyword"
                    ? { keywords: [], match_type: "exact" }
                    : v === "template_response"
                      ? defaultTemplateResponseTriggerConfig()
                    : v === "webhook_received"
                      ? (defaultFlowWebhookConfig() as unknown as Record<string, unknown>)
                      : v === "google_sheet_row"
                        ? (defaultGoogleSheetRowConfig() as unknown as Record<
                            string,
                            unknown
                          >)
                      : v === "tag_added"
                        ? { tag_id: "" }
                        : v === "time_based"
                          ? { schedule: "", tag_id: "" }
                          : v && isShopifyOrderFlowTrigger(v)
                            ? defaultShopifyTriggerConfig(v)
                            : v === "shopify_checkout_abandoned"
                              ? defaultShopifyCheckoutAbandonedTriggerConfig()
                              : v === "shopify_checkout_app_abandoned"
                                ? (defaultCheckoutAppTriggerConfig() as unknown as Record<
                                    string,
                                    unknown
                                  >)
                            : v && isWooCommerceOrderFlowTrigger(v)
                              ? defaultWooCommerceTriggerConfig(v)
                              : {},
              }))
            }
          >
            <SelectTrigger className="h-auto min-h-8 w-full bg-muted [&_[data-slot=select-value]]:line-clamp-none [&_[data-slot=select-value]]:whitespace-normal">
              <SelectValue />
            </SelectTrigger>
            <SelectContent
              align="start"
              alignItemWithTrigger={false}
              className="min-w-[20rem] w-max max-w-[min(calc(100vw-2rem),24rem)]"
            >
              {triggerOptions.map((t) => (
                <SelectItem key={t} value={t} className="[&_span]:whitespace-normal">
                  {FLOW_TRIGGER_LABELS[t]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        {state.trigger_type === "keyword" && (
          <div>
            <label className="mb-1 block text-xs text-muted-foreground">
              Match type
            </label>
            <Select
              value={(state.trigger_config.match_type as string) ?? "exact"}
              onValueChange={(match_type) =>
                setState((s) => ({
                  ...s,
                  trigger_config: { ...s.trigger_config, match_type },
                }))
              }
            >
              <SelectTrigger className="bg-muted" aria-label="Keyword match type">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="exact">Exactly matches</SelectItem>
                <SelectItem value="contains">Contains</SelectItem>
              </SelectContent>
            </Select>
            <p className="mt-1 text-[10px] text-muted-foreground">
              Exactly matches requires the whole message to match a keyword.
              Contains also matches keywords inside words and longer messages.
            </p>
          </div>
        )}
        {state.trigger_type === "keyword" && (
          <div>
            <label className="mb-1 block text-xs text-muted-foreground">
              Keywords (comma-separated)
            </label>
            <KeywordsInput
              keywords={
                Array.isArray(state.trigger_config.keywords)
                  ? (state.trigger_config.keywords as string[])
                  : []
              }
              onChange={(keywords) =>
                setState((s) => ({
                  ...s,
                  trigger_config: { ...s.trigger_config, keywords },
                }))
              }
            />
          </div>
        )}
        {state.trigger_type === "template_response" && (
          <TemplateResponseTriggerPanel
            config={state.trigger_config}
            onChange={(c) => setState((s) => ({ ...s, trigger_config: c }))}
          />
        )}
        {state.trigger_type === "tag_added" && (
          <div>
            <label className="mb-1 block text-xs text-muted-foreground">Tag id</label>
            <Input
              value={(state.trigger_config.tag_id as string) ?? ""}
              onChange={(e) =>
                setState((s) => ({
                  ...s,
                  trigger_config: { ...s.trigger_config, tag_id: e.target.value },
                }))
              }
              className="bg-muted"
              placeholder="Tag UUID"
            />
          </div>
        )}
        {state.trigger_type === "time_based" && (
          <>
            <div>
              <label className="mb-1 block text-xs text-muted-foreground">
                Schedule (HH:mm)
              </label>
              <Input
                value={(state.trigger_config.schedule as string) ?? ""}
                onChange={(e) =>
                  setState((s) => ({
                    ...s,
                    trigger_config: { ...s.trigger_config, schedule: e.target.value },
                  }))
                }
                className="bg-muted"
                placeholder="09:00"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs text-muted-foreground">
                Audience tag id
              </label>
              <Input
                value={(state.trigger_config.tag_id as string) ?? ""}
                onChange={(e) =>
                  setState((s) => ({
                    ...s,
                    trigger_config: { ...s.trigger_config, tag_id: e.target.value },
                  }))
                }
                className="bg-muted"
                placeholder="Tag UUID — flow runs for each contact with this tag"
              />
            </div>
          </>
        )}
        {state.trigger_type === "webhook_received" && (
          <FlowWebhookTriggerPanel
            flowId={flowId}
            config={state.trigger_config as unknown as FlowWebhookTriggerConfig}
            onChange={(c) => setState((s) => ({ ...s, trigger_config: c }))}
          />
        )}
        {state.trigger_type === "shopify_draft_order_abandoned" && (
          <div className="md:col-span-2 rounded-md border border-border bg-muted/40 px-3 py-2.5">
            <p className="text-xs font-medium text-foreground">
              Recover Agent draft orders
            </p>
            <p className="mt-1 text-[11px] leading-relaxed text-muted-foreground">
              Starts when Recover Agent forwards a draft order. Turn on{" "}
              <span className="text-foreground">Also forward to WhatsApp API</span>{" "}
              in the Shopify Draft Order ABC workflow there — no webhook URL is
              required.
            </p>
          </div>
        )}
        {state.trigger_type === "shopify_checkout_app_abandoned" && (
          <div className="md:col-span-2 rounded-md border border-border bg-muted/40 px-3 py-2.5">
            <p className="text-xs font-medium text-foreground">
              Recover Agent mirror
            </p>
            <p className="mt-1 text-[11px] leading-relaxed text-muted-foreground">
              Abandoned checkouts from GoKwik and similar apps should post to
              Recover Agent first. When{" "}
              <span className="text-foreground">Also forward to WhatsApp API</span>{" "}
              is enabled, Recover Agent mirrors each accepted checkout to{" "}
              <code className="text-[10px]">POST /api/v1/events/abandoned-checkout</code>.
              This flow starts automatically at{" "}
              <code className="text-[10px]">fire_after</code> — no per-flow
              webhook URL is required.
            </p>
          </div>
        )}
        {isShopifyCheckoutAbandonmentFlowTrigger(state.trigger_type) && (
          <div>
            <label className="mb-1 block text-xs text-muted-foreground">
              Wait before starting flow (minutes)
            </label>
            <Input
              type="number"
              min={SHOPIFY_CHECKOUT_ABANDONMENT_DELAY_MIN}
              max={SHOPIFY_CHECKOUT_ABANDONMENT_DELAY_MAX}
              value={
                typeof state.trigger_config.delay_minutes === "number"
                  ? state.trigger_config.delay_minutes
                  : ""
              }
              onChange={(e) => {
                const parsed = Number(e.target.value);
                setState((s) => ({
                  ...s,
                  trigger_config: {
                    ...s.trigger_config,
                    delay_minutes: Number.isFinite(parsed) ? parsed : undefined,
                  },
                }));
              }}
              className="bg-muted"
              placeholder="60"
            />
            <p className="mt-1 text-[10px] text-muted-foreground">
              Uses Shopify&apos;s <code className="text-[10px]">checkouts/create</code>{" "}
              webhook, then waits this long before starting the flow if the order
              was not completed.
            </p>
          </div>
        )}
        {isAbandonedCheckoutFlowTrigger(state.trigger_type) && (
          <div className="md:col-span-2 rounded-md border border-border bg-muted/40 px-3 py-2.5">
            <div className="flex items-start justify-between gap-4">
              <div className="space-y-1">
                <label
                  htmlFor="skip-recent-order-toggle"
                  className="text-xs font-medium text-foreground"
                >
                  Skip if customer ordered recently
                </label>
                <p className="text-[11px] leading-relaxed text-muted-foreground">
                  Don&apos;t start this flow when the customer already has a
                  Shopify order within the last X days. Checked when the flow is
                  about to start — including after the abandonment wait.
                </p>
              </div>
              <Switch
                id="skip-recent-order-toggle"
                checked={Boolean(state.trigger_config.skip_recent_order_enabled)}
                onCheckedChange={(checked) =>
                  setState((s) => ({
                    ...s,
                    trigger_config: {
                      ...s.trigger_config,
                      skip_recent_order_enabled: checked,
                      skip_recent_order_days:
                        typeof s.trigger_config.skip_recent_order_days === "number"
                          ? s.trigger_config.skip_recent_order_days
                          : ABANDONED_CHECKOUT_SKIP_RECENT_ORDER_DAYS_DEFAULT,
                    },
                  }))
                }
              />
            </div>
            {Boolean(state.trigger_config.skip_recent_order_enabled) && (
              <div className="mt-3 max-w-xs">
                <label className="mb-1 block text-xs text-muted-foreground">
                  Within last (days)
                </label>
                <Input
                  type="number"
                  min={ABANDONED_CHECKOUT_SKIP_RECENT_ORDER_DAYS_MIN}
                  max={ABANDONED_CHECKOUT_SKIP_RECENT_ORDER_DAYS_MAX}
                  value={
                    typeof state.trigger_config.skip_recent_order_days === "number"
                      ? state.trigger_config.skip_recent_order_days
                      : ABANDONED_CHECKOUT_SKIP_RECENT_ORDER_DAYS_DEFAULT
                  }
                  onChange={(e) => {
                    const parsed = Number(e.target.value);
                    setState((s) => ({
                      ...s,
                      trigger_config: {
                        ...s.trigger_config,
                        skip_recent_order_days: Number.isFinite(parsed)
                          ? parsed
                          : undefined,
                      },
                    }));
                  }}
                  className="bg-background"
                />
              </div>
            )}
          </div>
        )}
        {state.trigger_type === "google_sheet_row" && (
          <FlowGoogleSheetTriggerPanel
            config={state.trigger_config as unknown as GoogleSheetRowTriggerConfig}
            onChange={(c) => setState((s) => ({ ...s, trigger_config: c }))}
          />
        )}
        {isShopifyOrderFlowTrigger(state.trigger_type) && (
          <div>
            <label className="mb-1 block text-xs text-muted-foreground">
              Payment status
            </label>
            <Select
              value={
                (state.trigger_config.payment_status as ShopifyPaymentStatus) ?? "any"
              }
              onValueChange={(v) =>
                setState((s) => ({
                  ...s,
                  trigger_config: {
                    ...s.trigger_config,
                    payment_status: v as ShopifyPaymentStatus,
                  },
                }))
              }
            >
              <SelectTrigger className="bg-muted">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {SHOPIFY_PAYMENT_STATUSES.map((ps) => (
                  <SelectItem key={ps} value={ps}>
                    {SHOPIFY_PAYMENT_STATUS_LABELS[ps]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <p className="mt-1 text-[10px] text-muted-foreground">
              Only run this flow when the order matches this payment status. Use a
              Condition node to branch different actions per status.
            </p>
          </div>
        )}
        {isWooCommerceOrderFlowTrigger(state.trigger_type) && (
          <div className="space-y-3">
            <div>
              <label className="mb-1 block text-xs text-muted-foreground">
                Order status
              </label>
              <Select
                value={
                  (state.trigger_config.payment_status as WooCommerceOrderStatus) ?? "any"
                }
                onValueChange={(v) =>
                  setState((s) => ({
                    ...s,
                    trigger_config: {
                      ...s.trigger_config,
                      payment_status: v as WooCommerceOrderStatus,
                    },
                  }))
                }
              >
                <SelectTrigger className="bg-muted">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {WOOCOMMERCE_ORDER_STATUSES.map((ps) => (
                    <SelectItem key={ps} value={ps}>
                      {WOOCOMMERCE_ORDER_STATUS_LABELS[ps]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <p className="mt-1 text-[10px] text-muted-foreground">
                Only run this flow when the order matches this WooCommerce status.
              </p>
            </div>
            <div>
              <label className="mb-1 block text-xs text-muted-foreground">
                Payment method
              </label>
              <Select
                value={woocommercePaymentTypeFilter(state.trigger_config)}
                onValueChange={(v) =>
                  setState((s) => ({
                    ...s,
                    trigger_config: {
                      ...s.trigger_config,
                      payment_type: v as WooCommercePaymentTypeFilter,
                    },
                  }))
                }
              >
                <SelectTrigger className="bg-muted">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {WOOCOMMERCE_PAYMENT_TYPE_FILTERS.map((pt) => (
                    <SelectItem key={pt} value={pt}>
                      {WOOCOMMERCE_PAYMENT_TYPE_LABELS[pt]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <p className="mt-1 text-[10px] text-muted-foreground">
                COD matches the cod gateway. Prepaid matches online gateways with a
                confirmed payment. Works together with Order status.
              </p>
            </div>
          </div>
        )}
        {isShopifyFulfillmentFlowTrigger(state.trigger_type) && (
          <div className="md:col-span-2">
            <label className="mb-1 block text-xs text-muted-foreground">
              Shipment status
            </label>
            <FulfillmentStatusInsights
              triggerConfig={state.trigger_config}
              onTriggerConfigChange={(trigger_config) =>
                setState((s) => ({ ...s, trigger_config }))
              }
            />
          </div>
        )}
      </div>
      {triggerIssues.filter((i) => !i.field?.startsWith("exit_config")).length >
        0 && (
        <div className="mt-3 flex flex-col gap-1">
          {triggerIssues
            .filter((i) => !i.field?.startsWith("exit_config"))
            .map((i, ix) => (
              <IssueLine key={ix} issue={i} />
            ))}
        </div>
      )}
      <ExitConditionsPanel
        flowId={flowId}
        config={parseExitConfig(state.exit_config)}
        onChange={(exit_config) => setState((s) => ({ ...s, exit_config }))}
        issues={triggerIssues.filter((i) => i.field?.startsWith("exit_config"))}
      />
    </>
  );

  if (embedded) return body;

  return (
    <section className="rounded-lg border border-border bg-card p-4">
      <h2 className="mb-3 text-sm font-semibold text-foreground">Trigger</h2>
      {body}
    </section>
  );
}
