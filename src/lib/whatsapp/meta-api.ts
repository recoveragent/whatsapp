/**
 * Meta WhatsApp Cloud API helpers.
 *
 * Every function takes a single options object (named parameters) instead
 * of positional arguments. This was a deliberate choice after the same
 * swapped-args bug was found four times in a row with the positional form
 * (e.g. `(accessToken, phoneNumberId)` vs `(phoneNumberId, accessToken)`).
 * With named params, a typo surfaces immediately as a TypeScript error
 * instead of a runtime rejection from Meta.
 */

import type { ApiDeliveryTiming } from './delivery-diagnostics'
import { MetaCarouselRejectedError } from './carousel-errors'

const META_API_VERSION = 'v21.0'
const META_API_BASE = `https://graph.facebook.com/${META_API_VERSION}`

export { META_API_VERSION }

export interface MetaSendResult {
  messageId: string
  deliveryTiming?: ApiDeliveryTiming
}

export interface MetaPhoneInfo {
  id: string
  display_phone_number: string
  verified_name?: string
  quality_rating?: string
  /** True when the number is also active on the WhatsApp Business app. */
  is_on_biz_app?: boolean
  /** e.g. CLOUD_API when registered for Cloud API + Business app coexistence. */
  platform_type?: string
}

interface MetaErrorResponse {
  error?: {
    message?: string
    code?: number
    error_subcode?: number
    type?: string
    error_user_title?: string
    error_user_msg?: string
    error_data?: { details?: string }
    fbtrace_id?: string
  }
}

/**
 * Meta template create/edit subcodes → user-facing copy.
 * Official titles from:
 * https://developers.facebook.com/docs/whatsapp/cloud-api/support/error-codes/
 */
const META_TEMPLATE_SUBCODE_MESSAGES: Record<number, string> = {
  2388019:
    'Message template limit exceeded for this WhatsApp Business account.',
  2388039:
    'This template’s status can’t be changed right now (e.g. still in review). Wait until review finishes, then try again.',
  2388040: 'A field in your template exceeds Meta’s character limit.',
  2388047: 'Message header format is incorrect.',
  2388072: 'Message body format is incorrect.',
  2388073: 'Message footer format is incorrect.',
  2388293:
    'Too many variables for this template’s length — reduce variables or add more static text.',
  2388299:
    'Variables cannot start or end the body/header — add static text around them (e.g. "Meeting link: {{1}}.").',
}

function isOpaqueMetaMessage(message: string | undefined): boolean {
  if (!message) return true
  const normalized = message.replace(/^\(#\d+\)\s*/i, '').trim()
  return /^invalid parameter\.?$/i.test(normalized)
}

/**
 * Build a toast-friendly Meta error. Prefer Meta’s user message / details /
 * known subcode text over the generic “Invalid parameter (code …)” form.
 */
export function formatMetaErrorMessage(
  err: NonNullable<MetaErrorResponse['error']>,
): string {
  const userMsg = err.error_user_msg?.trim()
  const details = err.error_data?.details?.trim()
  const userTitle = err.error_user_title?.trim()
  const mapped =
    err.error_subcode != null
      ? META_TEMPLATE_SUBCODE_MESSAGES[err.error_subcode]
      : undefined
  const rawMessage = err.message?.replace(/^\(#\d+\)\s*/i, '').trim()

  const primary =
    userMsg ||
    (details && details !== rawMessage ? details : undefined) ||
    mapped ||
    userTitle ||
    (!isOpaqueMetaMessage(rawMessage) ? rawMessage : undefined) ||
    rawMessage ||
    'Meta API request failed.'

  // Keep the numeric code only when we still lack a specific explanation.
  const needsCode = !userMsg && !details && !mapped && isOpaqueMetaMessage(primary)
  if (!needsCode) return primary

  const codeBits = [err.code, err.error_subcode].filter((n) => n != null).join('/')
  return codeBits ? `${primary} (code ${codeBits})` : primary
}

/**
 * Error thrown for non-2xx Graph API responses. `message` stays the
 * toast-friendly summary; the raw Meta fields are kept so callers can
 * branch on them (see `classifyMetaAccessError`).
 */
export class MetaApiError extends Error {
  readonly httpStatus: number
  readonly code?: number
  readonly subcode?: number
  readonly metaMessage?: string
  readonly fbtraceId?: string

  constructor(
    message: string,
    httpStatus: number,
    err?: MetaErrorResponse['error'],
  ) {
    super(message)
    this.name = 'MetaApiError'
    this.httpStatus = httpStatus
    this.code = err?.code
    this.subcode = err?.error_subcode
    this.metaMessage = err?.message
    this.fbtraceId = err?.fbtrace_id
  }
}

async function throwMetaError(response: Response, fallback: string): Promise<never> {
  let message = fallback
  let err: MetaErrorResponse['error']
  try {
    const data = (await response.json()) as MetaErrorResponse
    err = data.error
    if (err) {
      message = formatMetaErrorMessage(err)
      // Full payload to server logs for anything the summary line drops.
      console.error('[meta-api] send rejected:', JSON.stringify(err))
    }
  } catch {
    // response body wasn't JSON — keep the fallback
  }
  throw new MetaApiError(message, response.status, err)
}

export type MetaAccessErrorKind = 'access_revoked' | 'check_failed'

/**
 * Split "this app can no longer reach the number" from transient
 * failures (rate limits, Meta outages). Only the former should tell a
 * brand to reconnect:
 *   190      — token invalid / expired / user logged out
 *   10, 200+ — permission removed (app uninstalled, asset unshared)
 *   100/33   — object missing or not visible to this token
 */
export function classifyMetaAccessError(err: unknown): MetaAccessErrorKind {
  if (!(err instanceof MetaApiError)) return 'check_failed'
  const { code, subcode } = err
  if (code === 190 || code === 10) return 'access_revoked'
  if (code != null && code >= 200 && code <= 299) return 'access_revoked'
  if (code === 100 && subcode === 33) return 'access_revoked'
  return 'check_failed'
}

// ============================================================
// Phone number / account
// ============================================================

export interface VerifyPhoneNumberArgs {
  phoneNumberId: string
  accessToken: string
}

/**
 * Verify a Meta phone number ID by fetching its public metadata
 * (display_phone_number, verified_name, quality_rating).
 */
export async function verifyPhoneNumber(
  args: VerifyPhoneNumberArgs
): Promise<MetaPhoneInfo> {
  const { phoneNumberId, accessToken } = args
  const url = `${META_API_BASE}/${phoneNumberId}?fields=id,display_phone_number,verified_name,quality_rating,is_on_biz_app,platform_type`
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${accessToken}` },
  })
  if (!response.ok) {
    await throwMetaError(response, `Meta API error: ${response.status}`)
  }
  return response.json()
}

export function isCoexistencePhone(info: MetaPhoneInfo): boolean {
  return info.is_on_biz_app === true && info.platform_type === 'CLOUD_API'
}

export interface ListWabaPhoneNumbersArgs {
  wabaId: string
  accessToken: string
}

/**
 * List phone numbers on a WABA. Used when Embedded Signup coexistence
 * finishes with only a waba_id (no phone_number_id in the session event).
 */
export async function listWabaPhoneNumbers(
  args: ListWabaPhoneNumbersArgs,
): Promise<MetaPhoneInfo[]> {
  const { wabaId, accessToken } = args
  const fields =
    'id,display_phone_number,verified_name,quality_rating,is_on_biz_app,platform_type'
  const url = `${META_API_BASE}/${wabaId}/phone_numbers?fields=${fields}`
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${accessToken}` },
  })
  if (!response.ok) {
    await throwMetaError(response, `Meta API error: ${response.status}`)
  }
  const data = (await response.json()) as { data?: MetaPhoneInfo[] }
  return data.data ?? []
}

export interface ResolveCoexistencePhoneNumberIdArgs {
  wabaId: string
  accessToken: string
}

/**
 * Pick the business phone number ID after a coexistence Embedded Signup
 * session. Prefers numbers flagged for Cloud API + Business app use.
 */
export async function resolveCoexistencePhoneNumberId(
  args: ResolveCoexistencePhoneNumberIdArgs,
): Promise<string> {
  const phones = await listWabaPhoneNumbers(args)
  if (phones.length === 0) {
    throw new Error(
      'No phone numbers found on the WhatsApp Business account. Complete Meta setup and try again.',
    )
  }

  const coexistence = phones.filter(isCoexistencePhone)
  if (coexistence.length === 1) return coexistence[0]!.id
  if (coexistence.length > 1) {
    throw new Error(
      'Multiple coexistence phone numbers found on this account. Disconnect extras in Meta WhatsApp Manager, then try again.',
    )
  }

  if (phones.length === 1) return phones[0]!.id

  throw new Error(
    'Could not determine which phone number was connected. Open Meta WhatsApp Manager and retry.',
  )
}

export type SmbAppDataSyncType = 'smb_app_state_sync' | 'history'

export interface InitiateSmbAppDataSyncArgs {
  phoneNumberId: string
  accessToken: string
  syncType: SmbAppDataSyncType
}

/**
 * Kick off WhatsApp Business app contact or history sync after coexistence
 * onboarding. Meta delivers results via smb_app_state_sync / history webhooks.
 */
export async function initiateSmbAppDataSync(
  args: InitiateSmbAppDataSyncArgs,
): Promise<{ request_id?: string }> {
  const { phoneNumberId, accessToken, syncType } = args
  const url = `${META_API_BASE}/${phoneNumberId}/smb_app_data`
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      sync_type: syncType,
    }),
  })
  if (!response.ok) {
    await throwMetaError(response, `Meta API error: ${response.status}`)
  }
  return response.json()
}

// ============================================================
// Cloud API registration (subscription for inbound webhooks)
// ============================================================
//
// Saving a phone_number_id + access_token to whatsapp_config is NOT
// enough to receive inbound events from Meta. Two extra calls are
// required:
//
//   POST /{phone_number_id}/register
//     Subscribes the number for THIS app's webhook. Requires a
//     6-digit 2FA PIN the user previously set in Meta WhatsApp
//     Manager → Two-step verification. Without /register, inbound
//     events are routed to whichever app last claimed the number
//     (often the one that did Embedded Signup) — so a second user
//     adding a second number under the same WABA silently loses
//     every inbound message.
//
//   POST /{waba_id}/subscribed_apps
//     Subscribes the WABA itself to this app. Required exactly
//     once per WABA, but idempotent so calling on every save is
//     safe and cheap.
//
// Both calls are no-ops when already done — Meta returns success +
// the helpers below treat that as success.

export interface RegisterPhoneNumberArgs {
  phoneNumberId: string
  accessToken: string
  /**
   * 6-digit PIN the user set in Meta WhatsApp Manager →
   * Two-step verification. If 2FA is not enabled on the number,
   * Meta rejects /register with a clear error and the user is
   * pointed at the right setting in the UI.
   */
  pin: string
}

export interface RegisterPhoneNumberResult {
  success: boolean
  /**
   * True when Meta indicated the number was already registered to
   * THIS app — same outcome as a fresh registration from the
   * caller's POV, surfaced separately for logging clarity.
   */
  alreadyRegistered: boolean
}

/**
 * Register a phone number for inbound webhook events.
 *
 * Errors that should be surfaced verbatim to the user:
 *   * Missing / wrong PIN  → "Two-step verification PIN required..."
 *   * No 2FA enabled       → "Two-factor authentication is not on..."
 *   * Number on other app  → "Number is registered to another app..."
 */
export async function registerPhoneNumber(
  args: RegisterPhoneNumberArgs
): Promise<RegisterPhoneNumberResult> {
  const { phoneNumberId, accessToken, pin } = args
  const url = `${META_API_BASE}/${phoneNumberId}/register`
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify({ messaging_product: 'whatsapp', pin }),
  })

  if (response.ok) {
    return { success: true, alreadyRegistered: false }
  }

  // Meta returns an error envelope with a code. Code 133005 + the
  // text "already registered" appears when the number is already
  // subscribed to this app — that's success from the caller's
  // perspective, surface it as such.
  let data: { error?: { message?: string; code?: number; error_subcode?: number } } = {}
  try {
    data = await response.json()
  } catch {
    /* keep empty */
  }
  const message = data.error?.message ?? `Meta API error: ${response.status}`
  if (/already.*registered/i.test(message)) {
    return { success: true, alreadyRegistered: true }
  }
  throw new Error(message)
}

export interface SubscribeWabaToAppArgs {
  wabaId: string
  accessToken: string
}

/**
 * Subscribe the WABA to this Meta app's webhook. Idempotent — Meta
 * returns success even when the subscription already exists.
 */
export async function subscribeWabaToApp(
  args: SubscribeWabaToAppArgs
): Promise<void> {
  const { wabaId, accessToken } = args
  const url = `${META_API_BASE}/${wabaId}/subscribed_apps`
  const response = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}` },
  })
  if (!response.ok) {
    await throwMetaError(response, `Meta API error: ${response.status}`)
  }
}

export interface GetSubscribedAppsArgs {
  wabaId: string
  accessToken: string
}

export interface SubscribedApp {
  whatsapp_business_api_data?: {
    id?: string
    name?: string
    link?: string
  }
}

/**
 * Diagnostic — fetch the list of apps currently subscribed to this
 * WABA. The UI uses this to confirm OUR app is in the list when
 * the user clicks Verify Registration.
 */
export async function getSubscribedApps(
  args: GetSubscribedAppsArgs
): Promise<SubscribedApp[]> {
  const { wabaId, accessToken } = args
  const url = `${META_API_BASE}/${wabaId}/subscribed_apps`
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${accessToken}` },
  })
  if (!response.ok) {
    await throwMetaError(response, `Meta API error: ${response.status}`)
  }
  const data = (await response.json()) as { data?: SubscribedApp[] }
  return data.data ?? []
}

// ============================================================
// Sending
// ============================================================

export interface SendTextMessageArgs {
  phoneNumberId: string
  accessToken: string
  to: string
  text: string
  /** Meta's message_id of the message being replied to. Adds a `context` field
   *  so WhatsApp renders the new message as a reply with a quote preview. */
  category?: 'utility'
  contextMessageId?: string
}

/**
 * Send a free-form WhatsApp text message.
 * Only works inside the 24-hour customer service window.
 */
export async function sendTextMessage(
  args: SendTextMessageArgs
): Promise<MetaSendResult> {
  const { phoneNumberId, accessToken, to, text, contextMessageId, category } = args
  if (category && (!text.trim() || text.length > 1024)) throw new Error('Direct Send requires 1–1024 characters of utility text')
  const url = `${META_API_BASE}/${phoneNumberId}/messages`
  const body: Record<string, unknown> = {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to,
    type: 'text',
    text: { body: text },
    ...(category ? { category } : {}),
  }
  if (contextMessageId) {
    body.context = { message_id: contextMessageId }
  }
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify(body),
  })
  if (!response.ok) {
    await throwMetaError(response, `Meta API error: ${response.status}`)
  }
  const data = await response.json()
  return { messageId: data.messages[0].id }
}

export type MediaKind = 'image' | 'video' | 'document' | 'audio'

export interface SendMediaMessageArgs {
  phoneNumberId: string
  accessToken: string
  to: string
  kind: MediaKind
  /** Public URL Meta fetches at send time. */
  link: string
  /** Optional caption — Meta caps at 1024 chars. Documents + images + videos accept it; audio does NOT. */
  caption?: string
  /** Document-only. Shown in the recipient's chat as the file name. Ignored for image/video/audio. */
  filename?: string
  contextMessageId?: string
}

/**
 * Send an image, video, document, or audio (voice note) via a public URL.
 *
 * Used by the Flows engine's `send_media` node and the inbox composer's
 * agent-initiated media sends. Mirrors `sendTextMessage` — single fetch,
 * throws on non-2xx, returns Meta's message id.
 *
 * Audio is special-cased: Meta rejects `caption` and `filename` on audio
 * messages, so we send `{ link }` only. WhatsApp auto-renders an
 * OGG/Opus file as a playable voice note (waveform) rather than a file
 * attachment.
 */
export async function sendMediaMessage(
  args: SendMediaMessageArgs,
): Promise<MetaSendResult> {
  const { phoneNumberId, accessToken, to, kind, link, caption, filename, contextMessageId } = args
  if (!link) throw new Error('sendMediaMessage requires a link.')
  const url = `${META_API_BASE}/${phoneNumberId}/messages`

  // Audio accepts neither caption nor filename per Meta's spec — adding
  // either yields a 400. image/video/document accept a caption; only
  // document accepts a filename.
  const media: Record<string, unknown> = { link }
  if (caption && kind !== 'audio') media.caption = caption
  if (kind === 'document' && filename) media.filename = filename

  const body: Record<string, unknown> = {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to,
    type: kind,
    [kind]: media,
  }
  if (contextMessageId) body.context = { message_id: contextMessageId }

  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify(body),
  })
  if (!response.ok) {
    await throwMetaError(response, `Meta API error: ${response.status}`)
  }
  const data = await response.json()
  return { messageId: data.messages[0].id }
}

import type { MessageTemplate } from '@/types'
import {
  buildSendComponents,
  type SendTimeParams,
} from './template-send-builder'

export interface SendTemplateMessageArgs {
  phoneNumberId: string
  accessToken: string
  to: string
  templateName: string
  language?: string
  /**
   * Legacy body-only params. Kept for backward compat with callers
   * that haven't migrated to the structured `template` + `messageParams`
   * pair below. New callers should pass `template` so media headers
   * and URL buttons land on the send.
   */
  params?: string[]
  /**
   * The template row from message_templates. When provided, the helper
   * builds the full components array (header + body + buttons) via
   * buildSendComponents — that's the only way image/video/document
   * headers and URL-with-variable buttons actually reach the recipient.
   */
  template?: MessageTemplate
  /**
   * Structured per-send values. Body variables go in `body`; header
   * text variables in `headerText`; media overrides in
   * `headerMediaUrl` / `headerMediaId`; URL/COPY_CODE button values
   * in `buttonParams` keyed by index.
   */
  messageParams?: SendTimeParams
  /** Meta's message_id of the message being replied to. */
  contextMessageId?: string
}

/**
 * Send a pre-approved WhatsApp message template. Required outside
 * the 24-hour window and for any first-touch messaging.
 *
 * Caller paths:
 *   - Legacy: pass `params: string[]` (body only). Same behaviour as
 *     before this helper learned about media + buttons.
 *   - Structured: pass `template` (and optionally `messageParams`).
 *     The full components array is built from the row so media
 *     headers + URL buttons land correctly.
 */
export function buildTemplateMessagePayload(
  args: SendTemplateMessageArgs
): Record<string, unknown> {
  const {
    to,
    templateName,
    language = 'en_US',
    params,
    template,
    messageParams,
    contextMessageId,
  } = args

  const templatePayload: Record<string, unknown> = {
    name: templateName,
    language: { code: language },
  }

  if (template) {
    const components = buildSendComponents(template, {
      // Legacy callers pass body values in `params`; fold them into
      // `messageParams.body` so the new path covers them too.
      body: messageParams?.body ?? params,
      headerText: messageParams?.headerText,
      headerMediaUrl: messageParams?.headerMediaUrl,
      headerMediaId: messageParams?.headerMediaId,
      // Without this, a mapped-but-empty header variable silently falls
      // back to the template's approval sample image.
      headerMediaRequired: messageParams?.headerMediaRequired,
      buttonParams: messageParams?.buttonParams,
      defaultUrlButtonSuffix: messageParams?.defaultUrlButtonSuffix,
    })
    if (components.length > 0) {
      templatePayload.components = components
    }
  } else if (params && params.length > 0) {
    // Legacy body-only path — no template row available.
    templatePayload.components = [
      {
        type: 'body',
        parameters: params.map((p) => ({ type: 'text', text: String(p) })),
      },
    ]
  }

  const body: Record<string, unknown> = {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to,
    type: 'template',
    template: templatePayload,
  }
  if (contextMessageId) {
    body.context = { message_id: contextMessageId }
  }

  return body
}

export async function sendTemplateMessage(args: SendTemplateMessageArgs): Promise<MetaSendResult> {
  const { phoneNumberId, accessToken } = args
  const url = `${META_API_BASE}/${phoneNumberId}/messages`
  const body = buildTemplateMessagePayload(args)

  const startedAt = new Date().toISOString()
  const started = performance.now()
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify(body),
  })
  if (!response.ok) {
    await throwMetaError(response, `Meta API error: ${response.status}`)
  }
  const data = await response.json()
  return { messageId: data.messages[0].id, deliveryTiming: {
    started_at: startedAt, accepted_at: new Date().toISOString(), duration_ms: Math.round(performance.now() - started),
    message_status: typeof data.messages[0].message_status === 'string' ? data.messages[0].message_status : null,
  } }
}

// ============================================================
// Resumable Upload (media handles for template headers)
// ============================================================
//
// Creating a message template with a media HEADER (image/video/
// document) requires an `example.header_handle` — Meta does NOT accept
// a plain public URL at creation time. The handle comes from the
// two-step Resumable Upload API, which is keyed on the Meta APP id (not
// the phone number / WABA):
//
//   1. POST /{app_id}/uploads?file_name&file_length&file_type&access_token
//        → { id: "upload:<session>" }
//   2. POST /{id}  (Authorization: OAuth <token>, file_offset: 0, raw bytes)
//        → { h: "<handle>" }
//
// See https://developers.facebook.com/docs/graph-api/guides/upload

export interface UploadResumableMediaArgs {
  /** Meta App id (env META_APP_ID) — resumable upload is app-scoped. */
  appId: string
  accessToken: string
  fileName: string
  mimeType: string
  bytes: Uint8Array
}

/**
 * Upload a file via the Resumable Upload API and return the media
 * handle to use as `example.header_handle` when creating/editing a
 * template with a media header.
 */
export async function uploadResumableMedia(
  args: UploadResumableMediaArgs,
): Promise<{ handle: string }> {
  const { appId, accessToken, fileName, mimeType, bytes } = args

  // Step 1 — open an upload session.
  const startParams = new URLSearchParams({
    file_name: fileName,
    file_length: String(bytes.byteLength),
    file_type: mimeType,
    access_token: accessToken,
  })
  const startRes = await fetch(
    `${META_API_BASE}/${appId}/uploads?${startParams.toString()}`,
    { method: 'POST' },
  )
  if (!startRes.ok) {
    await throwMetaError(startRes, `Resumable upload start failed: ${startRes.status}`)
  }
  const startData = (await startRes.json()) as { id?: string }
  if (!startData.id) {
    throw new Error('Resumable upload did not return a session id.')
  }

  // Step 2 — upload the bytes. Note the `OAuth` auth scheme (not Bearer)
  // and the file_offset header, both required by this endpoint.
  const uploadRes = await fetch(`${META_API_BASE}/${startData.id}`, {
    method: 'POST',
    headers: {
      Authorization: `OAuth ${accessToken}`,
      file_offset: '0',
    },
    // Uint8Array is a valid BodyInit at runtime; cast around the
    // lib.dom ArrayBufferLike-vs-ArrayBuffer generic mismatch.
    body: bytes as unknown as BodyInit,
  })
  if (!uploadRes.ok) {
    await throwMetaError(uploadRes, `Resumable upload failed: ${uploadRes.status}`)
  }
  const uploadData = (await uploadRes.json()) as { h?: string }
  if (!uploadData.h) {
    throw new Error('Resumable upload did not return a file handle.')
  }
  return { handle: uploadData.h }
}

// ============================================================
// Template submission (Business Management API)
// ============================================================

import type { MetaTemplateSubmitPayload } from './template-components'

export interface SubmitMessageTemplateArgs {
  wabaId: string
  accessToken: string
  payload: MetaTemplateSubmitPayload
}

export interface SubmitMessageTemplateResult {
  id: string
  status: string
  category?: string
}

/**
 * Submit a message template to Meta for approval.
 *
 * Returns Meta's assigned template id + initial status (typically
 * PENDING). Caller persists `id` as `meta_template_id` so the
 * upcoming edit/delete flows can scope to this exact template (and
 * language variant) via `hsm_id`, rather than nuking every variant
 * with the same name.
 *
 * 429s from Meta (rate limit: 100 creates/hour/WABA) surface as a
 * regular `Error('Meta API error: 429')`. The route handler
 * distinguishes 429 and shows a more actionable toast.
 */
export async function submitMessageTemplate(
  args: SubmitMessageTemplateArgs
): Promise<SubmitMessageTemplateResult> {
  const { wabaId, accessToken, payload } = args
  const url = `${META_API_BASE}/${wabaId}/message_templates`
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify(payload),
  })
  if (!response.ok) {
    await throwMetaError(response, `Meta API error: ${response.status}`)
  }
  const data = await response.json()
  if (!data?.id) {
    throw new Error('Meta accepted the template but returned no id.')
  }
  return {
    id: String(data.id),
    status: typeof data.status === 'string' ? data.status : 'PENDING',
    category: typeof data.category === 'string' ? data.category : undefined,
  }
}

export interface EditMessageTemplateArgs {
  /** Meta's template id (stored locally as `meta_template_id`). */
  metaTemplateId: string
  accessToken: string
  /** Send the full components array — Meta replaces, not patches. */
  components: MetaTemplateSubmitPayload['components']
  /** Optional — only certain category transitions are allowed by Meta. */
  category?: MetaTemplateSubmitPayload['category']
}

export interface EditMessageTemplateResult {
  success: boolean
}

/**
 * Edit an existing (APPROVED or REJECTED) message template.
 *
 * Meta caps edits at 10 per 30 days (and 1 per 24h for APPROVED
 * templates). Every edit re-triggers review, so the status flips
 * back to PENDING until Meta approves the new components.
 *
 * Note: PENDING / DISABLED / IN_APPEAL templates cannot be edited
 * — the route handler enforces that before calling here.
 */
export async function editMessageTemplate(
  args: EditMessageTemplateArgs
): Promise<EditMessageTemplateResult> {
  const { metaTemplateId, accessToken, components, category } = args
  const body: Record<string, unknown> = { components }
  if (category) body.category = category
  const response = await fetch(`${META_API_BASE}/${metaTemplateId}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify(body),
  })
  if (!response.ok) {
    await throwMetaError(response, `Meta API error: ${response.status}`)
  }
  const data = await response.json().catch(() => ({}))
  return { success: data?.success !== false }
}

export interface DeleteMessageTemplateArgs {
  wabaId: string
  accessToken: string
  name: string
  /**
   * Without `hsm_id`, Meta deletes EVERY language variant of the
   * template with this `name`. Pass the row's `meta_template_id`
   * to scope to a single variant.
   */
  metaTemplateId?: string
}

/**
 * Delete a message template on Meta. Pass `metaTemplateId` to scope
 * to a single language variant — otherwise Meta nukes every variant
 * sharing the same `name`.
 */
export async function deleteMessageTemplate(
  args: DeleteMessageTemplateArgs
): Promise<void> {
  const { wabaId, accessToken, name, metaTemplateId } = args
  const params = new URLSearchParams({ name })
  if (metaTemplateId) params.set('hsm_id', metaTemplateId)
  const url = `${META_API_BASE}/${wabaId}/message_templates?${params.toString()}`
  const response = await fetch(url, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${accessToken}` },
  })
  // Treat a 404 as a no-op — the template is already gone on Meta's
  // side, and we still want the local row removed.
  if (response.status === 404) return
  if (!response.ok) {
    await throwMetaError(response, `Meta API error: ${response.status}`)
  }
}

// ============================================================
// Reactions
// ============================================================

export interface SendReactionMessageArgs {
  phoneNumberId: string
  accessToken: string
  to: string
  /** Meta's message_id of the message being reacted to. */
  targetMessageId: string
  /** Single emoji, or empty string to remove an existing reaction. */
  emoji: string
}

/**
 * Send a reaction (or removal) to a previously-exchanged message.
 * Empty `emoji` removes the reaction per Meta's spec.
 */
export async function sendReactionMessage(
  args: SendReactionMessageArgs
): Promise<MetaSendResult> {
  const { phoneNumberId, accessToken, to, targetMessageId, emoji } = args
  const url = `${META_API_BASE}/${phoneNumberId}/messages`
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to,
      type: 'reaction',
      reaction: { message_id: targetMessageId, emoji },
    }),
  })
  if (!response.ok) {
    await throwMetaError(response, `Meta API error: ${response.status}`)
  }
  const data = await response.json()
  return { messageId: data.messages[0].id }
}

// ============================================================
// Interactive (button replies + list messages)
// ============================================================
//
// Meta's two flavours of interactive message — used by the Flows
// engine to drive scripted chatbot menus. Caller passes plain
// JS values; helpers shape the Meta payload and enforce Meta's
// limits BEFORE the network call so the failure mode is a
// developer-facing error rather than a customer-facing one.

/**
 * Meta limits for interactive messages, hard-coded so violations
 * fail at build/save time rather than as a 400 from the Meta API
 * mid-conversation. See:
 *   https://developers.facebook.com/docs/whatsapp/cloud-api/messages/interactive-reply-buttons-messages
 *   https://developers.facebook.com/docs/whatsapp/cloud-api/messages/interactive-list-messages
 */
export const INTERACTIVE_LIMITS = {
  maxButtons: 3,
  buttonTitleMaxLength: 20,
  maxListSections: 10,
  maxListRowsTotal: 10,
  listRowTitleMaxLength: 24,
  listRowDescriptionMaxLength: 72,
  bodyMaxLength: 1024,
  footerMaxLength: 60,
  headerTextMaxLength: 60,
} as const

export interface InteractiveButton {
  /** Stable id sent back in the webhook when tapped (≤ 256 chars). */
  id: string
  /** Visible label (≤ 20 chars per Meta). */
  title: string
}

export interface SendInteractiveButtonsArgs {
  phoneNumberId: string
  accessToken: string
  to: string
  /** The body text — what the customer reads above the buttons. */
  bodyText: string
  /** Optional plain-text header (≤ 60 chars). */
  headerText?: string
  /** Optional grey footer line under the buttons (≤ 60 chars). */
  footerText?: string
  /** 1–3 buttons. Validated against Meta's limits before sending. */
  buttons: InteractiveButton[]
  /** Meta's message_id of the message being replied to (quote preview). */
  contextMessageId?: string
}

/**
 * Send an interactive message with up to 3 inline reply buttons. The
 * customer taps one and Meta delivers a webhook with
 * `messages[0].interactive.button_reply.id` set to the matching button.id.
 *
 * Validation throws BEFORE the network call so misconfigured flows
 * fail at save time, not during a live conversation.
 */
export async function sendInteractiveButtons(
  args: SendInteractiveButtonsArgs
): Promise<MetaSendResult> {
  const {
    phoneNumberId, accessToken, to,
    bodyText, headerText, footerText, buttons, contextMessageId,
  } = args
  validateInteractiveBody(bodyText)
  validateInteractiveHeaderFooter(headerText, footerText)
  if (buttons.length < 1 || buttons.length > INTERACTIVE_LIMITS.maxButtons) {
    throw new Error(
      `Interactive button message requires 1-${INTERACTIVE_LIMITS.maxButtons} buttons (got ${buttons.length}).`
    )
  }
  const seenButtonIds = new Set<string>()
  for (const btn of buttons) {
    if (!btn.id) throw new Error('Interactive button missing id.')
    // Duplicate button ids make the tapped-button webhook ambiguous —
    // Meta rejects them, and the pre-flight validator (interactive.ts)
    // rejects them too, so guard here to keep the two paths in step.
    if (seenButtonIds.has(btn.id)) {
      throw new Error(`Interactive message has duplicate button id "${btn.id}".`)
    }
    seenButtonIds.add(btn.id)
    if (!btn.title) throw new Error(`Interactive button "${btn.id}" missing title.`)
    if (btn.title.length > INTERACTIVE_LIMITS.buttonTitleMaxLength) {
      throw new Error(
        `Interactive button title "${btn.title}" exceeds ${INTERACTIVE_LIMITS.buttonTitleMaxLength} chars.`
      )
    }
  }

  const interactive: Record<string, unknown> = {
    type: 'button',
    body: { text: bodyText },
    action: {
      buttons: buttons.map((b) => ({
        type: 'reply',
        reply: { id: b.id, title: b.title },
      })),
    },
  }
  if (headerText) interactive.header = { type: 'text', text: headerText }
  if (footerText) interactive.footer = { text: footerText }

  const body: Record<string, unknown> = {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to,
    type: 'interactive',
    interactive,
  }
  if (contextMessageId) body.context = { message_id: contextMessageId }

  const url = `${META_API_BASE}/${phoneNumberId}/messages`
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify(body),
  })
  if (!response.ok) {
    await throwMetaError(response, `Meta API error: ${response.status}`)
  }
  const data = await response.json()
  return { messageId: data.messages[0].id }
}

export interface InteractiveListRow {
  /** Stable id sent back in the webhook when tapped (≤ 200 chars). */
  id: string
  /** Visible row title (≤ 24 chars per Meta). */
  title: string
  /** Optional secondary line shown under the title (≤ 72 chars). */
  description?: string
}

export interface InteractiveListSection {
  /** Optional section header shown above its rows. */
  title?: string
  rows: InteractiveListRow[]
}

export interface SendInteractiveListArgs {
  phoneNumberId: string
  accessToken: string
  to: string
  bodyText: string
  /** Label of the tap-to-expand button on the message bubble. */
  buttonLabel: string
  headerText?: string
  footerText?: string
  /**
   * 1–10 rows TOTAL across all sections. Meta caps the *total*, not
   * per-section. Validation enforces this before send.
   */
  sections: InteractiveListSection[]
  contextMessageId?: string
}

/**
 * Send an interactive message with a tap-to-expand list of selectable
 * rows. Use when there are more options than the 3-button limit allows.
 * Webhook arrives with `messages[0].interactive.list_reply.id` set to
 * the matching row.id.
 */
export async function sendInteractiveList(
  args: SendInteractiveListArgs
): Promise<MetaSendResult> {
  const {
    phoneNumberId, accessToken, to,
    bodyText, buttonLabel, headerText, footerText, sections, contextMessageId,
  } = args
  validateInteractiveBody(bodyText)
  validateInteractiveHeaderFooter(headerText, footerText)
  if (!buttonLabel) throw new Error('Interactive list requires a buttonLabel.')
  if (buttonLabel.length > INTERACTIVE_LIMITS.buttonTitleMaxLength) {
    throw new Error(
      `Interactive list buttonLabel "${buttonLabel}" exceeds ${INTERACTIVE_LIMITS.buttonTitleMaxLength} chars.`
    )
  }
  if (sections.length < 1 || sections.length > INTERACTIVE_LIMITS.maxListSections) {
    throw new Error(
      `Interactive list requires 1-${INTERACTIVE_LIMITS.maxListSections} sections (got ${sections.length}).`
    )
  }
  const totalRows = sections.reduce((sum, s) => sum + s.rows.length, 0)
  if (totalRows < 1 || totalRows > INTERACTIVE_LIMITS.maxListRowsTotal) {
    throw new Error(
      `Interactive list requires 1-${INTERACTIVE_LIMITS.maxListRowsTotal} rows total across all sections (got ${totalRows}).`
    )
  }
  const seenIds = new Set<string>()
  for (const section of sections) {
    for (const row of section.rows) {
      if (!row.id) throw new Error('Interactive list row missing id.')
      if (seenIds.has(row.id)) {
        throw new Error(`Interactive list has duplicate row id "${row.id}".`)
      }
      seenIds.add(row.id)
      if (!row.title) throw new Error(`Interactive list row "${row.id}" missing title.`)
      if (row.title.length > INTERACTIVE_LIMITS.listRowTitleMaxLength) {
        throw new Error(
          `Interactive list row title "${row.title}" exceeds ${INTERACTIVE_LIMITS.listRowTitleMaxLength} chars.`
        )
      }
      if (
        row.description &&
        row.description.length > INTERACTIVE_LIMITS.listRowDescriptionMaxLength
      ) {
        throw new Error(
          `Interactive list row description for "${row.id}" exceeds ${INTERACTIVE_LIMITS.listRowDescriptionMaxLength} chars.`
        )
      }
    }
  }

  const interactive: Record<string, unknown> = {
    type: 'list',
    body: { text: bodyText },
    action: {
      button: buttonLabel,
      sections: sections.map((s) => ({
        ...(s.title ? { title: s.title } : {}),
        rows: s.rows.map((r) => ({
          id: r.id,
          title: r.title,
          ...(r.description ? { description: r.description } : {}),
        })),
      })),
    },
  }
  if (headerText) interactive.header = { type: 'text', text: headerText }
  if (footerText) interactive.footer = { text: footerText }

  const body: Record<string, unknown> = {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to,
    type: 'interactive',
    interactive,
  }
  if (contextMessageId) body.context = { message_id: contextMessageId }

  const url = `${META_API_BASE}/${phoneNumberId}/messages`
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify(body),
  })
  if (!response.ok) {
    await throwMetaError(response, `Meta API error: ${response.status}`)
  }
  const data = await response.json()
  return { messageId: data.messages[0].id }
}

/** Sends an already-built `interactive` object (catalog messages). */
export async function sendInteractivePayload(args: {
  phoneNumberId: string
  accessToken: string
  to: string
  interactive: Record<string, unknown>
}): Promise<MetaSendResult> {
  const response = await fetch(`${META_API_BASE}/${args.phoneNumberId}/messages`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${args.accessToken}`,
    },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: args.to,
      type: 'interactive',
      interactive: args.interactive,
    }),
  })
  if (!response.ok) {
    await throwMetaError(response, `Meta API error: ${response.status}`)
  }
  const data = await response.json()
  return { messageId: data.messages[0].id }
}

function validateInteractiveBody(bodyText: string): void {
  if (!bodyText) throw new Error('Interactive message requires bodyText.')
  if (bodyText.length > INTERACTIVE_LIMITS.bodyMaxLength) {
    throw new Error(
      `Interactive bodyText exceeds ${INTERACTIVE_LIMITS.bodyMaxLength} chars.`
    )
  }
}

function validateInteractiveHeaderFooter(
  headerText: string | undefined,
  footerText: string | undefined,
): void {
  if (headerText && headerText.length > INTERACTIVE_LIMITS.headerTextMaxLength) {
    throw new Error(
      `Interactive headerText exceeds ${INTERACTIVE_LIMITS.headerTextMaxLength} chars.`
    )
  }
  if (footerText && footerText.length > INTERACTIVE_LIMITS.footerMaxLength) {
    throw new Error(
      `Interactive footerText exceeds ${INTERACTIVE_LIMITS.footerMaxLength} chars.`
    )
  }
}

// ============================================================
// CTA URL interactive (external link button)
// ============================================================

export interface SendInteractiveCtaUrlArgs {
  phoneNumberId: string
  accessToken: string
  to: string
  bodyText: string
  /** Visible CTA label (≤ 20 chars per Meta). */
  buttonLabel: string
  /** HTTPS destination opened when the customer taps the button. */
  url: string
  headerImageUrl?: string
  headerText?: string
  footerText?: string
  contextMessageId?: string
}

/**
 * Send an interactive message with a single URL button (cta_url).
 * Used for Sell on WhatsApp product cards linking to Shopify checkout.
 */
export async function sendInteractiveCtaUrl(
  args: SendInteractiveCtaUrlArgs,
): Promise<MetaSendResult> {
  const {
    phoneNumberId,
    accessToken,
    to,
    bodyText,
    buttonLabel,
    url,
    headerImageUrl,
    headerText,
    footerText,
    contextMessageId,
  } = args

  validateInteractiveBody(bodyText)
  validateInteractiveHeaderFooter(headerText, footerText)

  if (!buttonLabel.trim()) {
    throw new Error('Interactive CTA URL message requires a buttonLabel.')
  }
  if (buttonLabel.length > INTERACTIVE_LIMITS.buttonTitleMaxLength) {
    throw new Error(
      `Interactive CTA buttonLabel "${buttonLabel}" exceeds ${INTERACTIVE_LIMITS.buttonTitleMaxLength} chars.`,
    )
  }

  const trimmedUrl = url.trim()
  if (!trimmedUrl.startsWith('https://')) {
    throw new Error('Interactive CTA URL must be an https:// link.')
  }

  const interactive: Record<string, unknown> = {
    type: 'cta_url',
    body: { text: bodyText },
    action: {
      name: 'cta_url',
      parameters: {
        display_text: buttonLabel,
        url: trimmedUrl,
      },
    },
  }

  if (headerImageUrl?.trim()) {
    interactive.header = {
      type: 'image',
      image: { link: headerImageUrl.trim() },
    }
  } else if (headerText?.trim()) {
    if (headerText.length > INTERACTIVE_LIMITS.headerTextMaxLength) {
      throw new Error(
        `Interactive headerText exceeds ${INTERACTIVE_LIMITS.headerTextMaxLength} chars.`,
      )
    }
    interactive.header = { type: 'text', text: headerText.trim() }
  }

  if (footerText) interactive.footer = { text: footerText }

  const body: Record<string, unknown> = {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to,
    type: 'interactive',
    interactive,
  }
  if (contextMessageId) body.context = { message_id: contextMessageId }

  const response = await fetch(`${META_API_BASE}/${phoneNumberId}/messages`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify(body),
  })
  if (!response.ok) {
    await throwMetaError(response, `Meta API error: ${response.status}`)
  }
  const data = await response.json()
  return { messageId: data.messages[0].id }
}

// ============================================================
// Media carousel interactive (2–10 swipeable product cards)
// ============================================================

export interface MediaCarouselCard {
  /** Unique index per card, 0–9. */
  cardIndex: number
  imageUrl: string
  /** Optional per-card body. If one card has body text, all must. */
  bodyText: string
  buttonLabel: string
  url: string
}

export interface SendInteractiveMediaCarouselArgs {
  phoneNumberId: string
  accessToken: string
  to: string
  bodyText: string
  cards: MediaCarouselCard[]
  contextMessageId?: string
}

/**
 * Send a horizontally scrollable media carousel (2–10 cards). Each card
 * shows an image header, optional body text, and a CTA URL button.
 * @see https://developers.facebook.com/docs/whatsapp/cloud-api/messages/interactive-media-carousel-messages
 */
export async function sendInteractiveMediaCarousel(
  args: SendInteractiveMediaCarouselArgs,
): Promise<MetaSendResult> {
  const {
    phoneNumberId,
    accessToken,
    to,
    bodyText,
    cards,
    contextMessageId,
  } = args

  validateInteractiveBody(bodyText)

  if (cards.length < 2 || cards.length > 10) {
    throw new Error('Media carousel requires between 2 and 10 cards.')
  }

  const indices = new Set<number>()
  const payloadCards = cards.map((card) => {
    if (indices.has(card.cardIndex)) {
      throw new Error(`Duplicate carousel card_index: ${card.cardIndex}`)
    }
    indices.add(card.cardIndex)

    const imageUrl = card.imageUrl.trim()
    if (!imageUrl.startsWith('https://')) {
      throw new Error('Carousel card imageUrl must be an https:// link.')
    }

    const label = card.buttonLabel.trim()
    if (!label || label.length > INTERACTIVE_LIMITS.buttonTitleMaxLength) {
      throw new Error(
        `Carousel card buttonLabel must be 1–${INTERACTIVE_LIMITS.buttonTitleMaxLength} chars.`,
      )
    }

    const url = card.url.trim()
    if (!url.startsWith('https://')) {
      throw new Error('Carousel card url must be an https:// link.')
    }

    const cardBody = card.bodyText.trim()
    if (!cardBody) {
      throw new Error('All carousel cards must include body text.')
    }
    if (cardBody.length > INTERACTIVE_LIMITS.bodyMaxLength) {
      throw new Error(
        `Carousel card body exceeds ${INTERACTIVE_LIMITS.bodyMaxLength} chars.`,
      )
    }

    return {
      card_index: card.cardIndex,
      type: 'cta_url',
      header: {
        type: 'image',
        image: { link: imageUrl },
      },
      body: { text: cardBody },
      action: {
        name: 'cta_url',
        parameters: {
          display_text: label,
          url,
        },
      },
    }
  })

  const interactive: Record<string, unknown> = {
    type: 'carousel',
    body: { text: bodyText },
    action: { cards: payloadCards },
  }

  const body: Record<string, unknown> = {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to,
    type: 'interactive',
    interactive,
  }
  if (contextMessageId) body.context = { message_id: contextMessageId }

  const response = await fetch(`${META_API_BASE}/${phoneNumberId}/messages`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify(body),
  })
  if (!response.ok) {
    try {
      await throwMetaError(response, `Meta API error: ${response.status}`)
    } catch (err) {
      throw new MetaCarouselRejectedError(err instanceof Error ? err.message : 'Meta rejected carousel', response.status)
    }
  }
  const data = await response.json()
  return { messageId: data.messages[0].id }
}

// ============================================================
// Address Messages (India + Singapore)
// ============================================================
//
// Interactive subtype that opens Meta's native address form.
// Reply arrives as interactive.type = nfm_reply (see
// src/lib/whatsapp/address-message.ts). Only available when both the
// business and the recipient are in IN or SG.

import type {
  AddressMessageCountry,
  AddressMessageValues,
  AddressSavedAddress,
} from './address-message'

export type { AddressMessageCountry, AddressMessageValues, AddressSavedAddress }

export interface SendAddressMessageArgs {
  phoneNumberId: string
  accessToken: string
  to: string
  bodyText: string
  /** Mandatory — drives which address fields Meta shows. */
  country: AddressMessageCountry
  headerText?: string
  footerText?: string
  /** Prefill values shown in the form. */
  values?: AddressMessageValues
  /** Previously saved addresses the customer can pick from. */
  savedAddresses?: AddressSavedAddress[]
  /** Field → error message; prevents submit until fixed. */
  validationErrors?: Partial<Record<keyof AddressMessageValues, string>>
  contextMessageId?: string
}

/**
 * Send a WhatsApp Address Message (interactive address form).
 *
 * Country must be `IN` or `SG`. Meta rejects the send when the
 * recipient's phone country code does not match.
 */
export async function sendAddressMessage(
  args: SendAddressMessageArgs,
): Promise<MetaSendResult> {
  const {
    phoneNumberId,
    accessToken,
    to,
    bodyText,
    country,
    headerText,
    footerText,
    values,
    savedAddresses,
    validationErrors,
    contextMessageId,
  } = args

  validateInteractiveBody(bodyText)
  validateInteractiveHeaderFooter(headerText, footerText)
  if (country !== 'IN' && country !== 'SG') {
    throw new Error(
      `Address message country must be "IN" or "SG" (got "${String(country)}").`,
    )
  }

  const parameters: Record<string, unknown> = { country }
  if (values && Object.keys(values).length > 0) parameters.values = values
  if (savedAddresses && savedAddresses.length > 0) {
    parameters.saved_addresses = savedAddresses.map((a) => ({
      id: a.id,
      value: a.value,
    }))
  }
  if (validationErrors && Object.keys(validationErrors).length > 0) {
    parameters.validation_errors = validationErrors
  }

  const interactive: Record<string, unknown> = {
    type: 'address_message',
    body: { text: bodyText },
    action: {
      name: 'address_message',
      parameters,
    },
  }
  if (headerText) interactive.header = { type: 'text', text: headerText }
  if (footerText) interactive.footer = { text: footerText }

  const body: Record<string, unknown> = {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to,
    type: 'interactive',
    interactive,
  }
  if (contextMessageId) body.context = { message_id: contextMessageId }

  const url = `${META_API_BASE}/${phoneNumberId}/messages`
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify(body),
  })
  if (!response.ok) {
    await throwMetaError(response, `Meta API error: ${response.status}`)
  }
  const data = await response.json()
  return { messageId: data.messages[0].id }
}

// ============================================================
// WhatsApp Flows (interactive flow forms)
// ============================================================

export interface SendFlowMessageArgs {
  phoneNumberId: string
  accessToken: string
  to: string
  bodyText: string
  /** Meta-published Flow ID. */
  flowId: string
  /** CTA button label. */
  flowCta: string
  /** Unique token for this send — echoed in the submission webhook. */
  flowToken: string
  flowMessageVersion?: string
  headerText?: string
  footerText?: string
  /** First screen when using navigate action. */
  flowScreen?: string
  /** Initial screen data. */
  flowData?: Record<string, string>
  /** 'draft' sends an unpublished Flow (testing only). */
  mode?: 'published' | 'draft'
  contextMessageId?: string
}

/**
 * Send a WhatsApp Flow form (interactive type `flow`).
 *
 * Requires a published Flow in Meta Business Manager. Submissions
 * arrive as `interactive.nfm_reply` with `name: "flow"`.
 */
export async function sendFlowMessage(
  args: SendFlowMessageArgs,
): Promise<MetaSendResult> {
  const {
    phoneNumberId,
    accessToken,
    to,
    bodyText,
    flowId,
    flowCta,
    flowToken,
    flowMessageVersion = '3',
    headerText,
    footerText,
    flowScreen,
    flowData,
    mode,
    contextMessageId,
  } = args

  validateInteractiveBody(bodyText)
  validateInteractiveHeaderFooter(headerText, footerText)

  if (!flowId.trim()) {
    throw new Error('Flow message requires a flow_id.')
  }
  if (!flowCta.trim()) {
    throw new Error('Flow message requires a flow_cta button label.')
  }
  if (!flowToken.trim()) {
    throw new Error('Flow message requires a flow_token.')
  }
  // flow_action "navigate" needs the screen to open (Meta rejects the
  // message otherwise); endpoint-driven "data_exchange" Flows aren't supported.
  if (!flowScreen?.trim()) {
    throw new Error('Flow message requires the first screen ID (flow_screen).')
  }

  const parameters: Record<string, unknown> = {
    flow_message_version: flowMessageVersion,
    flow_token: flowToken,
    flow_id: flowId,
    flow_cta: flowCta,
    flow_action: 'navigate',
  }

  parameters.flow_action_payload = {
    screen: flowScreen.trim(),
    ...(flowData && Object.keys(flowData).length > 0 ? { data: flowData } : {}),
  }
  if (mode === 'draft') parameters.mode = 'draft'

  const interactive: Record<string, unknown> = {
    type: 'flow',
    body: { text: bodyText },
    action: {
      name: 'flow',
      parameters,
    },
  }
  if (headerText) interactive.header = { type: 'text', text: headerText }
  if (footerText) interactive.footer = { text: footerText }

  const body: Record<string, unknown> = {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to,
    type: 'interactive',
    interactive,
  }
  if (contextMessageId) body.context = { message_id: contextMessageId }

  const url = `${META_API_BASE}/${phoneNumberId}/messages`
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify(body),
  })
  if (!response.ok) {
    await throwMetaError(response, `Meta API error: ${response.status}`)
  }
  const data = await response.json()
  return { messageId: data.messages[0].id }
}

export interface MetaFlowSummary {
  id: string
  name: string
  /** DRAFT | PUBLISHED | DEPRECATED | BLOCKED | THROTTLED */
  status: string
  categories: string[]
}

/** List the WhatsApp Flows (forms) on a WABA. */
export async function listWabaFlows(args: {
  wabaId: string
  accessToken: string
}): Promise<MetaFlowSummary[]> {
  const out: MetaFlowSummary[] = []
  let next: string | null =
    `${META_API_BASE}/${args.wabaId}/flows?fields=id,name,status,categories&limit=100`
  for (let page = 0; next && page < 10; page++) {
    const response: Response = await fetch(next, {
      headers: { Authorization: `Bearer ${args.accessToken}` },
    })
    if (!response.ok) {
      await throwMetaError(response, `Meta API error: ${response.status}`)
    }
    const data = (await response.json()) as {
      data?: Array<Partial<MetaFlowSummary>>
      paging?: { next?: string }
    }
    for (const f of data.data ?? []) {
      if (!f.id) continue
      out.push({
        id: String(f.id),
        name: String(f.name ?? f.id),
        status: String(f.status ?? 'UNKNOWN'),
        categories: Array.isArray(f.categories) ? f.categories.map(String) : [],
      })
    }
    next = data.paging?.next ?? null
  }
  return out
}

/** Download a Flow's Flow JSON (screens + layout). */
export async function getFlowJson(args: {
  flowId: string
  accessToken: string
}): Promise<unknown> {
  const response = await fetch(`${META_API_BASE}/${args.flowId}/assets`, {
    headers: { Authorization: `Bearer ${args.accessToken}` },
  })
  if (!response.ok) {
    await throwMetaError(response, `Meta API error: ${response.status}`)
  }
  const data = (await response.json()) as {
    data?: Array<{ asset_type?: string; download_url?: string }>
  }
  const asset = data.data?.find((a) => a.asset_type === 'FLOW_JSON')
  if (!asset?.download_url) throw new Error('Flow has no Flow JSON asset.')
  const json = await fetch(asset.download_url)
  if (!json.ok) throw new Error(`Flow JSON download failed: ${json.status}`)
  return json.json()
}

// ============================================================
// Media
// ============================================================

export interface GetMediaUrlArgs {
  mediaId: string
  accessToken: string
}

/**
 * Resolve a media ID to Meta's (short-lived, authenticated) CDN URL
 * plus the MIME type. Step one of the media-proxy flow.
 *
 * `fileSize` is Meta's `file_size` (bytes) and is what lets the
 * inbound mirror (issue #466) reject a file the `chat-media` bucket
 * would refuse WITHOUT downloading it first — a 90 MB document costs
 * nothing to skip here and a full transfer to skip after the fact.
 * Null when Meta omits the field or sends something non-numeric.
 */
export async function getMediaUrl(
  args: GetMediaUrlArgs
): Promise<{ url: string; mimeType: string; fileSize: number | null }> {
  const { mediaId, accessToken } = args
  const response = await fetch(`${META_API_BASE}/${mediaId}`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  })
  if (!response.ok) {
    await throwMetaError(response, `Media fetch failed: ${response.status}`)
  }
  const data = await response.json()
  if (!data.url) throw new Error('Media URL not found in Meta response')
  // Meta documents file_size as a number but has been observed sending
  // it as a numeric string; Number() handles both and NaN-guards junk.
  const size = Number(data.file_size)
  return {
    url: data.url,
    mimeType: data.mime_type || 'application/octet-stream',
    fileSize: Number.isFinite(size) && size >= 0 ? size : null,
  }
}

export interface DownloadMediaArgs {
  downloadUrl: string
  accessToken: string
}

/**
 * Fetch the binary bytes for a media URL obtained from getMediaUrl.
 * Step two of the media-proxy flow.
 */
export async function downloadMedia(
  args: DownloadMediaArgs
): Promise<{ buffer: Buffer; contentType: string }> {
  const { downloadUrl, accessToken } = args
  const response = await fetch(downloadUrl, {
    headers: { Authorization: `Bearer ${accessToken}` },
  })
  if (!response.ok) {
    throw new Error(`Media download failed: ${response.status}`)
  }
  const contentType =
    response.headers.get('content-type') || 'application/octet-stream'
  const buffer = Buffer.from(await response.arrayBuffer())
  return { buffer, contentType }
}
