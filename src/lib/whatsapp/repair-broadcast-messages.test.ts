import { describe, expect, it, vi } from 'vitest'
import { repairBroadcastMessages } from './repair-broadcast-messages'

vi.mock('./template-body', () => ({
  resolveTemplateRow: vi.fn(async () => ({ row: { body_text: 'Hello {{1}}', header_type: null, buttons: [] } })),
  templateContentText: (row: { body_text: string }, params: string[]) => row.body_text.replace('{{1}}', params[0]),
}))

function database(configs: { id: string }[], recipients: unknown[]) {
  const writes: unknown[] = []
  const db = {
    from(table: string) {
      if (table === 'messages') return { upsert: (row: unknown, options: unknown) => {
        writes.push({ row, options })
        return { select: async () => ({ data: [{ id: 'message' }], error: null }) }
      } }
      const result: unknown = table === 'whatsapp_config' ? configs : recipients
      const query = {
        select: () => query, eq: () => query, not: () => query,
        then: (resolve: (value: unknown) => void) => resolve({ data: result, error: null }),
      }
      return query
    },
  }
  return { db: db as never, writes }
}

describe('repairBroadcastMessages', () => {
  it('restores a personalized sent broadcast with its original timestamp and id', async () => {
    const { db, writes } = database([{ id: 'channel' }], [{
      whatsapp_message_id: 'wamid.1', sent_at: '2026-12-09T14:49:46Z', delivered_at: null, read_at: null,
      status: 'replied', template_params: ['Naytra'],
      broadcasts: { template_name: 'lead_reactivation', template_language: 'en', audience_filter: {} },
    }])
    expect(await repairBroadcastMessages(db, 'account', 'conversation', 'contact', 'channel')).toBe(1)
    expect(writes[0]).toMatchObject({ row: {
      conversation_id: 'conversation', message_id: 'wamid.1', content_text: 'Hello Naytra',
      created_at: '2026-12-09T14:49:46Z', status: 'sent',
    }, options: { onConflict: 'conversation_id,message_id', ignoreDuplicates: true } })
  })

  it('does not guess the channel for a multi-number workspace', async () => {
    const { db, writes } = database([{ id: 'one' }, { id: 'two' }], [])
    expect(await repairBroadcastMessages(db, 'account', 'conversation', 'contact', 'one')).toBe(0)
    expect(writes).toHaveLength(0)
  })
})
