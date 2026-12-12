import type { SupabaseClient } from '@supabase/supabase-js';
import { fetchAllInChunks } from '@/lib/supabase/fetch-all';
import { normalizePhone } from '@/lib/whatsapp/phone-utils';
import { decrypt } from '@/lib/whatsapp/encryption';
import { normalizeShopDomain } from './normalize-shop';
import { shopifyPresetQuery } from './segment-presets';

// Segmentation uses a supported API version independently of the legacy order integration.
const API_VERSION = '2026-10';

export async function shopifySegmentConnection(db: SupabaseClient, accountId: string) {
  const { data, error } = await db.from('shopify_config')
    .select('shop_domain, access_token, status').eq('account_id', accountId).maybeSingle();
  if (error) throw new Error('Could not load the Shopify connection.');
  if (!data?.shop_domain || !data.access_token || data.status !== 'connected') {
    throw new Error('Connect Shopify to use customer segments.');
  }
  const domain = normalizeShopDomain(data.shop_domain);
  if (!domain) throw new Error('Invalid Shopify store domain.');
  return { domain, token: decrypt(data.access_token) };
}

type ShopifyError = { message?: string; extensions?: { code?: string } };
class SegmentApiError extends Error {
  constructor(message: string, public code?: string) { super(message); }
}
export async function shopifySegmentGraphql<T>(conn: { domain: string; token: string }, query: string, variables: Record<string, unknown>): Promise<T> {
  const request = (token: string) => fetch(`https://${conn.domain}/admin/api/${API_VERSION}/graphql.json`, {
    method: 'POST', cache: 'no-store',
    headers: { 'Content-Type': 'application/json', 'X-Shopify-Access-Token': token },
    body: JSON.stringify({ query, variables }), signal: AbortSignal.timeout(30_000),
  });
  let response = await request(conn.token);
  if (response.status === 401) {
    const { renewStoredShopifyToken } = await import('./token-renewal');
    const renewed = await renewStoredShopifyToken(conn.domain, conn.token);
    if (renewed) { conn.token = renewed; response = await request(renewed); }
  }
  if (!response.ok) throw new Error(`Shopify request failed (${response.status}). Check the connection and permissions.`);
  const body = await response.json() as { data?: T; errors?: ShopifyError[] };
  if (body.errors?.length) throw new SegmentApiError(body.errors.map(e => e.message).join('; '), body.errors[0]?.extensions?.code);
  if (!body.data) throw new Error('Shopify returned an incomplete response.');
  return body.data;
}

type PageInfo = { hasNextPage: boolean; endCursor: string | null };
export interface ShopifySavedSegment { id: string; name: string; query: string; lastEditDate: string }
export async function listShopifySegments(db: SupabaseClient, accountId: string): Promise<ShopifySavedSegment[]> {
  const conn = await shopifySegmentConnection(db, accountId);
  const segments: ShopifySavedSegment[] = [];
  let cursor: string | null = null;
  do {
    const result: { segments: { nodes: ShopifySavedSegment[]; pageInfo: PageInfo } } = await shopifySegmentGraphql(conn,
      `query Segments($after: String) { segments(first: 100, after: $after) { nodes { id name query lastEditDate } pageInfo { hasNextPage endCursor } } }`, { after: cursor });
    segments.push(...result.segments.nodes);
    if (!result.segments.pageInfo.hasNextPage) break;
    const next = result.segments.pageInfo.endCursor;
    if (!next || next === cursor) throw new Error('Shopify segment pagination was incomplete.');
    cursor = next;
  } while (true);
  return segments;
}

export interface ShopifyAudienceBreakdown {
  members: number;
  missingPhone: number;
  duplicatePhones: number;
  unmatchedPhones: number;
  matchedContacts: number;
}

export async function resolveShopifySegmentAudience(db: SupabaseClient, accountId: string, segmentId: string): Promise<{ contactIds: string[]; breakdown: ShopifyAudienceBreakdown }> {
  const conn = await shopifySegmentConnection(db, accountId);
  let presetQuery: string | null = null;
  if (segmentId.startsWith('preset:')) {
    const metadata = await shopifySegmentGraphql<{ shop: { ianaTimezone: string } }>(conn, `query ShopTimezone { shop { ianaTimezone } }`, {});
    presetQuery = shopifyPresetQuery(segmentId, metadata.shop.ianaTimezone);
    if (!presetQuery) throw new Error('Invalid Shopify segment preset.');
  } else {
    if (!/^gid:\/\/shopify\/Segment\/\d+$/.test(segmentId)) throw new Error('Invalid Shopify segment.');
    // Checking the store's current list also prevents a deleted segment from being used.
    const available = await listShopifySegments(db, accountId);
    if (!available.some(s => s.id === segmentId)) throw new Error('This Shopify segment is no longer available. Refresh the segment list.');
  }
  const phones = new Set<string>();
  let members = 0;
  let missingPhone = 0;
  let duplicatePhones = 0;
  let cursor: string | null = null;
  let queryId: string | null = null;
  do {
    let result: { customerSegmentMembers: { edges: { node: { defaultPhoneNumber: { phoneNumber: string } | null } }[]; pageInfo: PageInfo } };
    try {
      result = await shopifySegmentGraphql(conn, `query Members($segmentId: ID, $query: String, $queryId: ID, $after: String) {
        customerSegmentMembers(first: 250, segmentId: $segmentId, query: $query, queryId: $queryId, after: $after) {
          edges { node { defaultPhoneNumber { phoneNumber } } } pageInfo { hasNextPage endCursor }
        }
      }`, { segmentId: queryId || presetQuery ? null : segmentId, query: queryId ? null : presetQuery, queryId, after: cursor });
    } catch (err) {
      if (!(err instanceof SegmentApiError) || err.code !== 'USE_CUSTOMER_SEGMENT_MEMBERS_QUERY_CREATE_MUTATION' || queryId || cursor) throw err;
      const job = await shopifySegmentGraphql<{ customerSegmentMembersQueryCreate: { customerSegmentMembersQuery: { id: string } | null; userErrors: { message: string }[] } }>(conn,
        `mutation CreateMembersQuery($input: CustomerSegmentMembersQueryInput!) { customerSegmentMembersQueryCreate(input: $input) { customerSegmentMembersQuery { id } userErrors { message } } }`, { input: presetQuery ? { query: presetQuery } : { segmentId } });
      const created = job.customerSegmentMembersQueryCreate;
      if (created.userErrors.length || !created.customerSegmentMembersQuery) throw new Error(created.userErrors.map(e => e.message).join('; ') || 'Could not start Shopify segment query.');
      queryId = created.customerSegmentMembersQuery.id;
      let done = false;
      for (let attempt = 0; attempt < 20; attempt++) {
        const state = await shopifySegmentGraphql<{ customerSegmentMembersQuery: { done: boolean } | null }>(conn,
          `query MembersQueryStatus($id: ID!) { customerSegmentMembersQuery(id: $id) { done } }`, { id: queryId });
        if (!state.customerSegmentMembersQuery) throw new Error('Shopify segment query is unavailable.');
        if (state.customerSegmentMembersQuery.done) { done = true; break; }
        await new Promise(resolve => setTimeout(resolve, 1000));
      }
      if (!done) throw new Error('Shopify is still calculating this segment. Please try again.');
      continue;
    }
    for (const { node: member } of result.customerSegmentMembers.edges) {
      const phone = normalizePhone(member.defaultPhoneNumber?.phoneNumber ?? '');
      members++;
      if (phone.length < 8) missingPhone++;
      else if (phones.has(phone)) duplicatePhones++;
      else phones.add(phone);
    }
    const page = result.customerSegmentMembers.pageInfo;
    if (!page.hasNextPage) break;
    if (!page.endCursor || page.endCursor === cursor) throw new Error('Shopify member pagination was incomplete.');
    cursor = page.endCursor;
  } while (true);
  // Exact normalized matches only: fuzzy suffixes can associate a different person.
  const contacts = await fetchAllInChunks<{ id: string }>([...phones], (chunk, from, to) => db.from('contacts').select('id').eq('account_id', accountId).in('phone_normalized', chunk).order('id').range(from, to));
  const contactIds = [...new Set(contacts.map(contact => contact.id))];
  return { contactIds, breakdown: { members, missingPhone, duplicatePhones,
    unmatchedPhones: Math.max(0, phones.size - contactIds.length), matchedContacts: contactIds.length } };
}

export async function resolveShopifySegmentContactIds(db: SupabaseClient, accountId: string, segmentId: string): Promise<string[]> {
  return (await resolveShopifySegmentAudience(db, accountId, segmentId)).contactIds;
}
