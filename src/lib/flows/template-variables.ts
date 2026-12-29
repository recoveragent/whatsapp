import { PAYMENT_VARIABLE_GROUP } from "./payment-config";
import {
  extractByPath,
  flattenPayloadKeys,
  normalizePayloadPath,
} from '@/lib/automations/webhook-payload'
import {
  isShopifyOrderFlowTrigger,
  isShopifyCheckoutAbandonmentFlowTrigger,
  isShopifyFulfillmentFlowTrigger,
  isWooCommerceOrderFlowTrigger,
  type FlowTriggerType,
} from './trigger-types'
import { isCheckoutAppFlowTrigger } from './checkout-app-webhook'

export type TemplateVariableType = 'text' | 'boolean' | 'array'

export interface TemplateVariableOption {
  label: string
  token: string
  type?: TemplateVariableType
}

export interface TemplateVariableGroup {
  id: string
  label: string
  options: TemplateVariableOption[]
  recentWooCommerceOrders?: boolean
  recentShopifyOrders?: boolean
  /** Checkout triggers read their own payload, which differs from an order's. */
  recentShopifyCheckouts?: boolean
}

const CONTACT_OPTIONS: TemplateVariableOption[] = [
  { label: 'Full name', token: '{{ vars.name }}', type: 'text' },
  { label: 'First name', token: '{{ vars.first_name }}', type: 'text' },
  { label: 'Last name', token: '{{ vars.last_name }}', type: 'text' },
  { label: 'Phone number', token: '{{ vars.phone }}', type: 'text' },
  { label: 'Email', token: '{{ vars.email }}', type: 'text' },
  { label: 'Company', token: '{{ vars.company }}', type: 'text' },
]

const WOOCOMMERCE_OPTIONS: TemplateVariableOption[] = [
  { label: 'Customer name', token: '{{ vars.customer_name }}', type: 'text' },
  { label: 'Order number', token: '{{ vars.order_number }}', type: 'text' },
  { label: 'Order total', token: '{{ vars.order_total }}', type: 'text' },
  { label: 'Order items', token: '{{ vars.order_items }}', type: 'text' },
  { label: 'Order status', token: '{{ vars.payment_status }}', type: 'text' },
  { label: 'Fulfillment status', token: '{{ vars.fulfillment_status }}', type: 'text' },
  { label: 'Order status URL', token: '{{ vars.order_status_url }}', type: 'text' },
  {
    label: 'Order status URL suffix (View order button)',
    token: '{{ vars.order_status_url_suffix }}',
    type: 'text',
  },
  { label: 'Store name', token: '{{ vars.store_name }}', type: 'text' },
]

const SHOPIFY_OPTIONS: TemplateVariableOption[] = [
  { label: 'COD confirmation summary', token: '{{ vars.checkout_order_summary }}', type: 'text' },
  { label: 'Recovery order total (INR)', token: '{{ vars.checkout_amount }}', type: 'text' },
  { label: 'Checkout recovery error', token: '{{ vars.checkout_recovery_error }}', type: 'text' },
  { label: 'Customer name', token: '{{ vars.customer_name }}', type: 'text' },
  {
    label: 'Customer last name',
    token: '{{ vars.customer_lastname }}',
    type: 'text',
  },
  { label: 'Landing page', token: '{{ vars.landing_page }}', type: 'text' },
  { label: 'Order number', token: '{{ vars.order_number }}', type: 'text' },
  { label: 'Order total', token: '{{ vars.order_total }}', type: 'text' },
  { label: 'Order items', token: '{{ vars.order_items }}', type: 'text' },
  { label: 'Product image', token: '{{ vars.product_image }}', type: 'text' },
  { label: 'Shipping address', token: '{{ vars.shipping_address }}', type: 'text' },
  { label: 'Payment status', token: '{{ vars.payment_status }}', type: 'text' },
  { label: 'Fulfillment status', token: '{{ vars.fulfillment_status }}', type: 'text' },
  { label: 'Shipment status', token: '{{ vars.shipment_status }}', type: 'text' },
  { label: 'Tracking number', token: '{{ vars.tracking_number }}', type: 'text' },
  { label: 'Tracking URL (courier)', token: '{{ vars.tracking_url }}', type: 'text' },
  { label: 'Order status URL', token: '{{ vars.order_status_url }}', type: 'text' },
  {
    label: 'Order status URL suffix (Track button)',
    token: '{{ vars.order_status_url_suffix }}',
    type: 'text',
  },
  { label: 'Checkout URL', token: '{{ vars.checkout_url }}', type: 'text' },
  {
    label: 'Checkout URL suffix (Complete order button)',
    token: '{{ vars.checkout_url_suffix }}',
    type: 'text',
  },
  { label: 'Shop name', token: '{{ vars.shop_name }}', type: 'text' },
  { label: 'Product title', token: '{{ vars.product_title }}', type: 'text' },
  { label: 'Product price', token: '{{ vars.product_price }}', type: 'text' },
  {
    label: 'Product checkout URL',
    token: '{{ vars.product_checkout_url }}',
    type: 'text',
  },
  {
    label: 'Shopify variant id',
    token: '{{ vars.shopify_variant_id }}',
    type: 'text',
  },
]

const SHOPIFY_FULFILLMENT_OPTIONS: TemplateVariableOption[] = [
  {
    label: 'Tracking redirect suffix (Track button)',
    token: '{{ vars.tracking_url_redirect_suffix }}',
    type: 'text',
  },
]

const MESSAGE_OPTIONS: TemplateVariableOption[] = [
  { label: 'Last message', token: '{{ message.text }}', type: 'text' },
]

const WEBHOOK_FALLBACK_OPTIONS: TemplateVariableOption[] = [
  {
    label: 'Webhook field (any path)',
    token: '{{ trigger.field_name }}',
    type: 'text',
  },
]

/** Presets for {{ vars.x | "fallback" }} — shown in every flow/automation form. */
const FALLBACK_OPTIONS: TemplateVariableOption[] = [
  {
    label: 'Name or "there"',
    token: '{{ vars.name | "there" }}',
    type: 'text',
  },
  {
    label: 'First name or "there"',
    token: '{{ vars.first_name | "there" }}',
    type: 'text',
  },
  {
    label: 'Custom field with fallback',
    token: '{{ vars.field | "fallback text" }}',
    type: 'text',
  },
]

/** Build picker options from webhook trigger config (mappings + last payload). */
export function webhookTemplateVariableOptions(
  config?: Record<string, unknown> | null,
): TemplateVariableOption[] {
  const options: TemplateVariableOption[] = []
  const seenTokens = new Set<string>()
  const mappedPaths = new Set<string>()

  const add = (label: string, token: string) => {
    if (seenTokens.has(token)) return
    seenTokens.add(token)
    options.push({ label, token, type: 'text' })
  }

  const mappings =
    config?.variable_mappings && typeof config.variable_mappings === 'object'
      ? (config.variable_mappings as Record<string, string>)
      : {}

  for (const [varName, path] of Object.entries(mappings).sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    if (!varName.trim()) continue
    const normalized = normalizePayloadPath(path)
    if (normalized) mappedPaths.add(normalized)
    const trimmedPath = path.trim()
    const label = trimmedPath ? `${varName} (${trimmedPath})` : varName
    add(label, `{{ vars.${varName} }}`)
  }

  const payload = config?.last_received_payload
  if (payload) {
    for (const path of flattenPayloadKeys(payload).sort()) {
      if (mappedPaths.has(path)) continue
      const val = extractByPath(payload, path)
      if (val === null || val === undefined || typeof val === 'object') continue
      add(path, `{{ trigger.${path} }}`)
    }
  }

  if (options.length === 0) {
    return [...WEBHOOK_FALLBACK_OPTIONS]
  }

  for (const fallback of WEBHOOK_FALLBACK_OPTIONS) {
    add(fallback.label, fallback.token)
  }

  return options
}

const CART_ORDER_OPTIONS: TemplateVariableOption[] = [
  { label: 'Cart items', token: '{{ vars.cart_items }}', type: 'text' },
  { label: 'Cart item count', token: '{{ vars.cart_item_count }}', type: 'text' },
  { label: 'Cart total (catalog price)', token: '{{ vars.cart_total }}', type: 'text' },
  { label: 'Cart currency', token: '{{ vars.cart_currency }}', type: 'text' },
  { label: 'Customer note', token: '{{ vars.cart_note }}', type: 'text' },
]

const GOOGLE_SHEET_OPTIONS: TemplateVariableOption[] = [
  { label: 'Sheet phone', token: '{{ vars.phone }}', type: 'text' },
  { label: 'Sheet name', token: '{{ vars.name }}', type: 'text' },
  { label: 'Sheet email', token: '{{ vars.email }}', type: 'text' },
  { label: 'Sheet row number', token: '{{ vars.sheet_row }}', type: 'text' },
  { label: 'Sheet source label', token: '{{ vars.sheet_source }}', type: 'text' },
  {
    label: 'Sheet column (by header)',
    token: '{{ vars.ColumnName }}',
    type: 'text',
  },
]

export function templateVariableGroupsForFlow(
  triggerType?: FlowTriggerType,
  triggerConfig?: Record<string, unknown>,
): TemplateVariableGroup[] {
  const groups: TemplateVariableGroup[] = [
    { id: 'contact', label: 'User attributes', options: CONTACT_OPTIONS },
    PAYMENT_VARIABLE_GROUP,
  ]

  const triggerOptions: TemplateVariableOption[] = []

  if (triggerType && isShopifyOrderFlowTrigger(triggerType)) {
    triggerOptions.push(...SHOPIFY_OPTIONS)
    if (isShopifyFulfillmentFlowTrigger(triggerType)) {
      triggerOptions.push(...SHOPIFY_FULFILLMENT_OPTIONS)
    }
  }
  if (
    triggerType &&
    (isShopifyCheckoutAbandonmentFlowTrigger(triggerType) ||
      isCheckoutAppFlowTrigger(triggerType) ||
      triggerType === 'shopify_draft_order_abandoned')
  ) {
    triggerOptions.push(...SHOPIFY_OPTIONS)
  }
  if (triggerType && isWooCommerceOrderFlowTrigger(triggerType)) {
    triggerOptions.push(...WOOCOMMERCE_OPTIONS)
  }
  if (
    triggerType === 'new_message_received' ||
    triggerType === 'keyword' ||
    triggerType === 'template_response' ||
    triggerType === 'first_inbound_message'
  ) {
    triggerOptions.push(...MESSAGE_OPTIONS)
  }
  if (
    triggerType === 'webhook_received' ||
    triggerType === 'shopify_checkout_app_abandoned'
  ) {
    triggerOptions.push(...webhookTemplateVariableOptions(triggerConfig))
  }
  if (triggerType === 'google_sheet_row') {
    triggerOptions.push(...GOOGLE_SHEET_OPTIONS)
  }
  if (triggerType === 'whatsapp_order_received') {
    triggerOptions.push(...CART_ORDER_OPTIONS)
  }

  if (triggerOptions.length > 0) {
    groups.push({
      id: 'trigger',
      label: 'Trigger attributes',
      options: triggerOptions,
      recentWooCommerceOrders: !!triggerType && isWooCommerceOrderFlowTrigger(triggerType),
      recentShopifyOrders: triggerType?.startsWith('shopify_'),
      recentShopifyCheckouts:
        triggerType === 'shopify_checkout_abandoned' ||
        triggerType === 'shopify_checkout_app_abandoned' ||
        triggerType === 'shopify_draft_order_abandoned',
    })
  }

  groups.push({
    id: 'fallback',
    label: 'Fallback (when empty)',
    options: FALLBACK_OPTIONS,
  })

  return groups
}

export function templateVariableGroupsForAutomation(
  triggerType?: string,
  triggerConfig?: Record<string, unknown>,
): TemplateVariableGroup[] {
  const groups: TemplateVariableGroup[] = [
    { id: 'contact', label: 'User attributes', options: CONTACT_OPTIONS },
  ]

  const triggerOptions: TemplateVariableOption[] = []
  if (triggerType?.startsWith('shopify_')) {
    triggerOptions.push(...SHOPIFY_OPTIONS)
  }
  if (triggerType?.startsWith('woocommerce_')) {
    triggerOptions.push(...WOOCOMMERCE_OPTIONS)
  }
  if (triggerType === 'webhook_received') {
    triggerOptions.push(...webhookTemplateVariableOptions(triggerConfig))
  }
  if (triggerType === 'google_sheet_row') {
    triggerOptions.push(...GOOGLE_SHEET_OPTIONS)
  }

  if (triggerOptions.length > 0) {
    groups.push({
      id: 'trigger',
      label: 'Trigger attributes',
      options: triggerOptions,
    })
  }

  groups.push({
    id: 'fallback',
    label: 'Fallback (when empty)',
    options: FALLBACK_OPTIONS,
  })

  return groups
}
