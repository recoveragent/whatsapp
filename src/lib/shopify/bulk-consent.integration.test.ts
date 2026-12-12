import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { importDueShopifyCustomers } from './customer-import';
import { isMarketingAllowed } from '@/lib/whatsapp/marketing-consent';
import { deliverBroadcast } from '@/lib/whatsapp/broadcast-core';
const api = vi.hoisted(() => ({ connection: vi.fn(), graphql: vi.fn(), send: vi.fn() }));
vi.mock('./broadcast-segments', () => ({ shopifySegmentConnection: api.connection, shopifySegmentGraphql: api.graphql }));
vi.mock('@/lib/whatsapp/recoverable-template-send', () => ({ sendTemplateMessage: api.send }));
type Row = Record<string, unknown>;
function fixture() {
  const tables: Record<string, Row[]> = {
    shopify_config: [{ account_id: 'account', user_id: 'owner', shop_domain: 'test.myshopify.com', status: 'connected', customer_sync_cursor: null, customer_sync_shop_domain: 'test.myshopify.com', customer_sync_next_at: '2026-01-01T00:00:00Z', customer_bulk_state: null, customer_bulk_offset: 0, customer_bulk_records: 0 }],
    contacts: [], shopify_customer_links: [], whatsapp_marketing_opt_outs: [],
    broadcast_recipients: [{ id: 'recipient', broadcast_id: 'broadcast', status: 'pending' }], broadcasts: [{ id: 'broadcast', status: 'sending' }],
  };
  let ids = 0;
  const db = { from(table: string) {
    const filters: ((row: Row) => boolean)[] = [];
    let patch: Row | null = null; let insertion: Row | null = null; let upsert = false;
    let mode: 'many' | 'one' = 'many';
    const run = () => {
      const target = tables[table]; if (!target) throw new Error(`Unexpected table ${table}`);
      if (insertion) {
        let row = upsert ? target.find(r => r.account_id === insertion!.account_id && r.shop_domain === insertion!.shop_domain && r.customer_gid === insertion!.customer_gid) : undefined;
        if (row) Object.assign(row, insertion);
        else { row = { id: `row-${++ids}`, ...insertion }; target.push(row); }
        if (table === 'contacts') row.phone_normalized = row.phone;
        return [row];
      }
      const rows = target.filter(row => filters.every(f => f(row)));
      if (patch) rows.forEach(row => Object.assign(row, patch));
      return rows;
    };
    const q = {
      select: () => q, order: () => q, limit: () => q,
      eq: (key: string, value: unknown) => (filters.push(row => row[key] === value), q),
      lte: (key: string, value: string) => (filters.push(row => String(row[key]) <= value), q),
      in: (key: string, values: unknown[]) => (filters.push(row => values.includes(row[key])), q),
      update: (value: Row) => (patch = value, q), insert: (value: Row) => (insertion = value, q),
      upsert: (value: Row) => (insertion = value, upsert = true, q),
      maybeSingle: () => (mode = 'one', q), single: () => (mode = 'one', q),
      then(resolve: (x: unknown) => unknown) { const rows = run(); return Promise.resolve(resolve({ data: mode === 'one' ? rows[0] ?? null : rows, count: rows.length, error: null })); },
    };
    return q;
  } } as unknown as SupabaseClient;
  return { db, tables };
}
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });

describe('bulk import to WhatsApp consent', () => {
  it('resumes a large export without skipping customers at a batch boundary', async () => {
    const { db, tables } = fixture();
    const snapshot = new Date(Date.now() - 1000).toISOString();
    const customers = Array.from({ length: 1001 }, (_, i) => ({ id: `gid://shopify/Customer/${i + 1}`, firstName: 'A', lastName: null, defaultPhoneNumber: { phoneNumber: `91${String(6000000000 + i)}`, whatsAppMarketingConsent: { state: 'SUBSCRIBED', updatedAt: snapshot } } }));
    const file = Buffer.from(customers.map(customer => JSON.stringify(customer)).join('\n') + '\n');
    api.connection.mockResolvedValue({ domain: 'test.myshopify.com', token: 'token' });
    let submittedQuery = '';
    api.graphql.mockImplementation(async (_c, query: string, vars: Record<string, unknown>) => {
      if (query.includes('CustomerImportCount')) return { customersCount: { count: 25000, precision: 'AT_LEAST' } };
      if (query.includes('StartCustomerBulk')) { submittedQuery = String(vars.query); return { bulkOperationRunQuery: { bulkOperation: { id: 'gid://shopify/BulkOperation/2' }, userErrors: [] } }; }
      if (query.includes('CustomerBulkStatus')) return { bulkOperation: { id: 'gid://shopify/BulkOperation/2', status: 'COMPLETED', query: submittedQuery, createdAt: snapshot, url: 'https://storage.googleapis.com/export', fileSize: String(file.length), rootObjectCount: '1001' } };
      throw new Error('Unexpected Shopify request');
    });
    const fetchMock = vi.fn(async (_url: unknown, init: { headers: { Range: string } }) => {
      const offset = Number(init.headers.Range.match(/bytes=(\d+)-/)?.[1]);
      return new Response(file.subarray(offset), { status: 206, headers: { 'content-range': `bytes ${offset}-${file.length - 1}/${file.length}` } });
    });
    vi.stubGlobal('fetch', fetchMock);
    const later = new Date(Date.now() + 120000);
    expect(await importDueShopifyCustomers(db)).toBe(1);
    expect(await importDueShopifyCustomers(db, later)).toBe(1);
    expect(tables.shopify_customer_links).toHaveLength(1000);
    expect(await importDueShopifyCustomers(db, later)).toBe(1);
    expect(tables.shopify_customer_links).toHaveLength(1001);
    expect(new Set(tables.shopify_customer_links.map(row => row.customer_gid)).size).toBe(1001);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(tables.shopify_config[0].customer_bulk_state).toBeNull();
  }, 30000);
  it('imports a subscribed customer, then suppresses delivery after opt-out', async () => {
    const { db, tables } = fixture();
    const snapshot = new Date(Date.now() - 1000).toISOString();
    const customer = { id: 'gid://shopify/Customer/1', firstName: 'A', lastName: null, defaultPhoneNumber: { phoneNumber: '+919999999999', whatsAppMarketingConsent: { state: 'SUBSCRIBED', updatedAt: snapshot } } };
    const file = Buffer.from(JSON.stringify(customer) + '\n');
    api.connection.mockResolvedValue({ domain: 'test.myshopify.com', token: 'token' });
    let submittedQuery = '';
    api.graphql.mockImplementation(async (_conn, query: string, variables: Record<string, unknown>) => {
      if (query.includes('CustomerImportCount')) return { customersCount: { count: 25000, precision: 'AT_LEAST' } };
      if (query.includes('StartCustomerBulk')) { submittedQuery = String(variables.query); return { bulkOperationRunQuery: { bulkOperation: { id: 'gid://shopify/BulkOperation/1' }, userErrors: [] } }; }
      if (query.includes('CustomerBulkStatus')) return { bulkOperation: { id: 'gid://shopify/BulkOperation/1', status: 'COMPLETED', query: submittedQuery, createdAt: snapshot, errorCode: null, url: 'https://storage.googleapis.com/export', fileSize: String(file.length), rootObjectCount: '1' } };
      throw new Error('Unexpected Shopify request');
    });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(file)));
    expect(await importDueShopifyCustomers(db)).toBe(1);
    expect(await importDueShopifyCustomers(db, new Date(Date.now() + 120000))).toBe(1);
    expect(tables.contacts).toHaveLength(1);
    expect(tables.shopify_customer_links[0]).toMatchObject({ account_id: 'account', whatsapp_consent_state: 'SUBSCRIBED', synced_at: snapshot });
    expect(await isMarketingAllowed(db, 'account', '919999999999')).toBe(true);
    tables.whatsapp_marketing_opt_outs.push({ account_id: 'account', phone_normalized: '919999999999' });
    expect(await isMarketingAllowed(db, 'account', '919999999999')).toBe(false);
    await deliverBroadcast(db, { accountId: 'account', broadcastId: 'broadcast', templateName: 'offer', templateLanguage: 'en', phoneNumberId: 'number', accessToken: 'token', templateRow: null, planned: [{ recipientRowId: 'recipient', phone: '919999999999', params: [] }], rejected: 0 });
    expect(api.send).not.toHaveBeenCalled();
    expect(tables.broadcast_recipients[0]).toMatchObject({ status: 'failed', error_message: 'WhatsApp marketing opt-out recorded or check unavailable' });
  });
});
