/**
 * `template_response` flow trigger — starts a flow when the customer taps a
 * quick-reply button on a specific WhatsApp template, wherever that template
 * was sent from (broadcast, automation, flow node, inbox, API).
 *
 * The webhook resolves which template the tap answered from the inbound's
 * `context.id` (the wamid of the template message we sent, whose `messages`
 * row carries `template_name`). That lets two templates with the same button
 * label ("Yes") start different flows.
 *
 * Priority: a template_response flow always beats a keyword flow whose
 * keyword equals the button label — see `findEntryFlow` in engine.ts.
 */

export interface TemplateResponseTriggerConfig {
  /** Meta template name (message_templates.name). */
  template_name: string
  /** Optional language code shown in the builder; not used for matching. */
  template_language?: string
  /**
   * Quick-reply button labels that start this flow. Empty = any quick-reply
   * button on the template.
   */
  buttons: string[]
}

/** The template-button tap as the flow engine sees it. */
export interface TemplateButtonTap {
  /** Template the tapped button belongs to; null when it couldn't be resolved. */
  template_name: string | null
  reply_id: string
  reply_title: string
}

function norm(value: unknown): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : ''
}

export function parseTemplateResponseConfig(
  raw: Record<string, unknown> | null | undefined,
): TemplateResponseTriggerConfig {
  const cfg = raw ?? {}
  const buttons = Array.isArray(cfg.buttons)
    ? (cfg.buttons as unknown[])
        .filter((b): b is string => typeof b === 'string' && b.trim().length > 0)
        .map((b) => b.trim())
    : []
  return {
    template_name: typeof cfg.template_name === 'string' ? cfg.template_name.trim() : '',
    template_language:
      typeof cfg.template_language === 'string' ? cfg.template_language : undefined,
    buttons: [...new Set(buttons)],
  }
}

export function defaultTemplateResponseTriggerConfig(): Record<string, unknown> {
  return { template_name: '', buttons: [] }
}

/**
 * Does this tap start a flow with this trigger config?
 *
 * - Known template: names must match, and the button must be one of the
 *   selected buttons (or any button when none are selected).
 * - Unknown template (no reply context, e.g. the parent message was never
 *   stored): fall back to the button label alone, and only when the flow
 *   lists specific buttons — "any button of template X" can't be checked
 *   without knowing the template.
 */
export function matchesTemplateResponseTrigger(
  rawConfig: Record<string, unknown> | null | undefined,
  tap: TemplateButtonTap,
): boolean {
  const cfg = parseTemplateResponseConfig(rawConfig)
  if (!cfg.template_name) return false

  const tapped = [tap.reply_title, tap.reply_id].map(norm).filter(Boolean)
  if (tapped.length === 0) return false
  const wanted = cfg.buttons.map(norm)
  const buttonMatches =
    wanted.length === 0 || wanted.some((label) => tapped.includes(label))

  if (tap.template_name) {
    return norm(tap.template_name) === norm(cfg.template_name) && buttonMatches
  }
  return wanted.length > 0 && buttonMatches
}

export function summarizeTemplateResponseTrigger(
  rawConfig: Record<string, unknown> | null | undefined,
): string {
  const cfg = parseTemplateResponseConfig(rawConfig)
  if (!cfg.template_name) return 'Pick a template'
  const which = cfg.buttons.length > 0 ? cfg.buttons.join(', ') : 'any button'
  return `${cfg.template_name} · ${which}`
}

// ============================================================
// Per-button branches: each selected button gets its own output on the
// trigger node, stored as `button_routes: { [button label]: node_key }`.
// Mirrors `shipment_routes` on Shopify fulfillment triggers.
// ============================================================

const BUTTON_HANDLE_PREFIX = 'button:'

export function buttonHandleId(label: string): string {
  return `${BUTTON_HANDLE_PREFIX}${label}`
}

export function buttonLabelFromHandle(handle: string): string | null {
  if (!handle.startsWith(BUTTON_HANDLE_PREFIX)) return null
  const label = handle.slice(BUTTON_HANDLE_PREFIX.length).trim()
  return label || null
}

export function buttonRoutesFromConfig(
  config: Record<string, unknown> | null | undefined,
): Record<string, string> {
  const raw = config?.button_routes
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out: Record<string, string> = {}
  for (const [label, next] of Object.entries(raw as Record<string, unknown>)) {
    if (!label.trim() || typeof next !== 'string' || !next.trim()) continue
    out[label.trim()] = next.trim()
  }
  return out
}

/** Node a template-button tap starts at: its button's branch, else the entry node. */
export function resolveTemplateResponseStartKey(args: {
  entry_node_id: string | null
  trigger_config: Record<string, unknown> | null | undefined
  reply_id: string
  reply_title: string
}): string | null {
  const tapped = [args.reply_title, args.reply_id].map(norm).filter(Boolean)
  for (const [label, next] of Object.entries(buttonRoutesFromConfig(args.trigger_config))) {
    if (tapped.includes(norm(label))) return next
  }
  return args.entry_node_id?.trim() || null
}
