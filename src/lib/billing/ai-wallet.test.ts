import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { aiBillingGate } from './ai-wallet';

function fakeDb(options: { company?: string | null; openWindows?: unknown[] } = {}) {
  const updates: unknown[] = [];
  const rpc = vi.fn(async () => ({ data: 'charge-1', error: null }));
  const db = {
    rpc,
    from: (table: string) => {
      const chain: Record<string, unknown> = {};
      for (const method of ['select', 'eq', 'gt', 'neq']) chain[method] = () => chain;
      chain.maybeSingle = async () => ({
        data: {
          dashboard_company_id: options.company === undefined ? 'company-1' : options.company,
          parent_brand_id: null,
        },
      });
      chain.limit = async () => ({ data: options.openWindows ?? [], error: null });
      chain.update = (row: unknown) => {
        if (table === 'ai_conversation_charges') updates.push(row);
        return { eq: async () => ({ error: null }) };
      };
      return chain;
    },
  } as unknown as SupabaseClient;
  return { db, rpc, updates };
}

const answers = (...statuses: (string | Error)[]) => {
  const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => {
    const next = statuses.shift();
    if (!next || next instanceof Error) throw next ?? new Error('no answer');
    return Response.json({ status: next });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
};

beforeEach(() => {
  vi.stubEnv('DASHBOARD_WALLET_URL', 'https://dashboard.test/ai-wallet');
  vi.stubEnv('DASHBOARD_WALLET_SECRET', 'secret');
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('aiBillingGate', () => {
  it('signs the request and debits the new window after a reply', async () => {
    const fetchMock = answers('ok', 'charged');
    const { db, updates } = fakeDb();
    const gate = await aiBillingGate(db, 'account', 'contact');
    expect(gate.allowed).toBe(true);
    await gate.charge();

    const init = fetchMock.mock.calls[1][1];
    const headers = init.headers as Record<string, string>;
    expect(headers['x-wallet-signature']).toBe(
      createHmac('sha256', 'secret').update(`${headers['x-wallet-timestamp']}.${init.body}`).digest('hex')
    );
    expect(JSON.parse(init.body as string)).toEqual({
      action: 'debit', company_id: 'company-1', charge_id: 'charge-1',
    });
    expect(updates).toEqual([{ status: 'charged', attempts: 1 }]);
  });

  it('blocks a new conversation when the wallet is empty', async () => {
    answers('insufficient');
    expect((await aiBillingGate(fakeDb().db, 'account', 'contact')).allowed).toBe(false);
  });

  it('asks nothing inside an open window or for an unlinked brand', async () => {
    const fetchMock = answers();
    for (const options of [{ openWindows: [{ id: 'x' }] }, { company: null }]) {
      const { db, rpc } = fakeDb(options);
      const gate = await aiBillingGate(db, 'account', 'contact');
      await gate.charge();
      expect(gate.allowed).toBe(true);
      expect(rpc).not.toHaveBeenCalled();
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('replies and leaves the debit pending when the dashboard is down', async () => {
    answers(new Error('down'), new Error('down'));
    const { db, updates } = fakeDb();
    const gate = await aiBillingGate(db, 'account', 'contact');
    expect(gate.allowed).toBe(true);
    await gate.charge();
    expect(updates).toEqual([{ status: 'pending', attempts: 1 }]);
  });
});
