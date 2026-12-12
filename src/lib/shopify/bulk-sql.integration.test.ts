import { describe, expect, it, vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { readFile } from 'node:fs/promises';
import type { SupabaseClient } from '@supabase/supabase-js';
import { importDueShopifyCustomers } from './customer-import';
import { isMarketingAllowed } from '@/lib/whatsapp/marketing-consent';
const shopify = vi.hoisted(() => ({ connection: vi.fn(), graphql: vi.fn() }));
vi.mock('./broadcast-segments', () => ({ shopifySegmentConnection: shopify.connection, shopifySegmentGraphql: shopify.graphql }));

// Minimal SQL-backed adapter for the PostgREST operations used by the import.
function sqlAdapter(db: PGlite): SupabaseClient {
  return { from(table: string) {
    const predicates: string[] = []; const values: unknown[] = []; let operation = 'select';
    let patch: Record<string, unknown> = {}; let mode = 'many'; let limit = ''; let order = '';
    const field = (s: string) => { if (!/^[a-z_]+$/.test(s)) throw new Error('Invalid field'); return `"${s}"`; };
    const q = {
      select: () => q,
      eq: (key: string, value: unknown) => { values.push(value); predicates.push(`${field(key)} = $${values.length}`); return q; },
      lte: (key: string, value: unknown) => { values.push(value); predicates.push(`${field(key)} <= $${values.length}`); return q; },
      in: (key: string, value: unknown[]) => { values.push(value); predicates.push(`${field(key)} = ANY($${values.length})`); return q; },
      order: (key: string) => { order = ` ORDER BY ${field(key)}`; return q; },
      limit: (n: number) => { limit = ` LIMIT ${Number(n)}`; return q; },
      update: (value: Record<string, unknown>) => { operation = 'update'; patch = value; return q; },
      insert: (value: Record<string, unknown>) => { operation = 'insert'; patch = value; return q; },
      upsert: (value: Record<string, unknown>) => { operation = 'upsert'; patch = value; return q; },
      maybeSingle: () => { mode = 'one'; return q; }, single: () => { mode = 'one'; return q; },
      then(resolve: (value: unknown) => unknown) {
        const run = async () => {
          const where = predicates.length ? ` WHERE ${predicates.join(' AND ')}` : '';
          const entries = Object.entries(patch); const params = [...values];
          let sql: string;
          if (operation === 'select') sql = `SELECT * FROM ${field(table)}${where}${order}${limit}`;
          else if (operation === 'update') {
            const assignments = entries.map(([key, value]) => { params.push(value); return `${field(key)} = $${params.length}`; });
            sql = `UPDATE ${field(table)} SET ${assignments.join(',')} ${where} RETURNING *`;
          } else {
            const placeholders = entries.map(([, value]) => { params.push(value); return `$${params.length}`; });
            const conflict = operation === 'upsert' ? ` ON CONFLICT (account_id,shop_domain,customer_gid) DO UPDATE SET ${entries.filter(([key]) => !['account_id','shop_domain','customer_gid'].includes(key)).map(([key]) => `${field(key)} = excluded.${field(key)}`).join(',')}` : '';
            sql = `INSERT INTO ${field(table)} (${entries.map(([key]) => field(key)).join(',')}) VALUES (${placeholders.join(',')})${conflict} RETURNING *`;
          }
          try { const result = await db.query(sql, params); return { data: mode === 'one' ? result.rows[0] ?? null : result.rows, error: null }; }
          catch (error) { return { data: null, error }; }
        };
        return run().then(resolve);
      },
    };
    return q;
  } } as unknown as SupabaseClient;
}

describe('bulk import with database and consent', () => {
  it('persists Shopify consent and suppresses an opted-out number', async () => {
    const sql = new PGlite();
    try {
      await sql.exec(`create role anon; create role authenticated; create role service_role;
        create table public.accounts(id uuid primary key);
        create table public.contacts(id uuid primary key default gen_random_uuid(), account_id uuid, user_id uuid, phone text, name text, phone_normalized text generated always as (regexp_replace(phone,'[^0-9]','','g')) stored);
        create table public.conversations(id uuid primary key, account_id uuid, contact_id uuid);
        create table public.messages(conversation_id uuid, sender_type text, content_text text, interactive_reply_id text, created_at timestamptz);
        create unique index contacts_phone_key on public.contacts(account_id, phone_normalized);
        create table public.shopify_config(account_id uuid primary key, user_id uuid, shop_domain text, status text);
        create function public.is_account_member(uuid) returns boolean language sql as $$select true$$;
        insert into public.accounts values ('00000000-0000-0000-0000-000000000003');
        insert into public.contacts(id,account_id,phone) values ('00000000-0000-0000-0000-000000000004','00000000-0000-0000-0000-000000000003','+91 99999 99999');
        insert into public.conversations values ('00000000-0000-0000-0000-000000000005','00000000-0000-0000-0000-000000000003','00000000-0000-0000-0000-000000000004');
        insert into public.messages values ('00000000-0000-0000-0000-000000000005','customer','STOP',null,now());`);
      await sql.exec(await readFile('supabase/migrations/20261212111318_shopify_customers_whatsapp_consent.sql', 'utf8'));
      expect(await isMarketingAllowed(sqlAdapter(sql), '00000000-0000-0000-0000-000000000003', '919999999999')).toBe(false);
      await sql.exec(await readFile('supabase/migrations/20261212111328_shopify_customer_bulk_import.sql', 'utf8'));
      await sql.exec(await readFile('supabase/migrations/20261212111318_shopify_customers_whatsapp_consent.sql', 'utf8'));
      await sql.exec(await readFile('supabase/migrations/20261212111328_shopify_customer_bulk_import.sql', 'utf8'));
      await sql.exec(`insert into public.accounts values ('00000000-0000-0000-0000-000000000001');
        insert into public.shopify_config(account_id,user_id,shop_domain,status,customer_sync_shop_domain,customer_sync_next_at) values ('00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000002','test.myshopify.com','connected','test.myshopify.com','2020-01-01')`);
      const db = sqlAdapter(sql);
      const account = '00000000-0000-0000-0000-000000000001';
      const snapshot = new Date(Date.now() - 1000).toISOString();
      const customer = { id: 'gid://shopify/Customer/1', firstName: 'A', lastName: null, defaultPhoneNumber: { phoneNumber: '+919999999999', whatsAppMarketingConsent: { state: 'SUBSCRIBED', updatedAt: snapshot } } };
      const content = Buffer.from(JSON.stringify(customer) + '\n'); let exportQuery = '';
      shopify.connection.mockResolvedValue({ domain: 'test.myshopify.com', token: 'token' });
      shopify.graphql.mockImplementation(async (_c, query: string, vars: Record<string, unknown>) => {
        if (query.includes('CustomerImportCount')) return { customersCount: { count: 25000, precision: 'AT_LEAST' } };
        if (query.includes('StartCustomerBulk')) { exportQuery = String(vars.query); return { bulkOperationRunQuery: { bulkOperation: { id: 'gid://shopify/BulkOperation/1' }, userErrors: [] } }; }
        if (query.includes('CustomerBulkStatus')) return { bulkOperation: { id: 'gid://shopify/BulkOperation/1', status: 'COMPLETED', query: exportQuery, createdAt: snapshot, url: 'https://storage.googleapis.com/export', fileSize: String(content.length), rootObjectCount: '1' } };
        throw new Error('Unexpected Shopify request');
      });
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(content)));
      expect(await importDueShopifyCustomers(db)).toBe(1);
      expect(await importDueShopifyCustomers(db, new Date(Date.now() + 120000))).toBe(1);
      expect(await isMarketingAllowed(db, account, '919999999999')).toBe(true);
      await sql.query('insert into public.whatsapp_marketing_opt_outs(account_id, phone_normalized, source) values ($1,$2,$3)', [account, '919999999999', 'test']);
      expect(await isMarketingAllowed(db, account, '919999999999')).toBe(false);
      await sql.exec("update public.shopify_customer_links set whatsapp_consent_state='UNSUBSCRIBED', synced_at=now() + interval '1 hour'");
      await sql.exec("update public.shopify_customer_links set whatsapp_consent_state='SUBSCRIBED', synced_at=now()");
      expect((await sql.query<{ whatsapp_consent_state: string }>('select whatsapp_consent_state from public.shopify_customer_links')).rows[0].whatsapp_consent_state).toBe('UNSUBSCRIBED');
    } finally { vi.unstubAllGlobals(); await sql.close(); }
  }, 30000);
});
