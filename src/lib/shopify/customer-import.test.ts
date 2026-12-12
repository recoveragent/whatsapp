import { beforeEach, describe, expect, it, vi } from 'vitest';
import { importDueShopifyCustomers } from './customer-import';
const shopify = vi.hoisted(() => ({ connection: vi.fn(), graphql: vi.fn() }));
vi.mock('./broadcast-segments', () => ({ shopifySegmentConnection: shopify.connection, shopifySegmentGraphql: shopify.graphql }));
function fixture(overrides: Record<string, unknown> = {}, failLink = false) {
  const writes: { table: string; action: string; value: Record<string, unknown> }[] = [];
  const store = { account_id: 'account', user_id: 'owner', shop_domain: 'test.myshopify.com', customer_sync_cursor: null, customer_sync_shop_domain: 'test.myshopify.com', customer_sync_next_at: '2026-01-01T00:00:00Z', ...overrides };
  const db = { from: (table: string) => {
    let action = 'read';
    const q: Record<string, unknown> = {};
    q.select = () => q; q.eq = () => q; q.lte = () => q; q.order = () => q;
    q.limit = async () => ({ data: [store], error: null });
    q.update = (value: Record<string, unknown>) => { action = 'update'; writes.push({ table, action, value }); return q; };
    q.insert = (value: Record<string, unknown>) => { action = 'insert'; writes.push({ table, action, value }); return q; };
    q.upsert = (value: Record<string, unknown>) => { action = 'upsert'; writes.push({ table, action, value }); return q; };
    q.maybeSingle = async () => ({ data: table === 'shopify_config' ? { account_id: 'account' } : null, error: null });
    q.single = async () => ({ data: { id: 'contact' }, error: null });
    q.then = (resolve: (x: unknown) => unknown) => Promise.resolve(resolve({ error: failLink && table === 'shopify_customer_links' && action === 'upsert' ? { message: 'database unavailable' } : null }));
    return q;
  } };
  return { db: db as never, writes };
}
beforeEach(() => { vi.clearAllMocks(); shopify.connection.mockResolvedValue({ domain: 'test.myshopify.com', token: 'secret' }); });
describe('Shopify customer import', () => {
  it('imports a page and records WhatsApp consent without changing opt-outs', async () => {
    const f = fixture();
    shopify.graphql.mockResolvedValueOnce({ customersCount: { count: 2, precision: 'EXACT' } }).mockResolvedValueOnce({ customers: { nodes: [{ id: 'gid://shopify/Customer/1', firstName: 'A', lastName: null, defaultPhoneNumber: { phoneNumber: '+919999999999', whatsAppMarketingConsent: { state: 'SUBSCRIBED', updatedAt: null } } }], pageInfo: { hasNextPage: true, endCursor: 'next' } } });
    expect(await importDueShopifyCustomers(f.db, new Date('2026-01-01T00:00:00Z'))).toBe(1);
    expect(f.writes).toContainEqual(expect.objectContaining({ table: 'shopify_customer_links', value: expect.objectContaining({ account_id: 'account', contact_id: 'contact', whatsapp_consent_state: 'SUBSCRIBED' }) }));
    expect(f.writes).toContainEqual(expect.objectContaining({ table: 'shopify_config', value: expect.objectContaining({ customer_sync_cursor: 'next' }) }));
    expect(f.writes.some(w => w.table === 'whatsapp_marketing_opt_outs')).toBe(false);
  });
  it('starts a bulk export for a large store and persists its operation', async () => {
    const f = fixture();
    shopify.graphql.mockResolvedValueOnce({ customersCount: { count: 25000, precision: 'AT_LEAST' } })
      .mockResolvedValueOnce({ bulkOperationRunQuery: { bulkOperation: { id: 'gid://shopify/BulkOperation/1' }, userErrors: [] } });
    expect(await importDueShopifyCustomers(f.db, new Date('2026-01-01T00:00:00Z'))).toBe(1);
    expect(f.writes).toContainEqual(expect.objectContaining({ table: 'shopify_config', value: expect.objectContaining({ customer_bulk_state: 'starting' }) }));
    expect(f.writes).toContainEqual(expect.objectContaining({ table: 'shopify_config', value: expect.objectContaining({ customer_bulk_state: 'running', customer_bulk_operation_id: 'gid://shopify/BulkOperation/1' }) }));
  });
  it('recovers a submitted export when the initial response was lost', async () => {
    const started = new Date(Date.now() - 1000).toISOString();
    const f = fixture({ customer_bulk_state: 'starting', customer_bulk_started_at: started });
    shopify.graphql.mockResolvedValueOnce({ bulkOperations: { nodes: [{ id: 'gid://shopify/BulkOperation/2', query: 'query WacrmCustomerExport { customers { edges { node { id firstName lastName defaultPhoneNumber { phoneNumber whatsAppMarketingConsent { state updatedAt } } } } } }', createdAt: started }], pageInfo: { hasNextPage: false } } });
    expect(await importDueShopifyCustomers(f.db, new Date('2026-01-01T00:00:00Z'))).toBe(1);
    expect(f.writes).toContainEqual(expect.objectContaining({ value: expect.objectContaining({ customer_bulk_state: 'running', customer_bulk_operation_id: 'gid://shopify/BulkOperation/2' }) }));
  });
  it('never imports a partial or failed Shopify export', async () => {
    const f = fixture({ customer_bulk_state: 'running', customer_bulk_operation_id: 'gid://shopify/BulkOperation/1', customer_bulk_offset: 0, customer_bulk_records: 0 });
    shopify.graphql.mockResolvedValueOnce({ bulkOperation: { id: 'gid://shopify/BulkOperation/1', status: 'FAILED', query: 'query WacrmCustomerExport { customers { edges { node { id firstName lastName defaultPhoneNumber { phoneNumber whatsAppMarketingConsent { state updatedAt } } } } } }', createdAt: new Date().toISOString() } });
    expect(await importDueShopifyCustomers(f.db, new Date('2026-01-01T00:00:00Z'))).toBe(1);
    expect(f.writes.some(w => w.table === 'shopify_customer_links')).toBe(false);
    expect(f.writes).toContainEqual(expect.objectContaining({ value: expect.objectContaining({ customer_sync_error: 'Shopify bulk customer export failed.' }) }));
  });
  it('imports completed bulk records using the export snapshot timestamp', async () => {
    const f = fixture({ customer_bulk_state: 'running', customer_bulk_operation_id: 'gid://shopify/BulkOperation/1', customer_bulk_offset: 0, customer_bulk_records: 0 });
    const customer = { id: 'gid://shopify/Customer/1', firstName: 'A', lastName: null, defaultPhoneNumber: { phoneNumber: '+919999999999', whatsAppMarketingConsent: { state: 'SUBSCRIBED', updatedAt: null } } };
    const content = Buffer.from(JSON.stringify(customer) + '\n');
    shopify.graphql.mockResolvedValueOnce({ bulkOperation: { id: 'gid://shopify/BulkOperation/1', status: 'COMPLETED', query: 'query WacrmCustomerExport { customers { edges { node { id firstName lastName defaultPhoneNumber { phoneNumber whatsAppMarketingConsent { state updatedAt } } } } } }', createdAt: '2026-01-01T00:00:00Z', errorCode: null, url: 'https://storage.googleapis.com/example', fileSize: String(content.length), rootObjectCount: '1' } });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(content)));
    try {
      expect(await importDueShopifyCustomers(f.db, new Date('2026-01-01T00:00:00Z'))).toBe(1);
      expect(f.writes).toContainEqual(expect.objectContaining({ table: 'shopify_customer_links', value: expect.objectContaining({ whatsapp_consent_state: 'SUBSCRIBED', synced_at: '2026-01-01T00:00:00Z' }) }));
      expect(f.writes).toContainEqual(expect.objectContaining({ table: 'shopify_config', value: expect.objectContaining({ customer_bulk_state: null, customer_bulk_operation_id: null }) }));
    } finally { vi.unstubAllGlobals(); }
  });
  it('rejects an export whose customer count does not match', async () => {
    const f = fixture({ customer_bulk_state: 'running', customer_bulk_operation_id: 'gid://shopify/BulkOperation/1', customer_bulk_offset: 0, customer_bulk_records: 0 });
    const content = Buffer.from(JSON.stringify({ id: 'gid://shopify/Customer/1' }) + '\n');
    shopify.graphql.mockResolvedValueOnce({ bulkOperation: { id: 'gid://shopify/BulkOperation/1', status: 'COMPLETED', query: 'query WacrmCustomerExport { customers { edges { node { id firstName lastName defaultPhoneNumber { phoneNumber whatsAppMarketingConsent { state updatedAt } } } } } }', createdAt: new Date().toISOString(), url: 'https://storage.googleapis.com/example', fileSize: String(content.length), rootObjectCount: '2' } });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(content)));
    try {
      expect(await importDueShopifyCustomers(f.db, new Date('2026-01-01T00:00:00Z'))).toBe(0);
      expect(f.writes.some(w => w.table === 'shopify_customer_links')).toBe(false);
      expect(f.writes.some(w => w.table === 'shopify_config' && 'customer_sync_last_completed_at' in w.value)).toBe(false);
    } finally { vi.unstubAllGlobals(); }
  });
  it('restarts a completed export when its signed URL has expired', async () => {
    const f = fixture({ customer_bulk_state: 'running', customer_bulk_operation_id: 'gid://shopify/BulkOperation/1', customer_bulk_offset: 0, customer_bulk_records: 0 });
    shopify.graphql.mockResolvedValueOnce({ bulkOperation: { id: 'gid://shopify/BulkOperation/1', status: 'COMPLETED', query: 'query WacrmCustomerExport { customers { edges { node { id firstName lastName defaultPhoneNumber { phoneNumber whatsAppMarketingConsent { state updatedAt } } } } } }', createdAt: '2020-01-01T00:00:00Z', url: 'https://storage.googleapis.com/example', fileSize: '100', rootObjectCount: '1' } });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 403 })));
    try {
      expect(await importDueShopifyCustomers(f.db, new Date('2026-01-01T00:00:00Z'))).toBe(1);
      expect(f.writes).toContainEqual(expect.objectContaining({ value: expect.objectContaining({ customer_bulk_state: null, customer_bulk_offset: 0, customer_sync_error: 'Shopify export expired; restarting import.' }) }));
    } finally { vi.unstubAllGlobals(); }
  });
  it('does not commit a bulk checkpoint when a contact write fails', async () => {
    const f = fixture({ customer_bulk_state: 'running', customer_bulk_operation_id: 'gid://shopify/BulkOperation/1', customer_bulk_offset: 0, customer_bulk_records: 0 }, true);
    const customer = { id: 'gid://shopify/Customer/1', firstName: 'A', lastName: null, defaultPhoneNumber: { phoneNumber: '+919999999999', whatsAppMarketingConsent: { state: 'SUBSCRIBED', updatedAt: null } } };
    const content = Buffer.from(JSON.stringify(customer) + '\n');
    shopify.graphql.mockResolvedValueOnce({ bulkOperation: { id: 'gid://shopify/BulkOperation/1', status: 'COMPLETED', query: 'query WacrmCustomerExport { customers { edges { node { id firstName lastName defaultPhoneNumber { phoneNumber whatsAppMarketingConsent { state updatedAt } } } } } }', createdAt: '2026-01-01T00:00:00Z', url: 'https://storage.googleapis.com/example', fileSize: String(content.length), rootObjectCount: '1' } });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(content)));
    try {
      expect(await importDueShopifyCustomers(f.db, new Date('2026-01-01T00:00:00Z'))).toBe(0);
      expect(f.writes.some(w => w.table === 'shopify_config' && 'customer_sync_last_completed_at' in w.value)).toBe(false);
      expect(f.writes.some(w => w.table === 'shopify_config' && 'customer_bulk_offset' in w.value)).toBe(false);
    } finally { vi.unstubAllGlobals(); }
  });
  it('does not advance the cursor after an incomplete Shopify page', async () => {
    const f = fixture(); shopify.graphql.mockResolvedValueOnce({ customersCount: { count: 2, precision: 'EXACT' } }).mockResolvedValueOnce({ customers: { nodes: [], pageInfo: { hasNextPage: true, endCursor: null } } });
    expect(await importDueShopifyCustomers(f.db, new Date('2026-01-01T00:00:00Z'))).toBe(0);
    expect(f.writes.some(w => 'customer_sync_cursor' in w.value)).toBe(false);
    expect(f.writes.some(w => 'customer_sync_error' in w.value)).toBe(true);
  });
});
