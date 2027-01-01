/**
 * Ask Meta about templates still awaiting review, every 15 minutes.
 *
 * Meta's `message_template_status_update` webhook is the instant path
 * (see template-webhook.ts), but it has to be switched on by hand in the
 * App Dashboard and can be missed. This is the safety net. It only moves
 * rows out of PENDING; content changes stay with "Sync from Meta".
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import { decrypt } from './encryption'
import { normalizeStatus } from './template-status-normalize'

export const TEMPLATE_STATUS_POLL_INTERVAL_MS = 15 * 60_000

const META_API_BASE = 'https://graph.facebook.com/v21.0'
const META_TIMEOUT_MS = 10_000
const PAGE_CAP = 20

interface PendingRow {
  id: string
  account_id: string
  whatsapp_config_id: string | null
  meta_template_id: string
}

interface ConfigRow {
  id: string
  account_id: string
  waba_id: string | null
  access_token: string
}

interface MetaStatus {
  id: string
  status: string
  rejected_reason?: string
}

let lastRunAt: number | null = null

export function resetTemplateStatusPollForTests(): void {
  lastRunAt = null
}

/** Reads the WABA's templates until every wanted id is seen. */
async function fetchStatuses(
  wabaId: string,
  accessToken: string,
  wanted: Set<string>,
): Promise<MetaStatus[]> {
  const found: MetaStatus[] = []
  let url: string | null =
    `${META_API_BASE}/${wabaId}/message_templates?limit=100&fields=id,status,rejected_reason`
  for (let page = 0; url && page < PAGE_CAP && found.length < wanted.size; page++) {
    const res: Response = await fetch(url, {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(META_TIMEOUT_MS),
    })
    const body: {
      data?: MetaStatus[]
      paging?: { next?: string }
      error?: { message?: string }
    } = await res.json().catch(() => ({}))
    if (!res.ok) {
      throw new Error(body.error?.message ?? `Meta API error: ${res.status}`)
    }
    found.push(...(body.data ?? []).filter((t) => wanted.has(t.id)))
    url = body.paging?.next ?? null
  }
  return found
}

/** Returns how many templates left PENDING. */
export async function pollPendingTemplateStatuses(
  db: SupabaseClient,
  now: number = Date.now(),
): Promise<number> {
  if (lastRunAt !== null && now - lastRunAt < TEMPLATE_STATUS_POLL_INTERVAL_MS) {
    return 0
  }
  lastRunAt = now

  const { data: pending, error } = await db
    .from('message_templates')
    .select('id, account_id, whatsapp_config_id, meta_template_id')
    .eq('status', 'PENDING')
    .not('meta_template_id', 'is', null)
    .limit(1000)
  if (error) throw new Error(error.message)
  const rows = (pending ?? []) as PendingRow[]
  if (rows.length === 0) return 0

  const { data: configs, error: configError } = await db
    .from('whatsapp_config')
    .select('id, account_id, waba_id, access_token')
    .in('account_id', [...new Set(rows.map((r) => r.account_id))])
  if (configError) throw new Error(configError.message)

  let changed = 0
  for (const config of (configs ?? []) as ConfigRow[]) {
    // Older rows may carry no number; try each of the account's numbers.
    const mine = rows.filter(
      (r) =>
        r.account_id === config.account_id &&
        (r.whatsapp_config_id === null || r.whatsapp_config_id === config.id),
    )
    if (!config.waba_id || mine.length === 0) continue

    // One account's bad token or a slow Meta call must not stop the rest.
    try {
      const statuses = await fetchStatuses(
        config.waba_id,
        decrypt(config.access_token),
        new Set(mine.map((r) => r.meta_template_id)),
      )
      for (const meta of statuses) {
        const status = normalizeStatus(meta.status)
        if (status === 'PENDING') continue
        const reason = meta.rejected_reason
        for (const row of mine.filter((r) => r.meta_template_id === meta.id)) {
          const { data, error: updateError } = await db
            .from('message_templates')
            .update({
              status,
              rejection_reason:
                status === 'REJECTED'
                  ? reason && reason !== 'NONE'
                    ? reason
                    : 'Rejected by Meta'
                  : null,
              submission_error: null,
            })
            .eq('id', row.id)
            // The webhook may have got there first, with a fuller reason.
            .eq('status', 'PENDING')
            .select('id')
          if (updateError) throw new Error(updateError.message)
          changed += data?.length ?? 0
        }
      }
    } catch (err) {
      console.error(
        '[template-status-poll] check failed for whatsapp_config',
        config.id,
        err instanceof Error ? err.message : err,
      )
    }
  }
  return changed
}
