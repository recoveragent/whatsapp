import type { SupabaseClient } from '@supabase/supabase-js';
import { normalizePhone, isValidE164 } from '@/lib/whatsapp/phone-utils';
import { shopifySegmentConnection, shopifySegmentGraphql } from './broadcast-segments';
import { readBulkJsonlBatch } from './bulk-customer-jsonl';

export type ShopifyCustomer = { id: string; firstName: string | null; lastName: string | null; defaultPhoneNumber: { phoneNumber: string; whatsAppMarketingConsent: { state: string; updatedAt: string | null } } | null };
const states = new Set(['SUBSCRIBED', 'UNSUBSCRIBED', 'NEVER_SUBSCRIBED', 'PENDING', 'REDACTED']);


type ImportStore = { account_id: string; user_id: string; shop_domain: string };
async function importCustomer(db: SupabaseClient, store: ImportStore, customer: ShopifyCustomer, snapshotAt: string) {
        const phone = normalizePhone(customer.defaultPhoneNumber?.phoneNumber ?? '');
        if (!isValidE164(phone)) {
          const { error: revokeError } = await db.from('shopify_customer_links').update({ whatsapp_consent_state: 'UNKNOWN', synced_at: snapshotAt })
            .eq('account_id', store.account_id).eq('shop_domain', store.shop_domain).eq('customer_gid', customer.id);
          if (revokeError) throw new Error(revokeError.message);
          return;
        }
        const { data: existing, error: readError } = await db.from('contacts').select('id').eq('account_id', store.account_id).eq('phone_normalized', phone).maybeSingle();
        if (readError) throw new Error(readError.message);
        let contactId = existing?.id as string | undefined;
        if (!contactId) {
          const name = [customer.firstName, customer.lastName].filter(Boolean).join(' ') || phone;
          const { data: created, error: insertError } = await db.from('contacts').insert({ account_id: store.account_id, user_id: store.user_id, phone, name }).select('id').single();
          if (insertError && insertError.code !== '23505') throw new Error(insertError.message);
          if (created) contactId = created.id;
          else {
            const { data: raced, error: raceError } = await db.from('contacts').select('id').eq('account_id', store.account_id).eq('phone_normalized', phone).single();
            if (raceError || !raced) throw new Error('Could not match imported contact');
            contactId = raced.id;
          }
        }
        const consent = customer.defaultPhoneNumber?.whatsAppMarketingConsent;
        const { error: linkError } = await db.from('shopify_customer_links').upsert({
          account_id: store.account_id, shop_domain: store.shop_domain, customer_gid: customer.id,
          contact_id: contactId, phone_normalized: phone, whatsapp_consent_state: consent && states.has(consent.state) ? consent.state : 'UNKNOWN',
          whatsapp_consent_updated_at: consent?.updatedAt ?? null, synced_at: snapshotAt,
        }, { onConflict: 'account_id,shop_domain,customer_gid' });
        if (linkError) throw new Error(linkError.message);
}

/** One bounded page per store per cron pass; a lease allows safe retry. */
export async function importDueShopifyCustomers(db: SupabaseClient, now = new Date()): Promise<number> {
  const { data: due, error } = await db.from('shopify_config').select('account_id, user_id, shop_domain, customer_sync_cursor, customer_sync_shop_domain, customer_sync_next_at, customer_bulk_state, customer_bulk_started_at, customer_bulk_operation_id, customer_bulk_offset, customer_bulk_records')
    .eq('status', 'connected').lte('customer_sync_next_at', now.toISOString()).order('customer_sync_next_at').limit(5);
  if (error) throw new Error(`Could not find customer imports: ${error.message}`);
  let pages = 0;
  for (const store of due ?? []) {
    const cursor = store.customer_sync_shop_domain === store.shop_domain ? store.customer_sync_cursor : null;
    const lease = new Date(now.getTime() + 10 * 60_000).toISOString();
    const changedStore = store.customer_sync_shop_domain !== store.shop_domain;
    const { data: claim, error: claimError } = await db.from('shopify_config').update({ customer_sync_next_at: lease, customer_sync_shop_domain: store.shop_domain,
      ...(changedStore ? { customer_sync_cursor: null, customer_bulk_state: null, customer_bulk_started_at: null, customer_bulk_operation_id: null, customer_bulk_offset: 0, customer_bulk_records: 0 } : {}),
    })
      .eq('account_id', store.account_id).eq('shop_domain', store.shop_domain).eq('status', 'connected')
      .eq('customer_sync_next_at', store.customer_sync_next_at).select('account_id').maybeSingle();
    if (claimError) throw new Error(claimError.message);
    if (!claim) continue;
    try {
      const conn = await shopifySegmentConnection(db, store.account_id);
      if (conn.domain !== store.shop_domain) throw new Error('Shop changed during customer import');
      if (await processBulkIfNeeded(db, store, conn, lease)) { pages++; continue; }
      const result = await shopifySegmentGraphql<{ customers: { nodes: ShopifyCustomer[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } } }>(conn,
        `query Customers($after: String) { customers(first: 100, after: $after) { nodes { id firstName lastName defaultPhoneNumber { phoneNumber whatsAppMarketingConsent { state updatedAt } } } pageInfo { hasNextPage endCursor } } }`, { after: cursor });
      if (result.customers.pageInfo.hasNextPage && (!result.customers.pageInfo.endCursor || result.customers.pageInfo.endCursor === cursor)) throw new Error('Incomplete Shopify customer pagination');
      for (const customer of result.customers.nodes) await importCustomer(db, store, customer, new Date().toISOString());
      const complete = !result.customers.pageInfo.hasNextPage;
      const completedAt = new Date();
      const { error: saveError } = await db.from('shopify_config').update({
        customer_sync_cursor: complete ? null : result.customers.pageInfo.endCursor,
        customer_sync_next_at: new Date(completedAt.getTime() + (complete ? 6 * 60 * 60_000 : 60_000)).toISOString(),
        customer_sync_error: null, ...(complete ? { customer_sync_last_completed_at: completedAt.toISOString() } : {}),
      }).eq('account_id', store.account_id).eq('shop_domain', store.shop_domain).eq('status', 'connected').eq('customer_sync_next_at', lease);
      if (saveError) throw new Error(saveError.message);
      pages++;
    } catch (err) {
      console.error('[shopify customer import]', store.account_id, err instanceof Error ? err.message : 'failed');
      const { error: saveError } = await db.from('shopify_config').update({ customer_sync_error: 'Customer import failed; check Shopify permissions and connection.' })
        .eq('account_id', store.account_id).eq('shop_domain', store.shop_domain).eq('customer_sync_next_at', lease);
      if (saveError) throw new Error(saveError.message);
    }
  }
  return pages;
}

const BULK_QUERY = `query WacrmCustomerExport { customers { edges { node { id firstName lastName defaultPhoneNumber { phoneNumber whatsAppMarketingConsent { state updatedAt } } } } } }`;
interface BulkStore extends ImportStore {
  customer_sync_shop_domain: string | null;
  customer_bulk_state: string | null;
  customer_bulk_started_at: string | null;
  customer_bulk_operation_id: string | null;
  customer_bulk_offset: number | string;
  customer_bulk_records: number | string;
}
type ShopifyConnection = { domain: string; token: string };
type BulkOperation = { id: string; status: string; query: string; createdAt: string; errorCode: string | null; url: string | null; fileSize: string | null; rootObjectCount: string };

/** Returns true when the current pass was handled by the bulk workflow. */
async function processBulkIfNeeded(db: SupabaseClient, store: BulkStore, conn: ShopifyConnection, lease: string): Promise<boolean> {
  const sameStore = store.customer_sync_shop_domain === store.shop_domain;
  let state = sameStore ? store.customer_bulk_state : null;
  let started = sameStore ? store.customer_bulk_started_at : null;
  let operationId = sameStore ? store.customer_bulk_operation_id : null;
  const save = async (values: Record<string, unknown>) => {
    const { data, error } = await db.from('shopify_config').update(values).eq('account_id', store.account_id)
      .eq('shop_domain', store.shop_domain).eq('status', 'connected').eq('customer_sync_next_at', lease).select('account_id').maybeSingle();
    if (error || !data) throw new Error('Customer import lease expired');
  };
  const next = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();
  if (!state) {
    const count = await shopifySegmentGraphql<{ customersCount: { count: number; precision: string } }>(conn,
      `query CustomerImportCount { customersCount(limit: 25000) { count precision } }`, {});
    if (count.customersCount.count < 25000 && count.customersCount.precision === 'EXACT') return false;
    started = new Date().toISOString();
    // Persist before sending the non-idempotent mutation. A later pass recovers
    // the operation by query and creation time if the response is lost.
    await save({ customer_bulk_state: 'starting', customer_bulk_started_at: started, customer_bulk_operation_id: null, customer_bulk_offset: 0, customer_bulk_records: 0 });
    state = 'starting';
    const result = await shopifySegmentGraphql<{ bulkOperationRunQuery: { bulkOperation: { id: string } | null; userErrors: { message: string }[] } }>(conn,
      `mutation StartCustomerBulk($query: String!) { bulkOperationRunQuery(query: $query) { bulkOperation { id } userErrors { message } } }`, { query: BULK_QUERY });
    if (result.bulkOperationRunQuery.userErrors.length || !result.bulkOperationRunQuery.bulkOperation) {
      // A rejected request created no operation; reset so it can be retried.
      await save({ customer_bulk_state: null, customer_sync_error: 'Shopify bulk customer export was rejected. Check bulk operation permissions.', customer_sync_next_at: next(60) });
      return true;
    }
    operationId = result.bulkOperationRunQuery.bulkOperation.id;
    await save({ customer_bulk_state: 'running', customer_bulk_operation_id: operationId, customer_sync_error: null, customer_sync_next_at: next(1) });
    return true;
  }
  if (state === 'starting') {
    if (!started) throw new Error('Missing bulk operation start time');
    const matches: { id: string; query: string; createdAt: string }[] = [];
    let cursor: string | null = null;
    const earliest = Date.parse(started) - 5000;
    do {
      const found: { bulkOperations: { nodes: { id: string; query: string; createdAt: string }[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } } } = await shopifySegmentGraphql(conn,
        `query RecoverCustomerBulk($after: String) { bulkOperations(first: 100, sortKey: CREATED_AT, after: $after) { nodes { id query createdAt } pageInfo { hasNextPage endCursor } } }`, { after: cursor });
      for (const op of found.bulkOperations.nodes) {
        if (!Number.isFinite(Date.parse(op.createdAt))) throw new Error('Invalid Shopify operation creation time');
        if (op.query === BULK_QUERY && Date.parse(op.createdAt) >= earliest) matches.push(op);
      }
      if (matches.length > 1) throw new Error('Cannot safely recover Shopify bulk export; multiple operations match');
      const oldest = found.bulkOperations.nodes.at(-1);
      if (!found.bulkOperations.pageInfo.hasNextPage || (oldest && Date.parse(oldest.createdAt) < earliest)) break;
      const nextCursor = found.bulkOperations.pageInfo.endCursor;
      if (!nextCursor || nextCursor === cursor) throw new Error('Shopify bulk operation pagination was incomplete');
      cursor = nextCursor;
    } while (true);
    if (!matches.length) {
      // A crashed process may have stopped before submitting the mutation.
      // Leave time for Shopify's operation list to become consistent.
      if (Date.now() - Date.parse(started) < 15 * 60_000) throw new Error('Waiting to recover Shopify bulk export');
      await save({ customer_bulk_state: null, customer_bulk_started_at: null, customer_sync_error: 'Restarting an interrupted Shopify bulk export.', customer_sync_next_at: next(1) });
      return true;
    }
    operationId = matches[0]!.id;
    await save({ customer_bulk_state: 'running', customer_bulk_operation_id: operationId, customer_sync_error: null, customer_sync_next_at: next(1) });
    return true;
  }
  if (!operationId) throw new Error('Missing Shopify bulk operation ID');
  const result = await shopifySegmentGraphql<{ bulkOperation: BulkOperation | null }>(conn,
    `query CustomerBulkStatus($id: ID!) { bulkOperation(id: $id) { id status query createdAt errorCode url fileSize rootObjectCount } }`, { id: operationId });
  const op = result.bulkOperation;
  if (!op || op.query !== BULK_QUERY) throw new Error('Shopify bulk export is unavailable or does not match');
  if (['CREATED', 'RUNNING', 'CANCELING'].includes(op.status)) {
    await save({ customer_sync_next_at: next(1), customer_sync_error: null });
    return true;
  }
  if (op.status !== 'COMPLETED') {
    await save({ customer_bulk_state: null, customer_bulk_operation_id: null, customer_sync_error: 'Shopify bulk customer export failed.', customer_sync_next_at: next(60) });
    return true;
  }
  if (!/^\d+$/.test(String(op.rootObjectCount)) || (op.fileSize !== null && !/^\d+$/.test(String(op.fileSize))) || !Number.isFinite(Date.parse(op.createdAt))) {
    throw new Error('Invalid Shopify bulk export metadata');
  }
  const total = Number(op.rootObjectCount);
  const size = op.fileSize == null ? 0 : Number(op.fileSize);
  const offset = Number(store.customer_bulk_offset);
  const processed = Number(store.customer_bulk_records);
  if (![total, size, offset, processed].every(Number.isSafeInteger) || total < 0 || size < 0 || offset < 0 || processed < 0) throw new Error('Invalid Shopify bulk export metadata');
  if (size === 0 && total !== 0) throw new Error('Shopify bulk export is incomplete');
  if (offset === size && processed !== total) throw new Error('Shopify bulk export record count mismatch');
  let records: Record<string, unknown>[] = [];
  let nextOffset = offset;
  let complete = offset === size;
  if (!complete) {
    if (!op.url) {
      if (Date.now() - Date.parse(op.createdAt) >= 7 * 24 * 60 * 60_000) {
        await save({ customer_bulk_state: null, customer_bulk_started_at: null, customer_bulk_operation_id: null,
          customer_bulk_offset: 0, customer_bulk_records: 0, customer_sync_error: 'Shopify export expired; restarting import.', customer_sync_next_at: next(1) });
        return true;
      }
      throw new Error('Shopify bulk export URL unavailable');
    }
    const url = new URL(op.url);
    if (url.protocol !== 'https:' || url.username || url.password || !(url.hostname === 'storage.googleapis.com' || url.hostname.endsWith('.storage.googleapis.com') || url.hostname.endsWith('.shopify.com'))) throw new Error('Invalid Shopify bulk export URL');
    const response = await fetch(url, { headers: { Range: `bytes=${offset}-`, 'Accept-Encoding': 'identity' }, redirect: 'error', signal: AbortSignal.timeout(45_000) });
    if ((response.status === 403 || response.status === 404) && Date.now() - Date.parse(op.createdAt) >= 7 * 24 * 60 * 60_000) {
      await save({ customer_bulk_state: null, customer_bulk_started_at: null, customer_bulk_operation_id: null,
        customer_bulk_offset: 0, customer_bulk_records: 0, customer_sync_error: 'Shopify export expired; restarting import.', customer_sync_next_at: next(1) });
      return true;
    }
    const batch = await readBulkJsonlBatch(response, offset, size, 1000);
    records = batch.records; nextOffset = batch.nextOffset; complete = batch.complete;
    if (complete && processed + records.length !== total) throw new Error('Shopify bulk export record count mismatch');
    // Only commit the checkpoint after the full batch is written. Replays are idempotent.
    for (const customer of records) await importCustomer(db, store, customer as ShopifyCustomer, op.createdAt);
  }
  await save(complete ? {
    customer_bulk_state: null, customer_bulk_started_at: null, customer_bulk_operation_id: null, customer_bulk_offset: 0, customer_bulk_records: 0,
    customer_sync_cursor: null, customer_sync_last_completed_at: new Date().toISOString(), customer_sync_error: null, customer_sync_next_at: next(360),
  } : { customer_bulk_offset: nextOffset, customer_bulk_records: processed + records.length, customer_sync_error: null, customer_sync_next_at: next(1) });
  return true;
}
