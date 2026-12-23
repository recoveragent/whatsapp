import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { describe, expect, it } from 'vitest';

describe('ai_conversation_charges migration', () => {
  it('opens one window per contact until it ends or fails', async () => {
    const db = new PGlite();
    try {
      await db.exec(`
        CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;
        CREATE TABLE public.accounts(id uuid PRIMARY KEY);
        CREATE TABLE public.notifications(type text);
        INSERT INTO public.accounts VALUES ('00000000-0000-4000-8000-000000000001');
      `);
      const sql = readFileSync('supabase/migrations/20261223100000_ai_conversation_charges.sql', 'utf8');
      await db.exec(sql);
      await db.exec(sql);
      const open = async () =>
        (await db.query<{ id: string | null }>(
          "SELECT open_ai_charge_window('00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002', '00000000-0000-4000-8000-000000000003') AS id"
        )).rows[0].id;

      expect(await open()).toBeTruthy();
      expect(await open()).toBeNull();
      await db.exec("UPDATE ai_conversation_charges SET status = 'failed'");
      expect(await open()).toBeTruthy();
      await db.exec("UPDATE ai_conversation_charges SET window_end = now() - interval '1 second'");
      expect(await open()).toBeTruthy();
    } finally {
      await db.close();
    }
  }, 30_000);
});
