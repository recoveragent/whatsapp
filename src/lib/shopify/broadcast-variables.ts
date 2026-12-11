import type { SupabaseClient } from '@supabase/supabase-js';
import { fetchAllInChunks } from '@/lib/supabase/fetch-all';

export const SHOPIFY_BROADCAST_FIELDS = [
  { value: 'order_number', label: 'Latest order number' },
  { value: 'total_price', label: 'Latest order total' },
  { value: 'currency', label: 'Latest order currency' },
  { value: 'product_title', label: 'Latest order products' },
  { value: 'payment_status', label: 'Latest order payment status' },
  { value: 'fulfillment_status', label: 'Latest order fulfillment status' },
  { value: 'tracking_number', label: 'Latest order tracking number' },
  { value: 'tracking_url', label: 'Latest order tracking link' },
  { value: 'order_status_url', label: 'Latest order status link' },
] as const;

export type ShopifyBroadcastValues = Record<string, string | null>;
type OrderRow = ShopifyBroadcastValues & { contact_id: string; ordered_at: string | null; created_at: string; id: string };

export async function fetchShopifyBroadcastValues(db: SupabaseClient, accountId: string, contactIds: string[]) {
  const rows = await fetchAllInChunks<OrderRow>(contactIds, (chunk, from, to) =>
    db.from('shopify_orders')
      .select('id,contact_id,ordered_at,created_at,order_number,total_price,currency,product_title,payment_status,fulfillment_status,tracking_number,tracking_url,order_status_url')
      .eq('account_id', accountId).in('contact_id', chunk)
      .order('ordered_at', { ascending: false, nullsFirst: false })
      .order('created_at', { ascending: false }).order('id').range(from, to)
  );
  const result = new Map<string, ShopifyBroadcastValues>();
  for (const row of rows) if (!result.has(row.contact_id)) result.set(row.contact_id, row);
  return result;
}
