-- ============================================================
-- Flows: `template_response` trigger.
-- Starts a flow when a customer taps a quick-reply button on a chosen
-- WhatsApp template (from a broadcast, automation, flow or inbox send).
-- trigger_config: { template_name, template_language?, buttons: string[] }
-- Idempotent — safe to re-run.
-- ============================================================

ALTER TABLE flows
  DROP CONSTRAINT IF EXISTS flows_trigger_type_check;

ALTER TABLE flows
  ADD CONSTRAINT flows_trigger_type_check
  CHECK (trigger_type IN (
    'keyword',
    'template_response',
    'first_inbound_message',
    'manual',
    'new_message_received',
    'webhook_received',
    'shopify_order_placed',
    'shopify_order_updated',
    'shopify_order_fulfilled',
    'shopify_order_cancelled',
    'shopify_order_partially_fulfilled',
    'shopify_checkout_abandoned',
    'shopify_checkout_app_abandoned',
    'woocommerce_order_placed',
    'woocommerce_order_updated',
    'woocommerce_order_completed',
    'woocommerce_order_cancelled',
    'tag_added',
    'conversation_assigned',
    'time_based',
    'google_sheet_row'
  ));
