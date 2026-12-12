import { describe, expect, it } from 'vitest';
import { isMarketingAllowed, isMarketingOptOut } from './marketing-consent';

function database(opts: { optedOut?: boolean; error?: boolean } = {}) {
  return { from: (table: string) => {
    if (table !== 'whatsapp_marketing_opt_outs') throw new Error('unexpected table');
    const q: Record<string, unknown> = {};
    q.select = () => q; q.eq = () => q; q.in = () => q;
    q.limit = async () => ({ data: opts.optedOut ? [{ phone_normalized: '919999999999' }] : [], error: opts.error ? { message: 'unavailable' } : null });
    return q;
  } } as never;
}
describe('WhatsApp marketing opt-outs', () => {
  it('allows contacts without a recorded opt-out, without requiring Shopify', async () => {
    expect(await isMarketingAllowed(database(), 'account', '+91 99999 99999')).toBe(true);
  });
  it('blocks recorded opt-outs and invalid phone numbers', async () => {
    expect(await isMarketingAllowed(database({ optedOut: true }), 'account', '919999999999')).toBe(false);
    expect(await isMarketingAllowed(database(), 'account', '')).toBe(false);
  });
  it('fails closed on lookup errors', async () => {
    await expect(isMarketingAllowed(database({ error: true }), 'account', '919999999999')).rejects.toThrow('opt-out');
  });
  it('recognizes explicit opt-out messages without interpreting ordinary text', () => {
    expect(isMarketingOptOut(' STOP! ')).toBe(true);
    expect(isMarketingOptOut('unsubscribe')).toBe(true);
    expect(isMarketingOptOut('stop by tomorrow')).toBe(false);
  });
});
