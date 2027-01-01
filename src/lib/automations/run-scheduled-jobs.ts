import { supabaseAdmin } from '@/lib/automations/admin-client'
import { resumePendingExecution } from '@/lib/automations/engine'
import type { AutomationContext } from '@/lib/automations/engine'
import { pollGoogleSheetFlows } from '@/lib/google-sheets/poll'
import { resumeFlowPendingExecutions } from '@/lib/flows/engine'
import { reconcileRecentFlowOutboundMessages } from '@/lib/flows/backfill-outbound-prompt'
import { processDueCadences } from '@/lib/leads/engine'
import { pollLeadSources } from '@/lib/leads/poll-sources'
import { processDueAbandonedCheckouts } from '@/lib/shopify/handle-webhook'
import { importDueShopifyCustomers } from '@/lib/shopify/customer-import'
import { refreshDueShopifySegments } from '@/lib/shopify/segment-sync'
import { processScheduledBroadcasts } from '@/lib/whatsapp/broadcast-scheduled'
import { processDueRateLimitRetries } from '@/lib/whatsapp/rate-limit-retry'
import { syncInstagramConversations } from '@/lib/instagram/sync'
import { checkInstagramComments } from '@/lib/instagram/comments'
import { processCommentFlows } from '@/lib/instagram/comment-flows'
import { maintainInstagramTokens } from '@/lib/instagram/token'
import { pollPendingTemplateStatuses } from '@/lib/whatsapp/template-status-poll'

export interface ScheduledAutomationJobsResult {
  processed: number
  google_sheets: unknown
  lead_sheets: unknown
  cadences: unknown
  flow_waits: unknown
  abandoned_checkouts: number
  flow_outbound_reconciliation: unknown
  errors: string[]
  broadcasts: number
  rate_limit_retries: number
  instagram_sync: unknown
  instagram_comments: unknown
  instagram_tokens: unknown
  shopify_segment_syncs: number
  shopify_customer_imports: number
  template_status_updates: number
}

function settledValue<T>(
  result: PromiseSettledResult<T>,
  label: string,
  errors: string[],
): T | null {
  if (result.status === 'fulfilled') return result.value
  const message =
    result.reason instanceof Error
      ? result.reason.message
      : String(result.reason)
  errors.push(`${label}: ${message}`)
  console.error(`[automations-cron] ${label} failed:`, result.reason)
  return null
}

/** Taps arrive through the conversation sync, so follow-ups run straight after it, even if it failed. */
async function syncInstagramAndFlows(admin: ReturnType<typeof supabaseAdmin>) {
  const [sync] = await Promise.allSettled([syncInstagramConversations(admin)])
  const flows = await processCommentFlows(admin)
  if (sync.status === 'rejected') throw sync.reason
  return { ...sync.value, flows }
}

/**
 * Drain automation waits, sheet polls, cadences, flow waits, and the
 * abandoned-checkout queue. Shared by the HTTP cron route and the
 * in-process fallback scheduler on long-lived Node hosts.
 */
export async function runScheduledAutomationJobs(): Promise<ScheduledAutomationJobsResult> {
  const admin = supabaseAdmin()
  const errors: string[] = []

  const { data: due, error } = await admin
    .from('automation_pending_executions')
    .select('*')
    .eq('status', 'pending')
    .lte('run_at', new Date().toISOString())
    .order('run_at', { ascending: true })
    .limit(50)

  if (error) {
    throw new Error(error.message)
  }

  let processed = 0
  for (const row of due ?? []) {
    const { data: claim } = await admin
      .from('automation_pending_executions')
      .update({ status: 'running' })
      .eq('id', row.id)
      .eq('status', 'pending')
      .select('id')
      .maybeSingle()
    if (!claim) continue

    await resumePendingExecution({
      id: row.id as string,
      automation_id: row.automation_id as string,
      account_id: row.account_id as string,
      user_id: row.user_id as string,
      contact_id: (row.contact_id as string | null) ?? null,
      log_id: (row.log_id as string | null) ?? null,
      parent_step_id: (row.parent_step_id as string | null) ?? null,
      branch: (row.branch as 'yes' | 'no' | null) ?? null,
      next_step_position: row.next_step_position as number,
      context: (row.context as AutomationContext) ?? {},
    })
    processed++
  }

  const [
    googleSheetsResult,
    leadSheetsResult,
    cadencesResult,
    flowWaitsResult,
    abandonedCheckoutsResult,
    flowOutboundReconciliationResult,
    broadcastsResult,
    rateLimitRetriesResult,
    instagramSyncResult,
    instagramCommentsResult,
    instagramTokensResult,
    shopifySegmentSyncsResult,
    shopifyCustomerImportsResult,
    templateStatusResult,
  ] = await Promise.allSettled([
    pollGoogleSheetFlows(admin),
    pollLeadSources(admin),
    processDueCadences(admin),
    resumeFlowPendingExecutions(),
    processDueAbandonedCheckouts(admin),
    reconcileRecentFlowOutboundMessages({ db: admin }),
    processScheduledBroadcasts(admin),
    processDueRateLimitRetries(admin),
    syncInstagramAndFlows(admin),
    checkInstagramComments(admin),
    maintainInstagramTokens(admin),
    refreshDueShopifySegments(admin),
    importDueShopifyCustomers(admin),
    pollPendingTemplateStatuses(admin),
  ])

  return {
    processed,
    google_sheets: settledValue(googleSheetsResult, 'google_sheets', errors),
    lead_sheets: settledValue(leadSheetsResult, 'lead_sheets', errors),
    cadences: settledValue(cadencesResult, 'cadences', errors),
    flow_waits: settledValue(flowWaitsResult, 'flow_waits', errors),
    abandoned_checkouts:
      settledValue(abandonedCheckoutsResult, 'abandoned_checkouts', errors) ??
      0,
    flow_outbound_reconciliation: settledValue(
      flowOutboundReconciliationResult,
      'flow_outbound_reconciliation',
      errors,
    ),
    errors,
    broadcasts: settledValue(broadcastsResult, 'broadcasts', errors) ?? 0,
    shopify_customer_imports: settledValue(shopifyCustomerImportsResult, 'shopify_customer_imports', errors) ?? 0,
    shopify_segment_syncs: settledValue(shopifySegmentSyncsResult, 'shopify_segment_syncs', errors) ?? 0,
    rate_limit_retries:
      settledValue(rateLimitRetriesResult, 'rate_limit_retries', errors) ?? 0,
    instagram_sync: settledValue(instagramSyncResult, 'instagram_sync', errors),
    instagram_comments: settledValue(instagramCommentsResult, 'instagram_comments', errors),
    instagram_tokens: settledValue(instagramTokensResult, 'instagram_tokens', errors),
    template_status_updates: settledValue(templateStatusResult, 'template_status', errors) ?? 0,
  }
}
