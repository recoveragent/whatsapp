import { describe, expect, it } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

import { findApprovedTemplate, pickTemplateRow } from './pick-template-row';

type Row = Record<string, unknown>;

/** Filters like PostgREST, including maybeSingle's error on two rows. */
function fakeDb(rows: Row[]): SupabaseClient {
  return {
    from: () => {
      let found = rows;
      const query = {
        select: () => query,
        eq: (column: string, value: unknown) => {
          found = found.filter((r) => r[column] === value);
          return query;
        },
        maybeSingle: async () =>
          found.length > 1
            ? { data: null, error: { code: 'PGRST116' } }
            : { data: found[0] ?? null, error: null },
        then: (resolve: (v: unknown) => unknown) =>
          Promise.resolve({ data: found, error: null }).then(resolve),
      };
      return query;
    },
  } as unknown as SupabaseClient;
}

const linked = {
  id: 'linked',
  account_id: 'brand',
  name: 'callback',
  language: 'en_US',
  status: 'APPROVED',
  whatsapp_config_id: 'number',
};
const leftover = { ...linked, id: 'leftover', whatsapp_config_id: null };

describe('pickTemplateRow', () => {
  it('prefers the row linked to a WhatsApp number, in either order', () => {
    expect(pickTemplateRow([leftover, linked])).toBe(linked);
    expect(pickTemplateRow([linked, leftover])).toBe(linked);
  });

  it('uses a lone unlinked row', () => {
    expect(pickTemplateRow([leftover])).toBe(leftover);
  });

  it('does not guess between rows that are still ambiguous', () => {
    expect(pickTemplateRow([linked, { ...linked, language: 'hi' }])).toBeNull();
    expect(pickTemplateRow([leftover, { ...leftover }])).toBeNull();
  });

  it('returns null for no rows', () => {
    expect(pickTemplateRow([])).toBeNull();
    expect(pickTemplateRow(null)).toBeNull();
  });
});

describe('findApprovedTemplate', () => {
  it('finds the linked template when a leftover copy is also approved', async () => {
    const db = fakeDb([leftover, linked]);
    expect(await findApprovedTemplate(db, 'brand', 'callback')).toBe(linked);
  });

  it('still finds a template by row id', async () => {
    const db = fakeDb([leftover, linked]);
    expect(await findApprovedTemplate(db, 'brand', 'leftover')).toBe(leftover);
  });

  it('ignores pending templates and other brands', async () => {
    const db = fakeDb([
      { ...linked, status: 'PENDING' },
      { ...linked, account_id: 'other' },
    ]);
    expect(await findApprovedTemplate(db, 'brand', 'callback')).toBeNull();
  });
});
