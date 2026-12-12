import { afterEach, describe, expect, it, vi } from 'vitest';
import { listShopifySegments, resolveShopifySegmentAudience, resolveShopifySegmentContactIds } from './broadcast-segments';

vi.mock('@/lib/whatsapp/encryption', () => ({ decrypt: () => 'token' }));
const lookup = vi.hoisted(() => vi.fn());
vi.mock('@/lib/supabase/fetch-all', () => ({ fetchAllInChunks: lookup }));
const db = { from: vi.fn(() => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { shop_domain: 'example.myshopify.com', access_token: 'encrypted', status: 'connected' }, error: null }) }) }) })) } as never;
const response = (data: unknown) => new Response(JSON.stringify(data), { status: 200, headers: { 'Content-Type': 'application/json' } });
const segment = { id: 'gid://shopify/Segment/1', name: 'Buyers', query: 'number_of_orders > 0', lastEditDate: '2026-01-01' };

afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });

describe('Shopify broadcast segments', () => {
  it('fetches every page of saved segments', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(response({ data: { segments: { nodes: [segment], pageInfo: { hasNextPage: true, endCursor: 'next' } } } }))
      .mockResolvedValueOnce(response({ data: { segments: { nodes: [{ ...segment, id: 'gid://shopify/Segment/2' }], pageInfo: { hasNextPage: false, endCursor: null } } } }));
    vi.stubGlobal('fetch', fetch);
    expect(await listShopifySegments(db, 'account')).toHaveLength(2);
    expect(JSON.parse(fetch.mock.calls[1][1].body).variables.after).toBe('next');
  });
  it('resolves all pages to unique existing contacts and drops missing phones', async () => {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(response({ data: { segments: { nodes: [segment], pageInfo: { hasNextPage: false, endCursor: null } } } }))
      .mockResolvedValueOnce(response({ data: { customerSegmentMembers: { edges: [{ node: { defaultPhoneNumber: { phoneNumber: '+1 212 555 1234' } } }, { node: { defaultPhoneNumber: null } }], pageInfo: { hasNextPage: true, endCursor: 'more' } } } }))
      .mockResolvedValueOnce(response({ data: { customerSegmentMembers: { edges: [{ node: { defaultPhoneNumber: { phoneNumber: '12125551234' } } }], pageInfo: { hasNextPage: false, endCursor: null } } } })));
    lookup.mockResolvedValueOnce([{ id: 'contact' }, { id: 'contact' }]);
    expect(await resolveShopifySegmentContactIds(db, 'account', segment.id)).toEqual(['contact']);
    expect(lookup.mock.calls[0][0]).toEqual(['12125551234']);
  });
  it('reports members, missing phones, duplicates and unmatched phones', async () => {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(response({ data: { segments: { nodes: [segment], pageInfo: { hasNextPage: false, endCursor: null } } } }))
      .mockResolvedValueOnce(response({ data: { customerSegmentMembers: { edges: [
        { node: { defaultPhoneNumber: null } },
        { node: { defaultPhoneNumber: { phoneNumber: '+1 212 555 1234' } } },
        { node: { defaultPhoneNumber: { phoneNumber: '12125551234' } } },
        { node: { defaultPhoneNumber: { phoneNumber: '12125559876' } } },
      ], pageInfo: { hasNextPage: false, endCursor: null } } } })));
    lookup.mockResolvedValueOnce([{ id: 'one' }]);
    const result = await resolveShopifySegmentAudience(db, 'account', segment.id);
    expect(result).toEqual({ contactIds: ['one'], breakdown: { members: 4, missingPhone: 1, duplicatePhones: 1, unmatchedPhones: 1, matchedContacts: 1 } });
  });
  it('runs complex segments asynchronously and uses the completed query', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(response({ data: { segments: { nodes: [segment], pageInfo: { hasNextPage: false, endCursor: null } } } }))
      .mockResolvedValueOnce(response({ errors: [{ message: 'Run async', extensions: { code: 'USE_CUSTOMER_SEGMENT_MEMBERS_QUERY_CREATE_MUTATION' } }] }))
      .mockResolvedValueOnce(response({ data: { customerSegmentMembersQueryCreate: { customerSegmentMembersQuery: { id: 'job' }, userErrors: [] } } }))
      .mockResolvedValueOnce(response({ data: { customerSegmentMembersQuery: { done: true } } }))
      .mockResolvedValueOnce(response({ data: { customerSegmentMembers: { edges: [], pageInfo: { hasNextPage: false, endCursor: null } } } }));
    vi.stubGlobal('fetch', fetch);
    lookup.mockResolvedValueOnce([]);
    expect(await resolveShopifySegmentContactIds(db, 'account', segment.id)).toEqual([]);
    expect(JSON.parse(fetch.mock.calls[4][1].body).variables).toMatchObject({ queryId: 'job', segmentId: null });
  });
  it('runs a preset using the store timezone and the same query for async evaluation', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(response({ data: { shop: { ianaTimezone: 'Asia/Kolkata' } } }))
      .mockResolvedValueOnce(response({ errors: [{ message: 'Run async', extensions: { code: 'USE_CUSTOMER_SEGMENT_MEMBERS_QUERY_CREATE_MUTATION' } }] }))
      .mockResolvedValueOnce(response({ data: { customerSegmentMembersQueryCreate: { customerSegmentMembersQuery: { id: 'job' }, userErrors: [] } } }))
      .mockResolvedValueOnce(response({ data: { customerSegmentMembersQuery: { done: true } } }))
      .mockResolvedValueOnce(response({ data: { customerSegmentMembers: { edges: [], pageInfo: { hasNextPage: false, endCursor: null } } } }));
    vi.stubGlobal('fetch', fetch);
    lookup.mockResolvedValueOnce([]);
    await resolveShopifySegmentContactIds(db, 'account', 'preset:recent:30');
    const syncQuery = JSON.parse(fetch.mock.calls[1][1].body).variables.query;
    expect(syncQuery).toMatch(/^last_order_date >= \d{4}-\d{2}-\d{2}$/);
    expect(JSON.parse(fetch.mock.calls[2][1].body).variables.input).toEqual({ query: syncQuery });
  });
  it('fails closed when the selected segment was deleted', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(response({ data: { segments: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } })));
    await expect(resolveShopifySegmentContactIds(db, 'account', segment.id)).rejects.toThrow('no longer available');
    expect(lookup).not.toHaveBeenCalled();
  });
  it('fails rather than returning a partial audience when Shopify errors', async () => {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(response({ data: { segments: { nodes: [segment], pageInfo: { hasNextPage: false, endCursor: null } } } }))
      .mockResolvedValueOnce(response({ errors: [{ message: 'Access denied' }] })));
    await expect(resolveShopifySegmentContactIds(db, 'account', segment.id)).rejects.toThrow('Access denied');
    expect(lookup).not.toHaveBeenCalled();
  });
});
