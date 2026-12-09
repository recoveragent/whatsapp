import type { SupabaseClient } from '@supabase/supabase-js'
import { resolveTemplateRow, templateContentText } from './template-body'
import { buildTemplateMessageSnapshot, templateDisplayPayload } from '@/lib/inbox/template-message-display'

const RECIPIENT_SELECT =
  'whatsapp_message_id, sent_at, delivered_at, read_at, status, error_message, template_params, broadcasts!inner(account_id, template_name, template_language, audience_filter)'

interface BroadcastRecipientRow {
  whatsapp_message_id: string | null
  sent_at: string | null
  delivered_at: string | null
  read_at: string | null
  status: string | null
  error_message: string | null
  template_params: unknown
  broadcasts: BroadcastInfo | BroadcastInfo[] | null
}

interface BroadcastInfo {
  template_name: string
  template_language: string | null
  audience_filter: { headerMediaUrl?: unknown } | null
}

/** The inbox row for one broadcast send, rebuilt from what was sent to Meta. */
export interface BroadcastMessageRow {
  sender_type: 'bot'
  content_type: 'template'
  content_text: string | null
  template_name: string
  content_payload: Record<string, unknown> | null
  message_id: string
  status: 'sent' | 'delivered' | 'read' | 'failed'
  error_message: string | null
  created_at: string
}

async function broadcastMessageRow(
  db: SupabaseClient,
  accountId: string,
  configId: string | null,
  item: BroadcastRecipientRow,
): Promise<BroadcastMessageRow | null> {
  const broadcast = Array.isArray(item.broadcasts) ? item.broadcasts[0] : item.broadcasts
  if (!broadcast || !item.whatsapp_message_id || !item.sent_at) return null
  const template = await resolveTemplateRow(db, accountId, broadcast.template_name, broadcast.template_language, configId)
  const params = Array.isArray(item.template_params) ? item.template_params.filter((p: unknown): p is string => typeof p === 'string') : []
  const media = broadcast.audience_filter?.headerMediaUrl
  const status = item.status === 'failed' ? 'failed' : item.read_at || item.status === 'read' ? 'read' : item.delivered_at || item.status === 'delivered' ? 'delivered' : 'sent'
  return {
    sender_type: 'bot', content_type: 'template',
    content_text: templateContentText(template.row, params),
    template_name: broadcast.template_name,
    content_payload: template.row ? templateDisplayPayload(buildTemplateMessageSnapshot(template.row, { headerMediaUrl: typeof media === 'string' ? media : undefined })) : null,
    message_id: item.whatsapp_message_id, status,
    error_message: item.error_message ?? null,
    created_at: item.sent_at,
  }
}

/**
 * Look up the broadcast send behind a Meta message id (e.g. the message a
 * customer swiped or tapped a quick-reply on). Returns null when the id
 * does not belong to one of this account's broadcasts.
 */
export async function broadcastMessageByMetaId(
  db: SupabaseClient,
  accountId: string,
  metaMessageId: string,
): Promise<BroadcastMessageRow | null> {
  const { data, error } = await db.from('broadcast_recipients')
    .select(RECIPIENT_SELECT)
    .eq('whatsapp_message_id', metaMessageId).eq('broadcasts.account_id', accountId)
    .limit(1)
  if (error) throw error
  const item = (data as BroadcastRecipientRow[] | null)?.[0]
  if (!item) return null
  const { data: configs } = await db.from('whatsapp_config').select('id').eq('account_id', accountId)
  const configId = configs?.length === 1 ? (configs[0].id as string) : null
  return broadcastMessageRow(db, accountId, configId, item)
}

/** Restore broadcast sends for an existing thread without sending anything to Meta. */
export async function repairBroadcastMessages(db: SupabaseClient, accountId: string, conversationId: string, contactId: string, configId: string | null) {
  // Broadcast records do not identify a WhatsApp number. Only associate them
  // when the workspace has one number and the thread belongs to that number.
  const { data: configs, error: configError } = await db.from('whatsapp_config').select('id').eq('account_id', accountId)
  if (configError) throw configError
  if (configs?.length !== 1 || (configId && configs[0].id !== configId)) return 0

  const { data, error } = await db.from('broadcast_recipients')
    .select(RECIPIENT_SELECT)
    .eq('contact_id', contactId).eq('broadcasts.account_id', accountId)
    .not('whatsapp_message_id', 'is', null).not('sent_at', 'is', null)
  if (error) throw error

  let count = 0
  for (const item of (data as BroadcastRecipientRow[] | null) ?? []) {
    const row = await broadcastMessageRow(db, accountId, configs[0].id, item)
    if (!row) continue
    const { data: inserted, error: insertError } = await db.from('messages').upsert({
      conversation_id: conversationId, ...row,
    }, { onConflict: 'conversation_id,message_id', ignoreDuplicates: true }).select('id')
    if (insertError) throw insertError
    count += inserted?.length ?? 0
  }
  return count
}
