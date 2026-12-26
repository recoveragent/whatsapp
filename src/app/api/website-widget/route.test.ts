import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ aiEnabled: false, upsert: vi.fn() }));

vi.mock('@/lib/auth/account', () => {
  class ForbiddenError extends Error {}
  const ctx = async () => ({
    accountId: 'brand',
    supabase: {
      from: () => ({
        upsert: (row: Record<string, unknown>) => {
          h.upsert(row);
          return { select: () => ({ single: async () => ({ data: row, error: null }) }) };
        },
      }),
    },
  });
  return {
    ForbiddenError,
    getCurrentAccount: ctx,
    requireRole: ctx,
    toErrorResponse: (err: unknown) =>
      Response.json({ error: String(err) }, { status: err instanceof ForbiddenError ? 403 : 500 }),
  };
});
vi.mock('@/lib/auth/brand-accounts', () => ({
  fetchAccountWithCategory: async () => ({ ai_agents_enabled: h.aiEnabled }),
}));

import { PATCH } from './route';

const save = (changes: Record<string, unknown> = {}) =>
  PATCH(
    new Request('https://app.test/api/website-widget', {
      method: 'PATCH',
      body: JSON.stringify({
        mode: 'whatsapp',
        whatsapp_message: ' Hello ',
        enabled: true,
        allowed_domains: ['example.com'],
        title: 'Chat',
        greeting: 'Hi',
        show_whatsapp_link: true,
        suggested_questions: [],
        accent_color: '#128C7E',
        whatsapp_number: '+91 98765 43210',
        daily_reply_limit: 500,
        page_rules: { show: 'all', include: [], exclude: [] },
        ...changes,
      }),
    })
  );

beforeEach(() => {
  h.aiEnabled = false;
  h.upsert.mockClear();
});

describe('saving the website widget', () => {
  it('lets a brand without AI agents save the WhatsApp button', async () => {
    expect((await save()).status).toBe(200);
    expect(h.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        mode: 'whatsapp',
        whatsapp_message: 'Hello',
        whatsapp_number: '919876543210',
      })
    );
  });

  it('keeps the AI chat for brands with AI agents', async () => {
    expect((await save({ mode: 'ai_chat' })).status).toBe(403);
    expect(h.upsert).not.toHaveBeenCalled();
    h.aiEnabled = true;
    expect((await save({ mode: 'ai_chat' })).status).toBe(200);
  });

  it('rejects an unknown type or an oversized message', async () => {
    expect((await save({ mode: 'popup' })).status).toBe(400);
    expect((await save({ whatsapp_message: 'x'.repeat(301) })).status).toBe(400);
  });
});
