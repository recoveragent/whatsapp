import type { SupabaseClient } from '@supabase/supabase-js';

/**
 * The one usable row among `message_templates` rows that share a name.
 *
 * Older templates can have two rows: one linked to the brand's WhatsApp
 * number and a leftover with no number. `.maybeSingle()` errors on two
 * rows, which callers read as "not approved". The linked row wins. Rows
 * that are still ambiguous (e.g. two languages) return null rather than
 * a guess.
 */
export function pickTemplateRow<T>(rows: T[] | null | undefined): T | null {
  const all = rows ?? [];
  const linked = all.filter(
    (r) => (r as { whatsapp_config_id?: string | null }).whatsapp_config_id,
  );
  const candidates = linked.length > 0 ? linked : all;
  return candidates.length === 1 ? candidates[0] : null;
}

/** Approved template by name, falling back to its row id (public API). */
export async function findApprovedTemplate(
  db: SupabaseClient,
  accountId: string,
  templateId: string,
): Promise<unknown | null> {
  const byName = await db
    .from('message_templates')
    .select('*')
    .eq('account_id', accountId)
    .eq('name', templateId)
    .eq('status', 'APPROVED');
  const named = pickTemplateRow<unknown>(byName.data);
  if (named) return named;

  const byId = await db
    .from('message_templates')
    .select('*')
    .eq('account_id', accountId)
    .eq('id', templateId)
    .eq('status', 'APPROVED')
    .maybeSingle();
  return byId.data ?? null;
}
