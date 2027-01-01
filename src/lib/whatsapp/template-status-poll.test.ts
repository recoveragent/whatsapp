import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import {
  pollPendingTemplateStatuses,
  resetTemplateStatusPollForTests,
  TEMPLATE_STATUS_POLL_INTERVAL_MS,
} from './template-status-poll'

vi.mock('./encryption', () => ({ decrypt: (value: string) => value }))

function makeDb(pending: object[], configs: object[]) {
  const updates: { payload: Record<string, unknown>; id: unknown }[] = []
  const from = vi.fn((table: string) => ({
    select: () =>
      table === 'whatsapp_config'
        ? { in: async () => ({ data: configs, error: null }) }
        : {
            eq: () => ({
              not: () => ({ limit: async () => ({ data: pending, error: null }) }),
            }),
          },
    update: (payload: Record<string, unknown>) => ({
      eq: (_column: string, id: unknown) => ({
        eq: () => ({
          select: async () => {
            updates.push({ payload, id })
            return { data: [{ id }], error: null }
          },
        }),
      }),
    }),
  }))
  return { db: { from } as unknown as SupabaseClient, from, updates }
}

const row = (id: string, account = 'a1', config: string | null = 'c1') => ({
  id,
  account_id: account,
  whatsapp_config_id: config,
  meta_template_id: `meta-${id}`,
})
const config = (id: string, account: string) => ({
  id,
  account_id: account,
  waba_id: `waba-${id}`,
  access_token: 'token',
})
const page = (data: object[]) => new Response(JSON.stringify({ data }))

describe('pollPendingTemplateStatuses', () => {
  const fetchMock = vi.fn()

  beforeEach(() => {
    resetTemplateStatusPollForTests()
    fetchMock.mockReset()
    vi.stubGlobal('fetch', fetchMock)
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('saves approvals and rejections, and leaves pending ones alone', async () => {
    const { db, updates } = makeDb(
      [row('1'), row('2'), row('3')],
      [config('c1', 'a1')],
    )
    fetchMock.mockResolvedValue(
      page([
        { id: 'meta-1', status: 'APPROVED', rejected_reason: 'NONE' },
        { id: 'meta-2', status: 'REJECTED', rejected_reason: 'INVALID_FORMAT' },
        { id: 'meta-3', status: 'PENDING' },
      ]),
    )

    expect(await pollPendingTemplateStatuses(db)).toBe(2)
    expect(updates).toEqual([
      {
        id: '1',
        payload: { status: 'APPROVED', rejection_reason: null, submission_error: null },
      },
      {
        id: '2',
        payload: {
          status: 'REJECTED',
          rejection_reason: 'INVALID_FORMAT',
          submission_error: null,
        },
      },
    ])
  })

  it('does not call Meta when nothing is pending', async () => {
    const { db } = makeDb([], [])
    expect(await pollPendingTemplateStatuses(db)).toBe(0)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('keeps checking other accounts when one fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const { db, updates } = makeDb(
      [row('1'), row('2', 'a2', null)],
      [config('c1', 'a1'), config('c2', 'a2')],
    )
    fetchMock
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: { message: 'Token expired' } }), {
          status: 401,
        }),
      )
      .mockResolvedValueOnce(page([{ id: 'meta-2', status: 'APPROVED' }]))

    expect(await pollPendingTemplateStatuses(db)).toBe(1)
    expect(updates.map((u) => u.id)).toEqual(['2'])
  })

  it('runs once per interval', async () => {
    const { db, from } = makeDb([], [])
    await pollPendingTemplateStatuses(db, 1_000)
    await pollPendingTemplateStatuses(db, 1_000 + TEMPLATE_STATUS_POLL_INTERVAL_MS - 1)
    expect(from).toHaveBeenCalledTimes(1)
    await pollPendingTemplateStatuses(db, 1_000 + TEMPLATE_STATUS_POLL_INTERVAL_MS)
    expect(from).toHaveBeenCalledTimes(2)
  })
})
