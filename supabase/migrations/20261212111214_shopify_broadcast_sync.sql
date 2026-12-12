-- Cached segment definitions contain no customer membership or contact details.
ALTER TABLE public.shopify_config
  ADD COLUMN IF NOT EXISTS segment_cache JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS segment_cache_shop_domain TEXT,
  ADD COLUMN IF NOT EXISTS segment_synced_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS segment_next_sync_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS segment_sync_error TEXT;

CREATE INDEX IF NOT EXISTS shopify_config_segment_sync_due_idx
  ON public.shopify_config (segment_next_sync_at)
  WHERE status = 'connected';
