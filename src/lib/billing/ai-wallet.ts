import { createHmac, randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';

/**
 * AI conversation billing against the dashboard wallet (1 credit per contact
 * per 24 hours). Off until DASHBOARD_WALLET_URL and DASHBOARD_WALLET_SECRET
 * are set; the dashboard then decides per brand whether anything is charged.
 *
 * Nothing here throws: a billing problem must never break a reply. When the
 * dashboard can't be reached the reply goes out and the debit is retried.
 */

type WalletStatus = 'ok' | 'charged' | 'duplicate' | 'insufficient' | 'not_billable';

const MAX_ATTEMPTS = 20;

async function callWallet(
  action: 'check' | 'debit',
  companyId: string,
  chargeId: string
): Promise<WalletStatus | null> {
  const url = process.env.DASHBOARD_WALLET_URL;
  const secret = process.env.DASHBOARD_WALLET_SECRET;
  if (!url || !secret) return null;
  const body = JSON.stringify({ action, company_id: companyId, charge_id: chargeId });
  const timestamp = String(Math.floor(Date.now() / 1000));
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-wallet-timestamp': timestamp,
        'x-wallet-signature': createHmac('sha256', secret)
          .update(`${timestamp}.${body}`)
          .digest('hex'),
      },
      body,
      signal: AbortSignal.timeout(3000),
      redirect: 'error',
    });
    if (!response.ok) {
      console.warn('[ai billing] dashboard answered', response.status);
      return null;
    }
    const { status } = (await response.json()) as { status?: WalletStatus };
    return status ?? null;
  } catch (error) {
    console.warn('[ai billing] dashboard unreachable:', error);
    return null;
  }
}

/** The brand's dashboard company: its own link, else its parent brand's. */
async function dashboardCompanyId(
  db: SupabaseClient,
  accountId: string
): Promise<string | null> {
  const load = async (id: string) => {
    const { data } = await db
      .from('accounts')
      .select('dashboard_company_id, parent_brand_id')
      .eq('id', id)
      .maybeSingle();
    return data as { dashboard_company_id: string | null; parent_brand_id: string | null } | null;
  };
  const account = await load(accountId);
  if (account?.dashboard_company_id) return account.dashboard_company_id;
  if (!account?.parent_brand_id) return null;
  return (await load(account.parent_brand_id))?.dashboard_company_id ?? null;
}

export interface AiBillingGate {
  /** False only when the brand has no credits for a new conversation. */
  allowed: boolean;
  /** Call once a reply has reached the customer. */
  charge: () => Promise<void>;
}

const FREE: AiBillingGate = { allowed: true, charge: async () => {} };

export async function aiBillingGate(
  db: SupabaseClient,
  accountId: string,
  contactId: string
): Promise<AiBillingGate> {
  if (!process.env.DASHBOARD_WALLET_URL || !process.env.DASHBOARD_WALLET_SECRET) return FREE;
  try {
    const companyId = await dashboardCompanyId(db, accountId);
    if (!companyId) return FREE;

    const { data: open, error } = await db
      .from('ai_conversation_charges')
      .select('id')
      .eq('account_id', accountId)
      .eq('contact_id', contactId)
      .gt('window_end', new Date().toISOString())
      .neq('status', 'failed')
      .limit(1);
    if (error) throw error;
    if (open?.length) return FREE;

    const status = await callWallet('check', companyId, randomUUID());
    if (status === 'not_billable') return FREE;
    if (status === 'insufficient') return { allowed: false, charge: async () => {} };

    return {
      allowed: true,
      charge: async () => {
        const { data: chargeId, error: openError } = await db.rpc('open_ai_charge_window', {
          p_account_id: accountId,
          p_contact_id: contactId,
          p_company_id: companyId,
        });
        if (openError) {
          console.error('[ai billing] could not open a charge window:', openError);
          return;
        }
        if (chargeId) await settle(db, chargeId as string, companyId, 0);
      },
    };
  } catch (error) {
    console.error('[ai billing] check failed, replying without a charge:', error);
    return FREE;
  }
}

async function settle(
  db: SupabaseClient,
  chargeId: string,
  companyId: string,
  attempts: number
): Promise<void> {
  const result = await callWallet('debit', companyId, chargeId);
  const status =
    result === 'charged' || result === 'duplicate'
      ? 'charged'
      : result === 'not_billable'
        ? 'skipped'
        : result === 'insufficient' || attempts + 1 >= MAX_ATTEMPTS
          ? 'failed'
          : 'pending';
  const { error } = await db
    .from('ai_conversation_charges')
    .update({ status, attempts: attempts + 1 })
    .eq('id', chargeId);
  // Left 'pending', the retry gets 'duplicate' from the dashboard.
  if (error) console.error('[ai billing] could not record the debit:', error);
}

/** Cron: debit windows whose first attempt got no answer. */
export async function retryPendingAiCharges(db: SupabaseClient): Promise<number> {
  if (!process.env.DASHBOARD_WALLET_URL || !process.env.DASHBOARD_WALLET_SECRET) return 0;
  const { data, error } = await db
    .from('ai_conversation_charges')
    .select('id, company_id, attempts')
    .eq('status', 'pending')
    .lt('window_start', new Date(Date.now() - 60_000).toISOString())
    .order('attempts', { ascending: true })
    .limit(20);
  if (error || !data) return 0;
  for (const row of data) await settle(db, row.id, row.company_id, row.attempts);
  return data.length;
}

/** Tell the brand's owners and admins, at most once a day each. */
export async function notifyAiCreditsExhausted(
  db: SupabaseClient,
  accountId: string,
  conversationId: string,
  contactId: string
): Promise<void> {
  try {
    const { data: account } = await db
      .from('accounts')
      .select('parent_brand_id')
      .eq('id', accountId)
      .maybeSingle();
    const { data: admins } = await db
      .from('profiles')
      .select('user_id')
      .eq('account_id', account?.parent_brand_id ?? accountId)
      .in('account_role', ['owner', 'admin']);
    const { data: recent } = await db
      .from('notifications')
      .select('user_id')
      .eq('account_id', accountId)
      .eq('type', 'ai_credits_exhausted')
      .gt('created_at', new Date(Date.now() - 86_400_000).toISOString());
    const told = new Set((recent ?? []).map((n) => n.user_id));
    const rows = (admins ?? [])
      .filter((a) => !told.has(a.user_id))
      .map((a) => ({
        account_id: accountId,
        user_id: a.user_id,
        type: 'ai_credits_exhausted',
        conversation_id: conversationId,
        contact_id: contactId,
        title: 'AI Agent paused: no credits',
        body: 'Recharge your wallet to restart AI replies. New customer messages are waiting in the inbox.',
      }));
    if (rows.length) await db.from('notifications').insert(rows);
  } catch (error) {
    console.error('[ai billing] could not notify about empty wallet:', error);
  }
}
