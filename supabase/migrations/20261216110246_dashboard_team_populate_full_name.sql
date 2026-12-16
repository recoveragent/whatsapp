CREATE OR REPLACE FUNCTION public.apply_dashboard_team(
  p_user_id uuid, p_company_id uuid, p_email text, p_revision bigint, p_role text, p_enabled boolean
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  last_sync public.dashboard_team_sync;
  brand public.accounts;
  local_id uuid;
  member public.profiles;
BEGIN
  IF p_role IS NULL OR p_role NOT IN ('agent','manager','admin') OR p_enabled IS NULL THEN
    RAISE EXCEPTION 'Invalid membership';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('dashboard-team:' || p_user_id || ':' || p_company_id, 0));
  SELECT * INTO last_sync FROM public.dashboard_team_sync
    WHERE dashboard_user_id = p_user_id AND company_id = p_company_id;
  IF last_sync.revision >= p_revision THEN RETURN 'applied'; END IF;
  SELECT * INTO brand FROM public.accounts WHERE dashboard_company_id = p_company_id AND parent_brand_id IS NULL;
  IF brand.id IS NULL AND p_enabled THEN RETURN 'unlinked'; END IF;
  local_id := last_sync.local_user_id;
  IF local_id IS NULL AND brand.id IS NOT NULL THEN
    SELECT id INTO local_id FROM auth.users WHERE lower(email) = lower(p_email) LIMIT 1;
    IF local_id IS NULL AND p_enabled THEN RETURN 'missing_user'; END IF;
  END IF;
  IF local_id IS NOT NULL THEN
    INSERT INTO public.profiles (user_id,email,full_name)
      SELECT id,email,coalesce(nullif(btrim(raw_user_meta_data->>'full_name'),''),split_part(email,'@',1)) FROM auth.users WHERE id = local_id ON CONFLICT (user_id) DO NOTHING;
    SELECT * INTO member FROM public.profiles WHERE user_id = local_id FOR UPDATE;
    IF member.account_role = 'owner' OR EXISTS (
      SELECT 1 FROM public.organization_members WHERE user_id = local_id
    ) THEN RETURN 'conflict'; END IF;
    IF p_enabled THEN
      IF member.account_id IS NOT NULL AND member.account_id <> brand.id THEN RETURN 'conflict'; END IF;
      UPDATE public.profiles SET account_id = brand.id,
        account_role = (CASE p_role WHEN 'admin' THEN 'admin' ELSE 'agent' END)::public.account_role_enum
      WHERE user_id = local_id;
    ELSIF member.account_id = coalesce(last_sync.account_id, brand.id) THEN
      UPDATE public.profiles SET account_id = NULL, account_role = NULL WHERE user_id = local_id;
    END IF;
  END IF;
  INSERT INTO public.dashboard_team_sync (dashboard_user_id,company_id,revision,local_user_id,account_id)
    VALUES (p_user_id,p_company_id,p_revision,local_id,brand.id)
  ON CONFLICT (dashboard_user_id,company_id) DO UPDATE
    SET revision = excluded.revision, local_user_id = excluded.local_user_id, account_id = excluded.account_id;
  RETURN 'applied';
END $$;
