CREATE UNIQUE INDEX IF NOT EXISTS contacts_account_id_id_unique ON public.contacts(account_id, id);

-- Store-linked customer identities. Removing a store removes its imported identity,
-- while existing CRM contacts remain intact.
CREATE TABLE IF NOT EXISTS public.shopify_customer_links (
  account_id uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  shop_domain text NOT NULL,
  customer_gid text NOT NULL,
  contact_id uuid NOT NULL REFERENCES public.contacts(id) ON DELETE CASCADE,
  phone_normalized text NOT NULL,
  whatsapp_consent_state text NOT NULL CHECK (whatsapp_consent_state IN ('SUBSCRIBED','UNSUBSCRIBED','NEVER_SUBSCRIBED','PENDING','REDACTED','UNKNOWN')),
  whatsapp_consent_updated_at timestamptz,
  synced_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, shop_domain, customer_gid),
  CONSTRAINT shopify_customer_links_account_contact_fk FOREIGN KEY (account_id, contact_id)
    REFERENCES public.contacts(account_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS shopify_customer_links_contact_idx ON public.shopify_customer_links(account_id, contact_id);
CREATE INDEX IF NOT EXISTS shopify_customer_links_phone_idx ON public.shopify_customer_links(account_id, phone_normalized);
ALTER TABLE public.shopify_customer_links ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.shopify_customer_links FROM anon, authenticated;
GRANT SELECT ON public.shopify_customer_links TO authenticated;
GRANT ALL ON public.shopify_customer_links TO service_role;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'shopify_customer_links' AND policyname = 'shopify_customer_links_read') THEN
    CREATE POLICY shopify_customer_links_read ON public.shopify_customer_links FOR SELECT TO authenticated USING (public.is_account_member(account_id));
  END IF;
END $$;

-- A customer opt-out is independent of Shopify sync and cannot be cleared by it.
CREATE TABLE IF NOT EXISTS public.whatsapp_marketing_opt_outs (
  account_id uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  phone_normalized text NOT NULL,
  source text NOT NULL,
  opted_out_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, phone_normalized)
);
ALTER TABLE public.whatsapp_marketing_opt_outs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.whatsapp_marketing_opt_outs FROM anon, authenticated;
GRANT SELECT ON public.whatsapp_marketing_opt_outs TO authenticated;
GRANT ALL ON public.whatsapp_marketing_opt_outs TO service_role;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'whatsapp_marketing_opt_outs' AND policyname = 'whatsapp_marketing_opt_outs_read') THEN
    CREATE POLICY whatsapp_marketing_opt_outs_read ON public.whatsapp_marketing_opt_outs FOR SELECT TO authenticated USING (public.is_account_member(account_id));
  END IF;
END $$;

-- Retain opt-outs received before this suppression table existed.
INSERT INTO public.whatsapp_marketing_opt_outs (account_id, phone_normalized, source, opted_out_at)
SELECT c.account_id, regexp_replace(ct.phone, '[^0-9]', '', 'g'), 'historical_message', min(m.created_at)
FROM public.messages m
JOIN public.conversations c ON c.id = m.conversation_id
JOIN public.contacts ct ON ct.id = c.contact_id AND ct.account_id = c.account_id
WHERE m.sender_type = 'customer'
  AND regexp_replace(coalesce(ct.phone, ''), '[^0-9]', '', 'g') <> ''
  AND (btrim(coalesce(m.content_text, '')) ~* '^(stop|unsubscribe|opt[ -]?out|cancel|end|quit)[.![:space:]]*$'
    OR btrim(coalesce(m.interactive_reply_id, '')) ~* '^(stop|unsubscribe|opt[ -]?out|cancel|end|quit)[.![:space:]]*$')
GROUP BY c.account_id, regexp_replace(ct.phone, '[^0-9]', '', 'g')
ON CONFLICT (account_id, phone_normalized) DO NOTHING;

ALTER TABLE public.shopify_config
  ADD COLUMN IF NOT EXISTS customer_sync_cursor text,
  ADD COLUMN IF NOT EXISTS customer_sync_shop_domain text,
  ADD COLUMN IF NOT EXISTS customer_sync_next_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS customer_sync_last_completed_at timestamptz,
  ADD COLUMN IF NOT EXISTS customer_sync_error text;
CREATE INDEX IF NOT EXISTS shopify_customer_sync_due_idx ON public.shopify_config(customer_sync_next_at) WHERE status = 'connected';
