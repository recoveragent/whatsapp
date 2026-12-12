import { describe, expect, it, vi } from 'vitest';
import { deliverBroadcast } from './broadcast-core';
import type { SupabaseClient } from '@supabase/supabase-js';
const mocks = vi.hoisted(() => ({ allowed: vi.fn(), send: vi.fn() }));
vi.mock('@/lib/whatsapp/marketing-consent', () => ({ isMarketingAllowed: mocks.allowed }));
vi.mock('@/lib/whatsapp/recoverable-template-send', () => ({ sendTemplateMessage: mocks.send }));

describe('broadcast consent at delivery', () => {
  it('does not send a queued marketing recipient after opt-out', async () => {
    mocks.allowed.mockResolvedValue(false); mocks.send.mockClear();
    const writes: unknown[] = [];
    const db = { from: (table: string) => {
      const q: Record<string, unknown> = {};
      q.update = (value: unknown) => { writes.push({ table, value }); return q; };
      q.select = () => q; q.eq = () => q;
      q.then = (resolve: (x: unknown) => unknown) => Promise.resolve(resolve({ count: 0, error: null }));
      return q;
    } } as unknown as SupabaseClient;
    await deliverBroadcast(db, { accountId: 'account', broadcastId: 'broadcast', templateName: 'offer', templateLanguage: 'en', phoneNumberId: 'pn', accessToken: 'token', templateRow: null, planned: [{ recipientRowId: 'recipient', phone: '919999999999', params: [] }], rejected: 0 });
    expect(mocks.allowed).toHaveBeenCalledWith(db, 'account', '919999999999');
    expect(mocks.send).not.toHaveBeenCalled();
    expect(writes).toContainEqual({ table: 'broadcast_recipients', value: expect.objectContaining({ status: 'failed' }) });
  });
});
