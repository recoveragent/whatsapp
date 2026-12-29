import { NextResponse } from 'next/server';

import { getCurrentAccount, requireRole, toErrorResponse } from '@/lib/auth/account';

/**
 * The Meta catalog linked to the brand's WhatsApp number. Kept apart from
 * /api/whatsapp/connection so a catalog problem can't break that page.
 */
export async function GET() {
  try {
    const ctx = await getCurrentAccount();
    const { data, error } = await ctx.supabase
      .from('whatsapp_config')
      .select('id, catalog_id, catalog_country')
      .eq('account_id', ctx.accountId)
      .order('created_at', { ascending: true });
    if (error) {
      console.error('[GET /api/whatsapp/catalog]', error);
      return NextResponse.json({ error: 'Failed to load catalog settings' }, { status: 500 });
    }
    return NextResponse.json({ numbers: data ?? [] });
  } catch (err) {
    return toErrorResponse(err);
  }
}

/** Body: { id, catalog_id, catalog_country } */
export async function PATCH(request: Request) {
  try {
    const ctx = await requireRole('admin');
    const body = await request.json().catch(() => ({}));
    const id = typeof body.id === 'string' ? body.id : '';
    const catalogId = String(body.catalog_id ?? '').trim();
    const country = String(body.catalog_country ?? '').trim().toUpperCase();

    if (!id) return NextResponse.json({ error: 'id is required' }, { status: 400 });
    if (catalogId && !/^\d+$/.test(catalogId)) {
      return NextResponse.json({ error: 'The catalog ID is digits only.' }, { status: 400 });
    }
    if (country && !/^[A-Z]{2}$/.test(country)) {
      return NextResponse.json(
        { error: 'Use a two-letter country code, such as IN.' },
        { status: 400 },
      );
    }

    const { error } = await ctx.supabase
      .from('whatsapp_config')
      .update({ catalog_id: catalogId || null, catalog_country: country || null })
      .eq('account_id', ctx.accountId)
      .eq('id', id);
    if (error) {
      console.error('[PATCH /api/whatsapp/catalog]', error);
      return NextResponse.json({ error: 'Failed to save catalog settings' }, { status: 500 });
    }
    return NextResponse.json({ success: true });
  } catch (err) {
    return toErrorResponse(err);
  }
}
