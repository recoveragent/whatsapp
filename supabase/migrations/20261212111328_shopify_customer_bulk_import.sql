ALTER TABLE public.shopify_config
  ADD COLUMN IF NOT EXISTS customer_bulk_state text CHECK (customer_bulk_state IS NULL OR customer_bulk_state IN ('starting', 'running')),
  ADD COLUMN IF NOT EXISTS customer_bulk_started_at timestamptz,
  ADD COLUMN IF NOT EXISTS customer_bulk_operation_id text,
  ADD COLUMN IF NOT EXISTS customer_bulk_offset bigint NOT NULL DEFAULT 0 CHECK (customer_bulk_offset >= 0),
  ADD COLUMN IF NOT EXISTS customer_bulk_records bigint NOT NULL DEFAULT 0 CHECK (customer_bulk_records >= 0);

-- A replay of an older bulk snapshot must not restore stale consent.
CREATE OR REPLACE FUNCTION public.keep_newer_shopify_customer_link()
RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF OLD.synced_at >= NEW.synced_at THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'shopify_customer_links_keep_newer' AND tgrelid = 'public.shopify_customer_links'::regclass) THEN
    CREATE TRIGGER shopify_customer_links_keep_newer
    BEFORE UPDATE ON public.shopify_customer_links
    FOR EACH ROW EXECUTE FUNCTION public.keep_newer_shopify_customer_link();
  END IF;
END $$;
