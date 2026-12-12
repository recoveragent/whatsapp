import { describe, expect, it, vi } from 'vitest';
import { refreshDueShopifySegments } from './segment-sync';

const list = vi.hoisted(() => vi.fn());
vi.mock('./broadcast-segments', () => ({ listShopifySegments: list }));

function fixture(claim = true) {
  const writes: Record<string, unknown>[] = [];
  let read = 0;
  const db = { from: () => {
    const q: Record<string, unknown> = {};
    q.select = () => q; q.eq = () => q; q.lte = () => q; q.order = () => q;
    q.limit = async () => ({ data: [{ account_id: 'brand', shop_domain: 'brand.myshopify.com', segment_next_sync_at: '2026-01-01T00:00:00Z' }], error: null });
    q.update = (value: Record<string, unknown>) => { writes.push(value); return q; };
    q.maybeSingle = async () => ({ data: claim ? { account_id: 'brand' } : null, error: null });
    q.then = (resolve: (value: unknown) => unknown) => { read++; return Promise.resolve(resolve({ error: null })); };
    return q;
  } };
  return { db: db as never, writes, reads: () => read };
}

describe('Shopify segment refresh', () => {
  it('claims due stores and saves only complete results', async () => {
    const f = fixture(); list.mockResolvedValueOnce([{ id: 'segment' }]);
    expect(await refreshDueShopifySegments(f.db, new Date('2026-01-01T00:00:00Z'))).toBe(1);
    expect(f.writes[0].segment_next_sync_at).toBe('2026-01-01T00:10:00.000Z');
    expect(f.writes[1]).toMatchObject({ segment_cache: [{ id: 'segment' }], segment_sync_error: null });
  });
  it('skips a lease claimed by another worker', async () => {
    const f = fixture(false); list.mockClear();
    expect(await refreshDueShopifySegments(f.db)).toBe(0);
    expect(list).not.toHaveBeenCalled();
  });
  it('preserves the last cache when Shopify fails', async () => {
    const f = fixture(); list.mockRejectedValueOnce(new Error('offline'));
    expect(await refreshDueShopifySegments(f.db)).toBe(0);
    expect(f.writes[1]).toHaveProperty('segment_sync_error');
    expect(f.writes[1]).not.toHaveProperty('segment_cache');
  });
});
