import type { SupabaseClient } from '@supabase/supabase-js';
import { normalizePhone, phoneVariants, canonicalContactPhone } from './phone-utils';

/** Block recorded opt-outs; a failed lookup must never allow a send. */
export async function isMarketingAllowed(db: SupabaseClient, accountId: string, phone: string): Promise<boolean> {
  const normalized = normalizePhone(phone);
  if (!normalized) return false;
  const variants = new Set([normalized, canonicalContactPhone(normalized), ...phoneVariants(normalized)].filter(Boolean));
  const india = /^(?:91|910|0)?([6-9]\d{9})$/.exec(normalized)?.[1];
  if (india) { variants.add(india); variants.add(`91${india}`); variants.add(`0${india}`); variants.add(`910${india}`); }
  const optOutKeys = [...variants];
  const { data: optOut, error: optOutError } = await db.from('whatsapp_marketing_opt_outs').select('phone_normalized')
    .eq('account_id', accountId).in('phone_normalized', optOutKeys).limit(1);
  if (optOutError) throw new Error('Could not check WhatsApp opt-out');
  return !optOut?.length;
}

export function isMarketingOptOut(text: string | null | undefined): boolean {
  return /^(stop|unsubscribe|opt[ -]?out|cancel|end|quit)[.!\s]*$/i.test((text ?? '').trim());
}
