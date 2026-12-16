CREATE FUNCTION public.brand_team_receiver_key() RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = ''
AS $$ SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'brand_team_receiver_key' LIMIT 1 $$;
REVOKE ALL ON FUNCTION public.brand_team_receiver_key() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.brand_team_receiver_key() TO service_role;
