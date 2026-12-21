import { beforeEach, describe, expect, it, vi } from 'vitest'

const broadcastMessageByMetaId = vi.hoisted(() => vi.fn())
vi.mock('@/lib/whatsapp/repair-broadcast-messages', () => ({
  broadcastMessageByMetaId,
}))

import {
  backfillMissingOutboundPrompt,
  ensureFlowOutboundPersisted,
  reconcileRecentFlowOutboundMessages,
  repairMissingFlowPromptForConversation,
} from './backfill-outbound-prompt'

beforeEach(() => {
  broadcastMessageByMetaId.mockReset()
  broadcastMessageByMetaId.mockResolvedValue(null)
})

describe('backfillMissingOutboundPrompt', () => {
  function threadDb(opts: { flowRuns?: unknown[] } = {}) {
    const upserts: unknown[] = []
    const inserts: unknown[] = []
    const db = {
      from: (table: string) => {
        if (table === 'messages') {
          return {
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            maybeSingle: vi.fn().mockResolvedValue({ data: null }),
            insert: vi.fn().mockImplementation(async (row) => {
              inserts.push(row)
              return { error: null }
            }),
            upsert: vi.fn().mockImplementation((row, options) => {
              upserts.push({ row, options })
              return { select: async () => ({ data: [{ id: 'msg-broadcast' }], error: null }) }
            }),
          }
        }
        if (table === 'flow_runs') {
          return {
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            order: vi.fn().mockReturnThis(),
            limit: vi.fn().mockResolvedValue({ data: opts.flowRuns ?? [] }),
          }
        }
        if (table === 'flow_run_events') {
          return {
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            order: vi.fn().mockResolvedValue({ data: [] }),
          }
        }
        if (table === 'flow_nodes') {
          return {
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockResolvedValue({
              data: [{ node_type: 'send_buttons', config: { text: 'Got it 👍' } }],
            }),
          }
        }
        throw new Error(`unexpected ${table}`)
      },
    }
    return { db: db as never, upserts, inserts }
  }

  it('restores the broadcast template a customer replied to, at its send time', async () => {
    broadcastMessageByMetaId.mockResolvedValue({
      sender_type: 'bot', content_type: 'template', content_text: 'Hi Rahul',
      template_name: 'lead_reactivation', content_payload: null,
      message_id: 'wamid.broadcast', status: 'delivered', error_message: null,
      created_at: '2026-12-09T14:40:56Z',
    })
    const { db, upserts, inserts } = threadDb()

    const id = await backfillMissingOutboundPrompt({
      db, accountId: 'acc-1', contactId: 'contact-1', conversationId: 'conv-1',
      metaMessageId: 'wamid.broadcast', createdAt: '2026-12-09T16:16:15Z',
    })

    expect(id).toBe('msg-broadcast')
    expect(inserts).toHaveLength(0)
    expect(upserts).toEqual([expect.objectContaining({
      row: expect.objectContaining({
        conversation_id: 'conv-1', message_id: 'wamid.broadcast',
        template_name: 'lead_reactivation', created_at: '2026-12-09T14:40:56Z',
      }),
    })])
  })

  it('does not invent a flow message for an id the flow never sent', async () => {
    const { db, upserts, inserts } = threadDb({
      flowRuns: [{ id: 'run-1', flow_id: 'flow-1', contact_id: 'contact-1', vars: {} }],
    })

    const id = await backfillMissingOutboundPrompt({
      db, accountId: 'acc-1', contactId: 'contact-1', conversationId: 'conv-1',
      metaMessageId: 'wamid.unknown',
    })

    expect(id).toBeNull()
    expect(inserts).toHaveLength(0)
    expect(upserts).toHaveLength(0)
  })
})

describe('repairMissingFlowPromptForConversation', () => {
  it('returns empty result when there are no flow runs to scan', async () => {
    const db = {
      from: (table: string) => {
        if (table === 'messages') {
          return {
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            in: vi.fn().mockReturnThis(),
            limit: vi.fn().mockReturnThis(),
            maybeSingle: vi.fn().mockResolvedValue({ data: { id: 'bot-1' } }),
            order: vi.fn().mockReturnThis(),
          }
        }
        if (table === 'flow_runs') {
          return {
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            is: vi.fn().mockReturnThis(),
            order: vi.fn().mockReturnThis(),
            limit: vi.fn().mockResolvedValue({ data: [] }),
          }
        }
        if (table === 'automation_logs') {
          return {
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            gte: vi.fn().mockReturnThis(),
            order: vi.fn().mockReturnThis(),
            limit: vi.fn().mockResolvedValue({ data: [] }),
          }
        }
        throw new Error(`unexpected ${table}`)
      },
    }

    const result = await repairMissingFlowPromptForConversation({
      db: db as never,
      accountId: 'acc-1',
      conversationId: 'conv-1',
      contactId: 'contact-1',
    })

    expect(result).toEqual({ repaired_count: 0, message_ids: [] })
  })
})

describe('repairMissingFlowPromptForConversation with a run that sent nothing', () => {
  it('leaves the thread empty instead of guessing from the flow nodes', async () => {
    const insert = vi.fn().mockResolvedValue({ error: null })
    const tables: string[] = []
    const db = {
      from: (table: string) => {
        tables.push(table)
        const chain: Record<string, unknown> = {}
        for (const method of ['select', 'eq', 'in', 'is', 'gte', 'order']) {
          chain[method] = () => chain
        }
        const rows =
          table === 'flow_runs'
            ? [{ id: 'run-1', flow_id: 'flow-1', contact_id: 'contact-1', vars: {} }]
            : []
        chain.limit = () => chain
        chain.maybeSingle = async () => ({ data: null })
        chain.insert = insert
        chain.then = (resolve: (value: unknown) => unknown) => resolve({ data: rows })
        return chain
      },
    }

    const result = await repairMissingFlowPromptForConversation({
      db: db as never,
      accountId: 'acc-1',
      conversationId: 'conv-1',
      contactId: 'contact-1',
    })

    expect(result).toEqual({ repaired_count: 0, message_ids: [] })
    expect(insert).not.toHaveBeenCalled()
    expect(tables).not.toContain('flow_nodes')
  })
})

describe('ensureFlowOutboundPersisted', () => {
  it('no-ops when the WAMID already exists', async () => {
    const insert = vi.fn()
    const db = {
      from: () => ({
        select: vi.fn().mockReturnThis(),
        eq: vi.fn().mockReturnThis(),
        maybeSingle: vi.fn().mockResolvedValue({ data: { id: 'existing' } }),
        insert,
      }),
    }

    const id = await ensureFlowOutboundPersisted({
      db: db as never,
      accountId: 'acc-1',
      contactId: 'contact-1',
      conversationId: 'conv-1',
      metaMessageId: 'wamid.exists',
      eventPayload: { content_text: 'Hi' },
    })

    expect(id).toBe('existing')
    expect(insert).not.toHaveBeenCalled()
  })

  it('inserts from the event payload when the row is missing', async () => {
    const insert = vi.fn().mockResolvedValue({ error: null })
    let call = 0
    const db = {
      from: () => ({
        select: vi.fn().mockReturnThis(),
        eq: vi.fn().mockReturnThis(),
        maybeSingle: vi.fn().mockImplementation(async () => {
          call += 1
          if (call === 1) return { data: null }
          return { data: { id: 'new-msg' } }
        }),
        insert,
      }),
    }

    const id = await ensureFlowOutboundPersisted({
      db: db as never,
      accountId: 'acc-1',
      contactId: 'contact-1',
      conversationId: 'conv-1',
      metaMessageId: 'wamid.new',
      eventPayload: {
        node_type: 'send_template',
        template_name: 'order_confirm',
        content_text: 'Your order is received',
      },
    })

    expect(insert).toHaveBeenCalledTimes(1)
    expect(id).toBe('new-msg')
  })
})

describe('reconcileRecentFlowOutboundMessages', () => {
  it('rebuilds a missing flow message from its recorded Meta send event', async () => {
    let inserted = false
    const inserts: Record<string, unknown>[] = []
    const db = {
      from: (table: string) => {
        if (table === 'flow_runs') {
          const chain = {
            select: vi.fn().mockReturnThis(),
            not: vi.fn().mockReturnThis(),
            gte: vi.fn().mockReturnThis(),
            order: vi.fn().mockReturnThis(),
            limit: vi.fn().mockResolvedValue({
              data: [
                {
                  id: 'run-1',
                  account_id: 'acc-1',
                  user_id: 'user-1',
                  contact_id: 'contact-1',
                  conversation_id: 'conv-1',
                  vars: {},
                },
              ],
              error: null,
            }),
          }
          return chain
        }
        if (table === 'flow_run_events') {
          const chain = {
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            order: vi.fn().mockResolvedValue({
              data: [
                {
                  created_at: '2026-09-27T03:53:33.710Z',
                  payload: {
                    node_type: 'send_template',
                    whatsapp_message_id: 'wamid.missing',
                    template_name: 'order_confirmation',
                    content_text: 'Your order is confirmed',
                  },
                },
              ],
              error: null,
            }),
          }
          return chain
        }
        if (table === 'messages') {
          const chain = {
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            maybeSingle: vi.fn().mockImplementation(async () => ({
              data: inserted ? { id: 'message-1' } : null,
              error: null,
            })),
            insert: vi.fn().mockImplementation(async (row) => {
              inserts.push(row as Record<string, unknown>)
              inserted = true
              return { error: null }
            }),
          }
          return chain
        }
        throw new Error(`unexpected ${table}`)
      },
    }

    const result = await reconcileRecentFlowOutboundMessages({ db: db as never })

    expect(result).toEqual({ scanned: 1, repaired_count: 1, unresolved_count: 0 })
    expect(inserts).toEqual([
      expect.objectContaining({
        conversation_id: 'conv-1',
        message_id: 'wamid.missing',
        content_text: 'Your order is confirmed',
      }),
    ])
  })
})
