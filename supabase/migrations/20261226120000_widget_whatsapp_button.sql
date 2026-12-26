-- The website widget can be a plain WhatsApp floating button instead of the
-- AI chat. `whatsapp_message` is what the visitor's chat opens pre-filled with;
-- NULL uses the default line.
ALTER TABLE public.website_widget_config
  ADD COLUMN mode text NOT NULL DEFAULT 'ai_chat'
    CHECK (mode IN ('ai_chat', 'whatsapp')),
  ADD COLUMN whatsapp_message text
    CHECK (whatsapp_message IS NULL OR char_length(btrim(whatsapp_message)) BETWEEN 1 AND 300);
