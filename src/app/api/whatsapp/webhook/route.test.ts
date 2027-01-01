import { describe, it, expect, vi, beforeEach } from 'vitest'

// Shared, hoisted state the module mocks close over. Reset per test.
const h = vi.hoisted(() => ({
  runAutomationsForTrigger: vi.fn(),
  dispatchInboundToFlows: vi.fn(),
  dispatchInboundToAiReply: vi.fn(),
  dispatchWebhookEvent: vi.fn(),
  acceptRecovery: vi.fn(),
  state: {
    // Result the message upsert's .select() resolves to. A genuine insert
    // returns the row; a replayed delivery conflicts and returns [].
    messageUpsertResult: [{ id: 'msg-1' }] as { id: string }[],
    priorCustomerMsgCount: 0,
    /** Row `lookupInternalIdByMetaId` resolves for a `context.id`. */
    replyContextParent: null as { id: string } | null,
    repliedTemplateName: null as string | null,
    broadcastTemplateName: null as string | null,
    conversation: { id: 'conv-1', unread_count: 0, account_id: 'acc-1' } as { id: string; unread_count: number; account_id: string; status?: string },
    conversationUpdates: [] as Record<string, unknown>[],
    upsertCalls: [] as { row: Record<string, unknown>; options: unknown }[],
    rpcCalls: [] as { name: string; args: Record<string, unknown> }[],
    afterCallbacks: [] as (() => Promise<void> | void)[],
    automationStarted: 0,
    automationCompleted: 0,
    /** whatsapp_config.mirror_inbound_media for the matched row (#466). */
    mirrorInboundMedia: true as boolean | undefined,
    /** Objects the inbound-media mirror pushed into chat-media. */
    storageUploads: [] as {
      bucket: string
      path: string
      options: { contentType?: string }
    }[],
    /** Error the next storage upload resolves with, if any. */
    storageUploadError: null as { message: string } | null,
    optOutRows: [] as Record<string, unknown>[],
    optOutError: false,
    /** How the pre-acknowledgement database check behaves. */
    databaseCheck: 'ok' as 'ok' | 'error' | 'throws',
    /** `.or()` filters applied to conversation updates. */
    conversationUpdateFilters: [] as string[],
  },
}))

vi.mock('@/lib/whatsapp/rate-limit-retry', () => ({
  handleRateLimitStatus: vi.fn(),
}))
vi.mock('@/lib/whatsapp/smart-retry', () => ({
  acceptRecovery: h.acceptRecovery,
  handleRecoveryStatus: vi.fn(),
  isRecoveryPayload: (value?: string) => value?.startsWith('smart_retry:') ?? false,
}))

vi.mock('next/server', () => ({
  after: (cb: () => Promise<void> | void) => {
    h.state.afterCallbacks.push(cb)
  },
  NextResponse: {
    json: (body: unknown, init?: { status?: number }) => ({ body, init }),
  },
}))

vi.mock('@supabase/supabase-js', () => ({
  createClient: () => ({
    from(table: string) {
      switch (table) {
        case 'whatsapp_config':
          return {
            select: () => ({
              limit: () => ({
                abortSignal: () =>
                  h.state.databaseCheck === 'throws'
                    ? Promise.reject(new Error('timed out'))
                    : Promise.resolve({
                        error: h.state.databaseCheck === 'error' ? { message: '504' } : null,
                      }),
              }),
              eq: () => {
                const response = Promise.resolve({
                  data: [{ id: 'config-1', account_id: 'acc-1', user_id: 'user-1', access_token: 'enc', status: 'connected', mirror_inbound_media: h.state.mirrorInboundMedia }],
                  error: null,
                })
                return Object.assign(response, { limit: () => response })
              },
            }),
          }
        case 'whatsapp_marketing_opt_outs':
          return { upsert: (row: Record<string, unknown>) => {
            h.state.optOutRows.push(row)
            return Promise.resolve({ error: h.state.optOutError ? { message: 'unavailable' } : null })
          } }
        case 'conversations':
          return {
            select: () => ({
              eq: () => ({
                single: () => Promise.resolve({ data: h.state.conversation, error: null }),
                eq: () => Promise.resolve({ data: [h.state.conversation], error: null }),
              }),
            }),
            update: (payload: Record<string, unknown>) => {
              h.state.conversationUpdates.push(payload)
              return {
                eq: () =>
                  Object.assign(Promise.resolve({ error: null }), {
                    or: (filter: string) => {
                      h.state.conversationUpdateFilters.push(filter)
                      return Promise.resolve({ error: null })
                    },
                  }),
              }
            },
          }
        case 'broadcast_recipients':
          // flagBroadcastReplyIfAny: select().eq().eq().in().order().limit()
          // lookupRepliedTemplateName: select().eq().eq().limit().maybeSingle()
          return {
            select: () => ({
              eq: () => ({
                eq: () => ({
                  in: () => ({
                    order: () => ({
                      limit: () =>
                        Promise.resolve({ data: [], error: null }),
                    }),
                  }),
                  limit: () => ({
                    maybeSingle: () =>
                      Promise.resolve({
                        data: h.state.broadcastTemplateName
                          ? { broadcasts: { template_name: h.state.broadcastTemplateName } }
                          : null,
                        error: null,
                      }),
                  }),
                }),
              }),
            }),
          }
        case 'messages':
          return {
            // Two different chains land here, told apart by the count
            // option: the prior-message count (head request) and the
            // reply-context parent lookup.
            select: (_columns: string, options?: { head?: boolean }) =>
              options?.head
                ? // priorCustomerMsgCount: select('id',{count,head}).eq().eq()
                  {
                    eq: () => ({
                      eq: () =>
                        Promise.resolve({
                          count: h.state.priorCustomerMsgCount,
                          error: null,
                        }),
                    }),
                  }
                : // lookupInternalIdByMetaId: select('id').eq().eq().maybeSingle()
                  // lookupRepliedTemplateName: select('template_name').eq().limit().maybeSingle()
                  {
                    eq: () => ({
                      eq: () => ({
                        maybeSingle: () =>
                          Promise.resolve({
                            data: h.state.replyContextParent,
                            error: null,
                          }),
                      }),
                      limit: () => ({
                        maybeSingle: () =>
                          Promise.resolve({
                            data: h.state.repliedTemplateName
                              ? { template_name: h.state.repliedTemplateName }
                              : null,
                            error: null,
                          }),
                      }),
                    }),
                  },
            // Idempotent insert: upsert(...).select('id')
            upsert: (row: Record<string, unknown>, options: unknown) => {
              h.state.upsertCalls.push({ row, options })
              return {
                select: () =>
                  Promise.resolve({
                    data: h.state.messageUpsertResult,
                    error: null,
                  }),
              }
            },
          }
        default:
          throw new Error(`unexpected table: ${table}`)
      }
    },
    rpc: (name: string, args: Record<string, unknown>) => {
      h.state.rpcCalls.push({ name, args })
      return Promise.resolve({ data: null, error: null })
    },
    // Service-role Storage, used by the inbound-media mirror (#466).
    storage: {
      from(bucket: string) {
        return {
          upload: (
            path: string,
            _body: unknown,
            options: { contentType?: string },
          ) => {
            h.state.storageUploads.push({ bucket, path, options })
            return Promise.resolve({ error: h.state.storageUploadError })
          },
          getPublicUrl: (path: string) => ({
            data: { publicUrl: `https://cdn.test/${bucket}/${path}` },
          }),
        }
      },
    },
  }),
}))

vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: () => 'plain-token',
  encrypt: (v: string) => v,
  isLegacyFormat: () => false,
}))
vi.mock('@/lib/whatsapp/meta-api', () => ({
  getMediaUrl: vi.fn(),
  downloadMedia: vi.fn(),
}))
vi.mock('@/lib/contacts/dedupe', () => ({
  findExistingContact: vi.fn(async () => ({
    id: 'contact-1',
    name: 'Ada',
    phone: '15551230000',
  })),
  isUniqueViolation: () => false,
}))
vi.mock('@/lib/whatsapp/webhook-signature', () => ({
  verifyMetaWebhookSignature: () => true,
}))
vi.mock('@/lib/whatsapp/template-webhook', () => ({
  isTemplateWebhookField: () => false,
  handleTemplateWebhookChange: vi.fn(),
}))
vi.mock('@/lib/inbox/ensure-conversation', () => ({
  findConversationsForContact: async () => [h.state.conversation],
  ensureConversationForContact: async () => ({ id: h.state.conversation.id }),
}))
vi.mock('@/lib/inbox/first-inbound', () => ({
  isFirstColdInboundMessage: async () => h.state.priorCustomerMsgCount === 0,
}))
vi.mock('@/lib/flows/backfill-outbound-prompt', () => ({
  backfillMissingOutboundPrompt: async () => null,
}))
vi.mock('@/lib/leads/pause', () => ({ pauseCadenceOnReply: vi.fn() }))
vi.mock('@/lib/automations/engine', () => ({
  runAutomationsForTrigger: h.runAutomationsForTrigger,
}))
vi.mock('@/lib/flows/engine', () => ({
  dispatchInboundToFlows: h.dispatchInboundToFlows,
}))
vi.mock('@/lib/ai/auto-reply', () => ({
  dispatchInboundToAiReply: h.dispatchInboundToAiReply,
}))
vi.mock('@/lib/webhooks/deliver', () => ({
  dispatchWebhookEvent: h.dispatchWebhookEvent,
}))
vi.mock('@/lib/conversations/reopen', () => ({
  reopenClosedConversation: vi.fn(async () => false),
}))

import { POST } from './route'
import { reopenClosedConversation } from '@/lib/conversations/reopen'
import { getMediaUrl, downloadMedia } from '@/lib/whatsapp/meta-api'

const mockReopenClosedConversation = vi.mocked(reopenClosedConversation)

const mockGetMediaUrl = vi.mocked(getMediaUrl)
const mockDownloadMedia = vi.mocked(downloadMedia)

const TEXT_MESSAGE = {
  id: 'wamid.TEST1',
  from: '15551230000',
  timestamp: '1700000000',
  type: 'text',
  text: { body: 'hello' },
}

function inboundRequest(message: Record<string, unknown> = TEXT_MESSAGE) {
  const body = {
    entry: [
      {
        changes: [
          {
            field: 'messages',
            value: {
              metadata: { phone_number_id: 'pn-1' },
              contacts: [{ wa_id: '15551230000', profile: { name: 'Ada' } }],
              messages: [message],
            },
          },
        ],
      },
    ],
  }
  return {
    text: async () => JSON.stringify(body),
    headers: { get: () => 'sha256=stub' },
  } as unknown as Request
}

async function runWebhook(message?: Record<string, unknown>) {
  const res = await POST(inboundRequest(message))
  // Drain the after() callback exactly as the runtime would.
  for (const cb of h.state.afterCallbacks) await cb()
  return res
}

beforeEach(() => {
  vi.clearAllMocks()
  h.state.messageUpsertResult = [{ id: 'msg-1' }]
  h.state.priorCustomerMsgCount = 0
  h.state.replyContextParent = null
  h.state.repliedTemplateName = null
  h.state.broadcastTemplateName = null
  h.state.conversation = { id: 'conv-1', unread_count: 0, account_id: 'acc-1' }
  h.state.conversationUpdates = []
  h.state.upsertCalls = []
  h.state.rpcCalls = []
  h.state.afterCallbacks = []
  h.state.automationStarted = 0
  h.state.automationCompleted = 0
  h.state.mirrorInboundMedia = true
  h.state.storageUploads = []
  h.state.storageUploadError = null
  h.state.optOutRows = []
  h.state.optOutError = false
  h.state.databaseCheck = 'ok'
  h.state.conversationUpdateFilters = []
  mockGetMediaUrl.mockResolvedValue({
    url: 'https://lookaside.fbsbx.com/whatsapp/abc',
    mimeType: 'image/jpeg',
    fileSize: 2048,
  })
  mockDownloadMedia.mockResolvedValue({
    buffer: Buffer.alloc(2048),
    contentType: 'image/jpeg',
  })
  h.dispatchInboundToFlows.mockResolvedValue({ consumed: false })
  h.dispatchInboundToAiReply.mockResolvedValue(undefined)
  h.dispatchWebhookEvent.mockResolvedValue(undefined)
  h.runAutomationsForTrigger.mockImplementation(() => {
    h.state.automationStarted++
    return new Promise<{ matched: number }>((resolve) => {
      setTimeout(() => {
        h.state.automationCompleted++
        resolve({ matched: 0 })
      }, 0)
    })
  })
})

describe('inbound webhook: database outage', () => {
  it.each(['error', 'throws'] as const)(
    'asks Meta to retry and processes nothing when the database check %s',
    async (failure) => {
      h.state.databaseCheck = failure
      const res = await POST(inboundRequest()) as unknown as { init?: { status?: number } }
      expect(res.init?.status).toBe(503)
      expect(h.state.afterCallbacks).toHaveLength(0)
    },
  )

  it('only moves the customer message time forward', async () => {
    await runWebhook()
    expect(h.state.conversationUpdates).toContainEqual({
      last_customer_message_at: '2023-11-14T22:13:20.000Z',
    })
    expect(h.state.conversationUpdateFilters).toEqual([
      'last_customer_message_at.is.null,last_customer_message_at.lt."2023-11-14T22:13:20.000Z"',
    ])
  })
})

describe('inbound marketing opt-out', () => {
  it('persists STOP before acknowledging the webhook', async () => {
    const res = await POST(inboundRequest({ ...TEXT_MESSAGE, text: { body: 'STOP' } })) as unknown as { init?: { status?: number } }
    expect(res.init?.status ?? 200).toBe(200)
    expect(h.state.optOutRows).toHaveLength(1)
    expect(h.state.optOutRows[0]).toMatchObject({ account_id: 'acc-1', phone_normalized: '15551230000' })
    expect(h.state.afterCallbacks).toHaveLength(1)
  })
  it('returns a retryable error and schedules no handler if persistence fails', async () => {
    h.state.optOutError = true
    const res = await POST(inboundRequest({ ...TEXT_MESSAGE, text: { body: 'STOP' } })) as unknown as { init?: { status?: number } }
    expect(res.init?.status).toBe(503)
    expect(h.state.afterCallbacks).toHaveLength(0)
  })
})

describe('inbound webhook: idempotent insert (#367)', () => {
  it('a genuine first delivery persists once and fans out downstream', async () => {
    await runWebhook()

    // Inserted via upsert with the (conversation_id, message_id) conflict
    // target — not a bare insert.
    expect(h.state.upsertCalls).toHaveLength(1)
    expect(h.state.upsertCalls[0].options).toMatchObject({
      onConflict: 'conversation_id,message_id',
      ignoreDuplicates: true,
    })
    // Downstream side effects ran exactly once.
    expect(h.state.rpcCalls).toHaveLength(1)
    expect(h.dispatchInboundToFlows).toHaveBeenCalledTimes(1)
    expect(h.dispatchWebhookEvent).toHaveBeenCalledTimes(1)
  })

  it('a replayed delivery is a no-op: no unread bump, no fan-out', async () => {
    // Upsert hits the unique index and returns no row.
    h.state.messageUpsertResult = []

    await runWebhook()

    expect(h.state.upsertCalls).toHaveLength(1)
    // None of the downstream side effects fire on a replay.
    expect(h.state.rpcCalls).toHaveLength(0)
    expect(h.dispatchInboundToFlows).not.toHaveBeenCalled()
    expect(h.runAutomationsForTrigger).not.toHaveBeenCalled()
    expect(h.dispatchInboundToAiReply).not.toHaveBeenCalled()
    expect(h.dispatchWebhookEvent).not.toHaveBeenCalled()
  })
})

describe('inbound webhook: AI agent vs automations', () => {
  it('runs the AI agent when no message-level automation matched', async () => {
    await runWebhook()
    expect(h.dispatchInboundToAiReply).toHaveBeenCalledTimes(1)
  })

  it('stands the AI agent down when an auto-responder handled the message', async () => {
    h.runAutomationsForTrigger.mockImplementation(
      async (input: { triggerType: string }) => ({
        matched: input.triggerType === 'keyword_match' ? 1 : 0,
      }),
    )
    await runWebhook()
    expect(h.dispatchInboundToAiReply).not.toHaveBeenCalled()
  })

  it('keeps the AI agent on when only a relationship trigger matched', async () => {
    h.runAutomationsForTrigger.mockImplementation(
      async (input: { triggerType: string }) => ({
        matched:
          input.triggerType === 'first_inbound_message' ||
          input.triggerType === 'new_contact_created'
            ? 1
            : 0,
      }),
    )
    await runWebhook()
    expect(h.dispatchInboundToAiReply).toHaveBeenCalledTimes(1)
  })
})

describe('inbound webhook: atomic unread bump (#369)', () => {
  it('publishes the inbox preview before slow flow actions and keeps reopen decisions flow-aware', async () => {
    h.state.conversation.status = 'closed'
    h.dispatchInboundToFlows.mockImplementationOnce(async () => {
      expect(h.state.rpcCalls).toEqual([
        expect.objectContaining({ name: 'bump_conversation_on_inbound' }),
      ])
      expect(h.state.conversationUpdates).not.toContainEqual(
        expect.objectContaining({ status: 'open' }),
      )
      return { consumed: true, suppress_inbox_reopen: true }
    })
    await runWebhook()
    expect(h.state.conversationUpdates).not.toContainEqual(
      expect.objectContaining({ status: 'open' }),
    )
    expect(h.state.rpcCalls).toHaveLength(1)
  })

  it('does not lose the inbox preview when a flow action fails', async () => {
    h.dispatchInboundToFlows.mockRejectedValueOnce(new Error('provider unavailable'))
    await runWebhook()
    expect(h.state.rpcCalls).toEqual([
      expect.objectContaining({ name: 'bump_conversation_on_inbound' }),
    ])
  })

  it('increments unread through the DB-side RPC, not a read-modify-write', async () => {
    await runWebhook()

    expect(h.state.rpcCalls).toHaveLength(1)
    expect(h.state.rpcCalls[0]).toMatchObject({
      name: 'bump_conversation_on_inbound',
      args: { p_conversation_id: 'conv-1' },
    })
  })
})

describe('inbound webhook: template quick-reply buttons (#478)', () => {
  it('routes recovery acceptance exclusively to Smart Retry', async () => {
    const token = 'smart_retry:11111111-1111-4111-8111-111111111111'
    await runWebhook({ id: 'wamid.RECOVERY', from: '15551230000', timestamp: '1700000000', type: 'button', button: { text: 'Receive message', payload: token }, context: { id: 'wamid.PROMPT' } })
    expect(h.acceptRecovery).toHaveBeenCalledWith(expect.anything(), 'acc-1', expect.anything(), '15551230000', token, 'wamid.PROMPT', 'conv-1')
    expect(h.dispatchInboundToFlows).not.toHaveBeenCalled()
    expect(h.runAutomationsForTrigger).not.toHaveBeenCalled()
    expect(h.dispatchInboundToAiReply).not.toHaveBeenCalled()
    expect(h.state.upsertCalls).toHaveLength(1)
  })
  // A customer tapping a QUICK_REPLY button on a broadcast template.
  // `context.id` points at the template message we sent — which the
  // broadcast path never wrote to `messages`, so the parent lookup
  // legitimately misses and the reply is stored unquoted.
  const templateButtonTap = {
    id: 'wamid.BTN1',
    from: '15551230000',
    timestamp: '1700000000',
    type: 'button',
    button: { text: 'Yes, interested', payload: 'YES_INTERESTED' },
    context: { id: 'wamid.BROADCAST1' },
  }

  it('stores the button tap with its interactive reply payload', async () => {
    await runWebhook(templateButtonTap)

    expect(h.state.upsertCalls).toHaveLength(1)
    expect(h.state.upsertCalls[0].row).toMatchObject({
      content_type: 'button',
      content_text: 'Yes, interested',
      interactive_reply_id: 'YES_INTERESTED',
      reply_to_message_id: null,
    })
  })

  it('routes the tap to flows and fires the interactive_reply trigger', async () => {
    await runWebhook(templateButtonTap)

    expect(h.dispatchInboundToFlows).toHaveBeenCalledWith(
      expect.objectContaining({
        message: {
          kind: 'interactive_reply',
          reply_id: 'YES_INTERESTED',
          reply_title: 'Yes, interested',
          meta_message_id: 'wamid.BTN1',
          is_template_button: true,
          template_name: null,
        },
      }),
    )
    const triggers = h.runAutomationsForTrigger.mock.calls.map(
      (call) => (call[0] as { triggerType: string }).triggerType,
    )
    expect(triggers).toContain('interactive_reply')
  })

  it('tells flows which template the tapped button belongs to', async () => {
    h.state.repliedTemplateName = 'promo_offer'
    await runWebhook(templateButtonTap)
    expect(h.dispatchInboundToFlows).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.objectContaining({
          is_template_button: true,
          template_name: 'promo_offer',
        }),
      }),
    )
  })

  it('resolves the template from the broadcast when no message row exists', async () => {
    h.state.broadcastTemplateName = 'spring_sale'
    await runWebhook(templateButtonTap)
    expect(h.dispatchInboundToFlows).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.objectContaining({ template_name: 'spring_sale' }),
      }),
    )
  })

  it('lets the AI agent answer a tap no flow or automation handled', async () => {
    await runWebhook(templateButtonTap)
    expect(h.dispatchInboundToAiReply).toHaveBeenCalledTimes(1)
  })

  it('keeps the AI agent out when a flow consumed the tap', async () => {
    h.dispatchInboundToFlows.mockResolvedValue({ consumed: true })
    await runWebhook(templateButtonTap)
    expect(h.dispatchInboundToAiReply).not.toHaveBeenCalled()
  })

  it('keeps the AI agent out when an interactive_reply automation matched', async () => {
    h.runAutomationsForTrigger.mockImplementation(
      async (input: { triggerType: string }) => ({
        matched: input.triggerType === 'interactive_reply' ? 1 : 0,
      }),
    )
    await runWebhook(templateButtonTap)
    expect(h.dispatchInboundToAiReply).not.toHaveBeenCalled()
  })

  it('stores a cart order, hands it to flows and keeps the AI agent out', async () => {
    await runWebhook({
      id: 'wamid.ORDER1',
      from: '15551230000',
      timestamp: '1700000000',
      type: 'order',
      order: {
        catalog_id: 'cat-1',
        product_items: [
          { product_retailer_id: 'SKU-1', quantity: 2, item_price: 50, currency: 'INR' },
        ],
      },
    })

    expect(h.state.upsertCalls[0].row).toMatchObject({
      content_type: 'text',
      content_text: 'Cart order (2 items)\n2 × SKU-1 — ₹100\nTotal: ₹100',
      content_payload: { type: 'order', total: 100 },
    })
    expect(h.dispatchInboundToFlows).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.objectContaining({ kind: 'cart_order' }),
      }),
    )
    expect(h.dispatchInboundToAiReply).not.toHaveBeenCalled()
  })

  it('still keeps the AI agent out of taps on our own interactive menus', async () => {
    await runWebhook({
      id: 'wamid.INT1',
      from: '15551230000',
      timestamp: '1700000000',
      type: 'interactive',
      interactive: {
        type: 'button_reply',
        button_reply: { id: 'menu_track', title: 'Track order' },
      },
    })
    expect(h.dispatchInboundToAiReply).not.toHaveBeenCalled()
  })

  it('falls back to the label when the template button carries no payload', async () => {
    await runWebhook({
      ...templateButtonTap,
      button: { text: 'Track my order' },
    })

    expect(h.state.upsertCalls[0].row).toMatchObject({
      content_type: 'button',
      content_text: 'Track my order',
      interactive_reply_id: 'Track my order',
    })
  })
})

describe('inbound webhook: inbound media is mirrored (#466)', () => {
  const IMAGE_MESSAGE = {
    id: 'wamid.IMG1',
    from: '15551230000',
    timestamp: '1700000000',
    type: 'image',
    image: { id: '1234567890123456', mime_type: 'image/jpeg', caption: 'hi' },
  }

  it('stores a durable bucket URL instead of the expiring proxy path', async () => {
    await runWebhook(IMAGE_MESSAGE)

    expect(h.state.storageUploads).toHaveLength(1)
    expect(h.state.storageUploads[0].bucket).toBe('chat-media')
    expect(h.state.storageUploads[0].path).toBe(
      'account-acc-1/inbound/1234567890123456-image-1700000000.jpg',
    )
    expect(h.state.upsertCalls[0].row).toMatchObject({
      media_url:
        'https://cdn.test/chat-media/account-acc-1/inbound/1234567890123456-image-1700000000.jpg',
      // Meta's MIME type used to be discarded outright (`void mediaType`).
      media_type: 'image/jpeg',
    })
  })

  it('falls back to the proxy URL when the upload is refused', async () => {
    h.state.storageUploadError = { message: 'mime type not supported' }

    await runWebhook(IMAGE_MESSAGE)

    // The message still lands, and it still lands with a usable URL —
    // the mirror failing must never cost us the message.
    expect(h.state.upsertCalls).toHaveLength(1)
    expect(h.state.upsertCalls[0].row).toMatchObject({
      media_url: '/api/whatsapp/media/1234567890123456',
      media_type: 'image/jpeg',
    })
  })

  it('falls back to the proxy URL when the download from Meta throws', async () => {
    mockDownloadMedia.mockRejectedValueOnce(new Error('Media download failed: 404'))

    await runWebhook(IMAGE_MESSAGE)

    expect(h.state.upsertCalls[0].row).toMatchObject({
      media_url: '/api/whatsapp/media/1234567890123456',
    })
  })

  it('skips media larger than the bucket accepts, without downloading it', async () => {
    mockGetMediaUrl.mockResolvedValue({
      url: 'https://lookaside.fbsbx.com/whatsapp/big',
      mimeType: 'application/pdf',
      fileSize: 40 * 1024 * 1024,
    })

    await runWebhook({
      id: 'wamid.DOC1',
      from: '15551230000',
      timestamp: '1700000000',
      type: 'document',
      document: {
        id: '999',
        mime_type: 'application/pdf',
        filename: 'huge.pdf',
      },
    })

    expect(mockDownloadMedia).not.toHaveBeenCalled()
    expect(h.state.storageUploads).toHaveLength(0)
    expect(h.state.upsertCalls[0].row).toMatchObject({
      media_url: '/api/whatsapp/media/999',
      media_type: 'application/pdf',
    })
  })

  it("names the object after a document's own filename", async () => {
    mockGetMediaUrl.mockResolvedValue({
      url: 'https://lookaside.fbsbx.com/whatsapp/doc',
      mimeType: 'application/pdf',
      fileSize: 4096,
    })
    mockDownloadMedia.mockResolvedValue({
      buffer: Buffer.alloc(4096),
      contentType: 'application/pdf',
    })

    await runWebhook({
      id: 'wamid.DOC2',
      from: '15551230000',
      timestamp: '1700000000',
      type: 'document',
      document: {
        id: '1234567890123456',
        mime_type: 'application/pdf',
        filename: 'invoice.pdf',
        caption: 'have a look',
      },
    })

    expect(h.state.storageUploads[0].path).toBe(
      'account-acc-1/inbound/1234567890123456-invoice.pdf',
    )
  })

  it('does not mirror when the account has opted out', async () => {
    h.state.mirrorInboundMedia = false

    await runWebhook(IMAGE_MESSAGE)

    expect(mockDownloadMedia).not.toHaveBeenCalled()
    expect(h.state.storageUploads).toHaveLength(0)
    expect(h.state.upsertCalls[0].row).toMatchObject({
      media_url: '/api/whatsapp/media/1234567890123456',
      // Still recorded — the MIME type costs nothing and makes the
      // download name right even for proxied media.
      media_type: 'image/jpeg',
    })
  })

  it('mirrors when the column is absent, e.g. a row read before migration 039', async () => {
    h.state.mirrorInboundMedia = undefined

    await runWebhook(IMAGE_MESSAGE)

    expect(h.state.storageUploads).toHaveLength(1)
  })

  it('leaves text messages alone', async () => {
    await runWebhook()

    expect(mockGetMediaUrl).not.toHaveBeenCalled()
    expect(h.state.storageUploads).toHaveLength(0)
    expect(h.state.upsertCalls[0].row).toMatchObject({ media_type: null })
  })
})

describe('inbound webhook: after() awaits automations (#368)', () => {
  it('every triggered automation settles before the after() callback resolves', async () => {
    await runWebhook()

    // first_inbound_message + new_message_received + keyword_match.
    expect(h.state.automationStarted).toBe(3)
    // If the dispatches were fire-and-forget, completed would still be 0
    // here — the callback would have resolved before the timers fired.
    expect(h.state.automationCompleted).toBe(3)
  })
})

describe('inbound webhook: flow close suppresses SQL reopen', () => {
  it('does not reopen when a flow closed the conversation on this inbound', async () => {
    h.state.conversation = {
      id: 'conv-1',
      unread_count: 0,
      account_id: 'acc-1',
      status: 'closed',
    }
    h.dispatchInboundToFlows.mockResolvedValue({
      consumed: true,
      suppress_inbox_reopen: true,
    })

    await runWebhook({
      id: 'wamid.BTN_CLOSE',
      from: '15551230000',
      timestamp: '1700000000',
      type: 'button',
      button: { text: 'Got it', payload: 'Got it' },
    })

    expect(mockReopenClosedConversation).not.toHaveBeenCalled()
    expect(h.state.conversationUpdates.at(-1)).toMatchObject({
      status: 'closed',
    })
  })
})
