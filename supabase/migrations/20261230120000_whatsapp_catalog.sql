-- ============================================================
-- WhatsApp catalog messages: the Meta catalog linked to each
-- number, and the `send_catalog` flow node.
-- Idempotent — safe to re-run.
-- ============================================================

ALTER TABLE public.whatsapp_config
  ADD COLUMN IF NOT EXISTS catalog_id TEXT,
  -- Set when the catalog's content IDs look like shopify_IN_<product>_<variant>.
  ADD COLUMN IF NOT EXISTS catalog_country TEXT;

ALTER TABLE public.flow_nodes DROP CONSTRAINT IF EXISTS flow_nodes_node_type_check;
ALTER TABLE public.flow_nodes ADD CONSTRAINT flow_nodes_node_type_check CHECK (node_type IN (
  'start','send_buttons','send_list','send_message','send_media','send_product',
  'send_catalog','send_template','collect_input','send_address','send_flow','condition',
  'switch','set_tag','handoff','wait','send_webhook','http_fetch','update_contact_field',
  'assign_conversation','create_deal','close_conversation','end','collect_payment',
  'ai_agent','recover_checkout','shopify_order_tag'
));
