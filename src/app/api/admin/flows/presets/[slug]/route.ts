// ============================================================
// /api/admin/flows/presets/[slug] — delete a global flow preset.
// ============================================================

import { NextResponse } from 'next/server';

import { toErrorResponse } from '@/lib/auth/account';
import { requireSuperAdmin } from '@/lib/auth/super-admin';
import { FLOW_TRIGGER_TYPES } from '@/lib/flows/trigger-types';
import {
  deleteAdminFlowPreset,
  listAdminFlowPresets,
  getAdminFlowPresetSnapshot,
} from '@/lib/flows/admin-flow-preset-store';

/** DELETE — remove a global flow preset from the gallery. */
export async function DELETE(
  _request: Request,
  { params }: { params: Promise<{ slug: string }> },
) {
  try {
    const { slug } = await params;
    const { supabase, organizationId } = await requireSuperAdmin();

    await deleteAdminFlowPreset(supabase, organizationId, slug);

    const presets = await listAdminFlowPresets(supabase, organizationId);
    return NextResponse.json({ deleted: true, slug, presets });
  } catch (err) {
    console.error('[DELETE /api/admin/flows/presets/[slug]]', err);
    return toErrorResponse(err);
  }
}


/** Load and update the library snapshot independently of any brand flow. */
export async function GET(_request: Request, { params }: { params: Promise<{ slug: string }> }) {
  try {
    const { slug } = await params;
    const { supabase, organizationId } = await requireSuperAdmin();
    const snapshot = await getAdminFlowPresetSnapshot(supabase, organizationId, slug);
    if (!snapshot) return NextResponse.json({ error: 'Global flow not found' }, { status: 404 });
    return NextResponse.json({ snapshot });
  } catch (err) { return toErrorResponse(err); }
}

export async function PUT(request: Request, { params }: { params: Promise<{ slug: string }> }) {
  try {
    const { slug } = await params;
    const { supabase, organizationId, userId } = await requireSuperAdmin();
    const existing = await getAdminFlowPresetSnapshot(supabase, organizationId, slug);
    if (!existing) return NextResponse.json({ error: 'Global flow not found' }, { status: 404 });
    const body = await request.json().catch(() => null);
    if (!body || typeof body.name !== 'string' || !body.name.trim() ||
        typeof body.trigger_type !== 'string' || !(FLOW_TRIGGER_TYPES as readonly string[]).includes(body.trigger_type) || !body.trigger_config ||
        typeof body.trigger_config !== 'object' || !Array.isArray(body.nodes) ||
        body.nodes.some((n: unknown) => !n || typeof n !== 'object' ||
          typeof (n as Record<string, unknown>).node_key !== 'string' ||
          typeof (n as Record<string, unknown>).node_type !== 'string' ||
          !(n as Record<string, unknown>).config)) {
      return NextResponse.json({ error: 'Invalid flow' }, { status: 400 });
    }
    const { data: row, error: readError } = await supabase.from('admin_flow_presets')
      .select('source_flow_id, source_brand_id, source_brand_name')
      .eq('organization_id', organizationId).eq('slug', slug).maybeSingle();
    if (readError) throw readError;
    const snapshot = { ...existing, name: body.name.trim(),
      description: typeof body.description === 'string' ? body.description : null,
      trigger_type: body.trigger_type, trigger_config: body.trigger_config,
      entry_node_id: body.entry_node_id, exit_config: body.exit_config, nodes: body.nodes };
    const { error } = await supabase.from('admin_flow_presets').upsert({
      organization_id: organizationId, slug, title: snapshot.name,
      description: snapshot.description, payload: snapshot, updated_by: userId,
      source_flow_id: row?.source_flow_id ?? null,
      source_brand_id: row?.source_brand_id ?? null,
      source_brand_name: row?.source_brand_name ?? null,
    }, { onConflict: 'organization_id,slug' });
    if (error) throw error;
    return NextResponse.json({ flow: { trigger_config: snapshot.trigger_config } });
  } catch (err) { return toErrorResponse(err); }
}
