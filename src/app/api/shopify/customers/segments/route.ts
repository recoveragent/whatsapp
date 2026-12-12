import { NextResponse } from 'next/server';
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account';
import { assertEcommercePlatform } from '@/lib/ecommerce/assert-platform';
import { listShopifySegments, resolveShopifySegmentAudience } from '@/lib/shopify/broadcast-segments';

export async function GET(request: Request) {
  try {
    const ctx = await getCurrentAccount();
    const platform = await assertEcommercePlatform(ctx.supabase, ctx.accountId, 'shopify');
    if (!platform.ok) return NextResponse.json({ error: platform.error }, { status: platform.status });
    const id = new URL(request.url).searchParams.get('segmentId');
    try {
      if (id) return NextResponse.json(await resolveShopifySegmentAudience(ctx.supabase, ctx.accountId, id));
      const refresh = new URL(request.url).searchParams.get('refresh') === '1';
      const { data: cached, error } = await ctx.supabase.from('shopify_config')
        .select('status, shop_domain, segment_cache_shop_domain, segment_cache, segment_synced_at, segment_sync_error, customer_sync_shop_domain, customer_sync_cursor, customer_bulk_state, customer_sync_last_completed_at, customer_sync_error')
        .eq('account_id', ctx.accountId).maybeSingle();
      if (error) throw new Error('Could not load Shopify sync status');
      const customerSync = cached?.shop_domain === cached?.customer_sync_shop_domain ? {
        completedAt: cached?.customer_sync_last_completed_at ?? null,
        inProgress: !!(cached?.customer_sync_cursor || cached?.customer_bulk_state),
        error: cached?.customer_sync_error ?? null,
      } : { completedAt: null, inProgress: true, error: null };
      if (!refresh && cached?.status === 'connected' && cached.shop_domain === cached.segment_cache_shop_domain && cached.segment_synced_at && Array.isArray(cached.segment_cache)) {
        return NextResponse.json({ segments: cached.segment_cache, syncedAt: cached.segment_synced_at, syncError: cached.segment_sync_error, customerSync });
      }
      return NextResponse.json({ segments: await listShopifySegments(ctx.supabase, ctx.accountId), syncedAt: new Date().toISOString(), customerSync });
    } catch (err) {
      console.error('[shopify segments]', err);
      return NextResponse.json({ error: 'Could not load Shopify segments. Check your connection and customer-data permissions, then retry.' }, { status: 502 });
    }
  } catch (err) { return toErrorResponse(err); }
}
