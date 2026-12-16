import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { expect, it } from 'vitest';

it('revokes an active profile and ignores an older grant for the same brand', async () => {
  const db = new PGlite();
  const user = '00000000-0000-4000-8000-000000000001';
  const company = '00000000-0000-4000-8000-000000000002';
  const account = '00000000-0000-4000-8000-000000000003';
  const email = 'agent@example.test';
  try {
    await db.exec(`
      CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;
      CREATE SCHEMA auth;
      CREATE TYPE public.account_role_enum AS ENUM ('owner','admin','agent','viewer');
      CREATE TABLE auth.users(id uuid PRIMARY KEY,email text,raw_user_meta_data jsonb DEFAULT '{}');
      CREATE TABLE public.accounts(id uuid PRIMARY KEY,dashboard_company_id uuid,parent_brand_id uuid);
      CREATE TABLE public.profiles(user_id uuid PRIMARY KEY,email text,full_name text NOT NULL,account_id uuid,account_role public.account_role_enum);
      CREATE TABLE public.organization_members(user_id uuid);
      INSERT INTO public.accounts VALUES ('${account}','${company}',NULL);
      INSERT INTO auth.users VALUES ('${user}','${email}');
    `);
    await db.exec(await readFile('supabase/migrations/20261216105816_dashboard_team.sql', 'utf8'));
    await db.exec(await readFile('supabase/migrations/20261216110246_dashboard_team_populate_full_name.sql', 'utf8'));
    const apply = async (revision: number, enabled: boolean, role = 'agent') =>
      (await db.query<{ result: string }>('SELECT public.apply_dashboard_team($1,$2,$3,$4,$5,$6) AS result',
        [user, company, email, revision, role, enabled])).rows[0].result;
    const loginEmail = async () =>
      (await db.query<{ email: string | null }>('SELECT public.dashboard_team_login_email($1,$2) AS email',
        [user, company])).rows[0].email;
    expect(await apply(10, true)).toBe('applied');
    expect(await loginEmail()).toBe(email);
    expect((await db.query('SELECT account_role FROM public.profiles')).rows).toEqual([{ account_role: 'agent' }]);
    expect(await apply(11, true, 'admin')).toBe('applied');
    expect((await db.query('SELECT account_role FROM public.profiles')).rows).toEqual([{ account_role: 'admin' }]);
    expect(await apply(12, false)).toBe('applied');
    expect(await apply(11, true, 'admin')).toBe('applied');
    expect(await loginEmail()).toBeNull();
    expect((await db.query('SELECT account_id, account_role FROM public.profiles')).rows)
      .toEqual([{ account_id: null, account_role: null }]);
  } finally {
    await db.close();
  }
}, 90_000);
