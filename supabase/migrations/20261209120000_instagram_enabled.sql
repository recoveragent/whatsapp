-- ============================================================
-- instagram_enabled — Super-admin gate for the Instagram channel
-- ============================================================
-- When false (default), brand users do not see Instagram in the inbox
-- channel switcher or in Settings. Mirrors ai_agents_enabled (102).

ALTER TABLE accounts
  ADD COLUMN IF NOT EXISTS instagram_enabled boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN accounts.instagram_enabled IS
  'Super-admin gate: when false, brand users cannot see the Instagram inbox channel or settings.';

-- Only the Gifting Studio brand starts with Instagram on.
UPDATE accounts SET instagram_enabled = true WHERE name = 'Gifting Studio';
