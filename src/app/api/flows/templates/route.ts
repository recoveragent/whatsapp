import { NextResponse } from 'next/server'
import { getCurrentBrandAccount, toErrorResponse } from '@/lib/auth/account'
import { listAdminFlowPresets } from '@/lib/flows/admin-flow-preset-store'
import { supabaseAdmin } from '@/lib/flows/admin-client'

export async function GET() {
  try {
    const { accountId } = await getCurrentBrandAccount()
    const admin = supabaseAdmin()
    const { data: account, error } = await admin.from('accounts')
      .select('organization_id').eq('id', accountId).single()
    if (error) throw error
    const templates = account.organization_id
      ? await listAdminFlowPresets(admin, account.organization_id)
      : []
    return NextResponse.json({ templates: templates.map((preset) => ({
      slug: preset.slug, name: preset.title, description: preset.description,
      trigger_type: preset.trigger_type, node_count: preset.node_count,
    })) })
  } catch (err) {
    return toErrorResponse(err)
  }
}
