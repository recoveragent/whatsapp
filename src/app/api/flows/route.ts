import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { accountIsLeadGen } from '@/lib/auth/brand-accounts'
import { supabaseAdmin } from '@/lib/flows/admin-client'
import { getAdminFlowPresetSnapshot } from '@/lib/flows/admin-flow-preset-store'
import { insertFlowFromSnapshot } from '@/lib/flows/clone-flow-snapshot'
import { mergeAbandonedCheckoutSkipTriggerConfig } from '@/lib/flows/abandoned-checkout-skip-recent-order'
import { ensureFlowWebhookConfig } from '@/lib/flows/webhook-config'
import { defaultCheckoutAppTriggerConfig } from '@/lib/flows/checkout-app-webhook'
import { ensureGoogleSheetRowConfig } from '@/lib/google-sheets/trigger-config'
import {
  type FlowTriggerType,
} from '@/lib/flows/trigger-types'

/**
 * GET /api/flows — list the caller's flows.
 * POST /api/flows — create a new (draft) flow.
 *
 * Available to every authenticated user. The previous per-account
 * beta gate was removed when Flows went to soft-GA; the UI still
 * shows a "Beta" label so users know the surface is young, but the
 * routes themselves are open.
 */

async function requireUser(): Promise<
  | { ok: true; userId: string; supabase: Awaited<ReturnType<typeof createClient>> }
  | { ok: false; status: number; body: { error: string } }
> {
  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()
  if (!user) {
    return { ok: false, status: 401, body: { error: 'Unauthorized' } }
  }
  return { ok: true, userId: user.id, supabase }
}

export async function GET() {
  const guard = await requireUser()
  if (!guard.ok) {
    return NextResponse.json(guard.body, { status: guard.status })
  }
  const { supabase } = guard

  const { data, error } = await supabase
    .from('flows')
    .select('*')
    .order('created_at', { ascending: false })
  if (error) {
    return NextResponse.json({ error: error.message }, { status: 500 })
  }
  return NextResponse.json({ flows: data ?? [] })
}

export async function POST(request: Request) {
  // Creating a flow is a write — the RLS flows_insert policy requires
  // `agent`, but this route inserts via the service-role client which
  // bypasses RLS, so the role must be enforced here.
  let accountId: string
  try {
    accountId = (await requireRole('agent')).accountId
  } catch (err) {
    return toErrorResponse(err)
  }

  const guard = await requireUser()
  if (!guard.ok) {
    return NextResponse.json(guard.body, { status: guard.status })
  }
  const { userId, supabase } = guard

  const body = (await request.json().catch(() => null)) as
    | {
        name?: string
        description?: string | null
        trigger_type?: FlowTriggerType
        trigger_config?: Record<string, unknown>
        /**
         * If set, clone the matching template's name + trigger +
         * entry_node_id + nodes[] into a fresh draft for this user.
         * `name` from the body overrides the template default if
         * provided.
         */
        template_slug?: string
      }
    | null
  if (!body) {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 })
  }

  const admin = supabaseAdmin()

  // -------- Template clone path --------
  if (body.template_slug) {
    try {
      const { data: account, error } = await admin.from('accounts')
        .select('organization_id').eq('id', accountId).single()
      if (error) throw error
      const snapshot = account.organization_id
        ? await getAdminFlowPresetSnapshot(admin, account.organization_id, body.template_slug)
        : null
      if (!snapshot) {
        return NextResponse.json({ error: 'Global flow not found' }, { status: 404 })
      }
      if (snapshot.trigger_type === 'google_sheet_row' && !(await accountIsLeadGen(supabase, accountId))) {
        return NextResponse.json({ error: 'Google Sheet triggers are only available for lead generation brands' }, { status: 403 })
      }
      const flow = await insertFlowFromSnapshot(admin, { accountId, userId, snapshot, name: body.name })
      return NextResponse.json({ flow }, { status: 201 })
    } catch (err) {
      return toErrorResponse(err)
    }
  }

  // -------- Plain (empty) create path --------
  if (!body.name?.trim()) {
    return NextResponse.json({ error: 'name is required' }, { status: 400 })
  }
  const trigger_type = body.trigger_type ?? 'keyword'
  let trigger_config = body.trigger_config ?? {}
  if (trigger_type === 'webhook_received') {
    trigger_config = { ...ensureFlowWebhookConfig(trigger_config) }
  }
  if (trigger_type === 'shopify_checkout_app_abandoned') {
    trigger_config = mergeAbandonedCheckoutSkipTriggerConfig(
      ensureFlowWebhookConfig({
        ...defaultCheckoutAppTriggerConfig(),
        ...trigger_config,
      }) as unknown as Record<string, unknown>,
      trigger_config,
    )
  }
  if (
    trigger_type === 'shopify_checkout_abandoned' ||
    trigger_type === 'shopify_draft_order_abandoned'
  ) {
    trigger_config = mergeAbandonedCheckoutSkipTriggerConfig(
      trigger_config,
      trigger_config,
    )
  }
  if (trigger_type === 'google_sheet_row') {
    if (!(await accountIsLeadGen(supabase, accountId))) {
      return NextResponse.json(
        {
          error:
            'Google Sheet triggers are only available for lead generation brands',
        },
        { status: 403 },
      )
    }
    trigger_config = {
      ...ensureGoogleSheetRowConfig(trigger_config),
    } as unknown as Record<string, unknown>
  }

  const { data, error } = await admin
    .from('flows')
    .insert({
      user_id: userId,
      account_id: accountId,
      name: body.name.trim(),
      description: body.description ?? null,
      status: 'draft',
      trigger_type,
      trigger_config,
    })
    .select()
    .single()
  if (error || !data) {
    return NextResponse.json(
      { error: error?.message ?? 'insert failed' },
      { status: 500 },
    )
  }
  return NextResponse.json({ flow: data }, { status: 201 })
}
