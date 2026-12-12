import type { SupabaseClient } from '@supabase/supabase-js';
import { listShopifySegments } from './broadcast-segments';

/** Bounded, leased refreshes; a failed or interrupted lease is retried. */
export async function refreshDueShopifySegments(db: SupabaseClient, now = new Date()): Promise<number> {
  const current = now.toISOString();
  const { data: due, error } = await db.from('shopify_config')
    .select('account_id, shop_domain, segment_next_sync_at').eq('status', 'connected')
    .lte('segment_next_sync_at', current).order('segment_next_sync_at').limit(10);
  if (error) throw new Error(`Could not load due Shopify segment syncs: ${error.message}`);
  let refreshed = 0;
  for (const row of due ?? []) {
    const leaseUntil = new Date(now.getTime() + 10 * 60_000).toISOString();
    const { data: claimed, error: claimError } = await db.from('shopify_config')
      .update({ segment_next_sync_at: leaseUntil }).eq('account_id', row.account_id)
      .eq('status', 'connected').eq('shop_domain', row.shop_domain).eq('segment_next_sync_at', row.segment_next_sync_at)
      .select('account_id').maybeSingle();
    if (claimError) throw new Error(`Could not claim segment sync: ${claimError.message}`);
    if (!claimed) continue;
    try {
      const segments = await listShopifySegments(db, row.account_id);
      const completedAt = new Date();
      const { error: saveError } = await db.from('shopify_config').update({
        segment_cache: segments, segment_cache_shop_domain: row.shop_domain, segment_synced_at: completedAt.toISOString(), segment_sync_error: null,
        segment_next_sync_at: new Date(completedAt.getTime() + 60 * 60_000).toISOString(),
      }).eq('account_id', row.account_id).eq('status', 'connected').eq('shop_domain', row.shop_domain).eq('segment_next_sync_at', leaseUntil);
      if (saveError) throw new Error(saveError.message);
      refreshed++;
    } catch (err) {
      console.error('[shopify segment sync] refresh failed', row.account_id, err);
      const { error: updateError } = await db.from('shopify_config').update({
        segment_sync_error: 'Unable to refresh Shopify segments. Check the connection and permissions.',
      }).eq('account_id', row.account_id).eq('shop_domain', row.shop_domain).eq('segment_next_sync_at', leaseUntil);
      if (updateError) throw new Error(updateError.message);
    }
  }
  return refreshed;
}
