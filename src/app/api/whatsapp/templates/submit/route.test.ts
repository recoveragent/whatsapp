import { afterEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ requireRole: vi.fn() }))
vi.mock('@/lib/auth/account', () => ({
  ForbiddenError: class extends Error {},
  UnauthorizedError: class extends Error {},
  requireRole: mocks.requireRole,
  toErrorResponse: vi.fn(),
}))

import { POST } from './route'

describe('submitting a pushed draft', () => {
  afterEach(() => vi.unstubAllEnvs())

  it('updates the unassigned draft instead of inserting a copy', async () => {
    vi.stubEnv('WHATSAPP_TEMPLATES_DRY_RUN', 'true')
    const query = {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      is: vi.fn().mockReturnThis(),
      limit: vi.fn().mockReturnThis(),
      update: vi.fn().mockReturnThis(),
      insert: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn().mockResolvedValue({ data: { id: 'draft-1' }, error: null }),
      single: vi.fn().mockResolvedValue({ data: { id: 'draft-1' }, error: null }),
    }
    mocks.requireRole.mockResolvedValue({
      accountId: 'account-1',
      userId: 'user-1',
      supabase: { from: vi.fn().mockReturnValue(query) },
    })

    const response = await POST(
      new Request('http://localhost/api/whatsapp/templates/submit', {
        method: 'POST',
        body: JSON.stringify({
          name: 'cod_callback_2',
          language: 'en_US',
          category: 'Utility',
          body_text: 'We tried calling you.',
        }),
      }),
    )

    expect(response.status).toBe(200)
    expect(query.is).toHaveBeenCalledWith('whatsapp_config_id', null)
    expect(query.eq).toHaveBeenCalledWith('id', 'draft-1')
    expect(query.insert).not.toHaveBeenCalled()
  })
})
