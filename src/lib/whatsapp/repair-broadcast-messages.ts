import type { SupabaseClient } from '@supabase/supabase-js'
import { resolveTemplateRow, templateContentText } from './template-body'
import { buildTemplateMessageSnapshot, templateDisplayPayload } from '@/lib/inbox/template-message-display'

/** Restore broadcast sends for an existing thread without sending anything to Meta. */
export async function repairBroadcastMessages(db: SupabaseClient, accountId: string, conversationId: string, contactId: string, configId: string | null) {
  // Broadcast records do not identify a WhatsApp number. Only associate them
  // when the workspace has one number and the thread belongs to that number.
  const { data: configs, error: configError } = await db.from('whatsapp_config').select('id').eq('account_id', accountId)
  if (configError) throw configError
  if (configs?.length !== 1 || (configId && configs[0].id !== configId)) return 0

  const { data, error } = await db.from('broadcast_recipients')
    .select('whatsapp_message_id, sent_at, delivered_at, read_at, status, error_message, template_params, broadcasts!inner(account_id, template_name, template_language, audience_filter)')
    .eq('contact_id', contactId).eq('broadcasts.account_id', accountId)
    .not('whatsapp_message_id', 'is', null).not('sent_at', 'is', null)
  if (error) throw error

  let count = 0
  for (const item of data ?? []) {
    const broadcast = Array.isArray(item.broadcasts) ? item.broadcasts[0] : item.broadcasts
    if (!broadcast || !item.whatsapp_message_id || !item.sent_at) continue
    const template = await resolveTemplateRow(db, accountId, broadcast.template_name, broadcast.template_language, configs[0].id)
    const params = Array.isArray(item.template_params) ? item.template_params.filter((p: unknown): p is string => typeof p === 'string') : []
    const media = broadcast.audience_filter?.headerMediaUrl
    const status = item.status === 'failed' ? 'failed' : item.read_at || item.status === 'read' ? 'read' : item.delivered_at || item.status === 'delivered' ? 'delivered' : 'sent'
    const { data: inserted, error: insertError } = await db.from('messages').upsert({
      conversation_id: conversationId,
      sender_type: 'bot', content_type: 'template',
      content_text: templateContentText(template.row, params),
      template_name: broadcast.template_name,
      content_payload: template.row ? templateDisplayPayload(buildTemplateMessageSnapshot(template.row, { headerMediaUrl: typeof media === 'string' ? media : undefined })) : null,
      message_id: item.whatsapp_message_id, status,
      error_message: item.error_message ?? null,
      created_at: item.sent_at,
    }, { onConflict: 'conversation_id,message_id', ignoreDuplicates: true }).select('id')
    if (insertError) throw insertError
    count += inserted?.length ?? 0
  }
  return count
}
