-- AI conversation billing. One row per paid window (one contact, 24 hours);
-- the row id is the charge id sent to the dashboard wallet, so retries are safe.
-- Safe to re-run.

CREATE TABLE IF NOT EXISTS public.ai_conversation_charges (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  -- No FK: deleting a contact must not erase what the brand was charged for.
  contact_id uuid NOT NULL,
  company_id uuid NOT NULL,
  window_start timestamptz NOT NULL DEFAULT now(),
  window_end timestamptz NOT NULL DEFAULT now() + interval '24 hours',
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'charged', 'skipped', 'failed')),
  attempts integer NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS ai_conversation_charges_contact
  ON public.ai_conversation_charges (account_id, contact_id, window_end DESC);
CREATE INDEX IF NOT EXISTS ai_conversation_charges_pending
  ON public.ai_conversation_charges (window_start) WHERE status = 'pending';

ALTER TABLE public.ai_conversation_charges ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.ai_conversation_charges FROM anon, authenticated;
GRANT ALL ON public.ai_conversation_charges TO service_role;

-- Opens a window, or returns nothing when one is already open. The lock stops
-- two inbound messages from opening (and paying for) two windows.
CREATE OR REPLACE FUNCTION public.open_ai_charge_window(p_account_id uuid, p_contact_id uuid, p_company_id uuid)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
  new_id uuid;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text || p_contact_id::text, 0));
  IF EXISTS (
    SELECT 1 FROM public.ai_conversation_charges
     WHERE account_id = p_account_id AND contact_id = p_contact_id
       AND window_end > now() AND status <> 'failed'
  ) THEN
    RETURN NULL;
  END IF;
  INSERT INTO public.ai_conversation_charges (account_id, contact_id, company_id)
  VALUES (p_account_id, p_contact_id, p_company_id)
  RETURNING id INTO new_id;
  RETURN new_id;
END;
$$;
REVOKE ALL ON FUNCTION public.open_ai_charge_window(uuid, uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.open_ai_charge_window(uuid, uuid, uuid) TO service_role;

ALTER TABLE public.notifications DROP CONSTRAINT IF EXISTS notifications_type_check;
ALTER TABLE public.notifications ADD CONSTRAINT notifications_type_check
  CHECK (type IN ('conversation_assigned', 'message_failed', 'whatsapp_disconnected', 'ai_credits_exhausted'));
