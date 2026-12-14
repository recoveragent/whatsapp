-- Speed up the contacts list: resolve the caller's accounts once per query
-- instead of calling is_account_member() for every contact row.
-- Same access as is_account_member(account_id) at the default 'viewer' level.

create or replace function public.viewer_account_ids()
returns setof uuid
language sql
stable
security definer
set search_path to 'public'
as $$
  select p.account_id
    from profiles p
   where p.user_id = auth.uid()
     and p.account_role in ('owner', 'admin', 'agent', 'viewer')
     and p.account_id is not null
  union
  select ctx.acting_account_id
    from organization_admin_context ctx
    join accounts a on a.id = ctx.acting_account_id
    join organization_members om
      on om.organization_id = a.organization_id and om.user_id = auth.uid()
   where ctx.user_id = auth.uid()
     and a.parent_brand_id is null
     and is_org_super_admin()
$$;

-- anon needs execute too, otherwise a signed-out read errors instead of returning nothing
grant execute on function public.viewer_account_ids() to anon, authenticated, service_role;

alter policy contacts_select on public.contacts
  using (account_id = any (array(select public.viewer_account_ids())));

-- Undo:
--   alter policy contacts_select on public.contacts using (is_account_member(account_id));
--   drop function public.viewer_account_ids();
