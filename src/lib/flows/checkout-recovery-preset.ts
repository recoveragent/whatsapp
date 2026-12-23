import type { FlowSnapshot, FlowNodeSnapshot } from './clone-flow-snapshot';

function node(
  node_key: string,
  node_type: string,
  config: Record<string, unknown>,
  x: number,
  y: number
): FlowNodeSnapshot {
  return { node_key, node_type, config, position_x: x, position_y: y };
}

/** Brand copies remain drafts until their WhatsApp templates and gateway are configured. */
export const CHECKOUT_RECOVERY_SNAPSHOT: FlowSnapshot = {
  name: 'Abandoned checkout — COD or UPI',
  description:
    'Recover Agent / checkout-app recovery. Customers pick COD or UPI, then confirm or change their address in WhatsApp. Online payments use the saved checkout total and create a paid Shopify order. Select approved recovery_payment_choice_v2 and recovery_payment_request templates for each brand before activation. Native Shopify stores can change the trigger to Shopify: abandoned checkout.',
  trigger_type: 'shopify_checkout_app_abandoned',
  trigger_config: {
    phone_path: 'phone',
    name_path: 'customer_name',
    variable_mappings: {
      checkout_id: 'checkout_id',
      checkout_url: 'checkout_url',
      order_total: 'amount',
    },
    skip_recent_order_enabled: true,
    skip_recent_order_days: 1,
  },
  entry_node_id: 'start',
  fallback_policy: {
    // Questions go to the inbox or AI agent; the buttons stay tappable.
    on_unknown_reply: 'ignore',
    max_reprompts: 2,
    on_timeout_hours: 24,
    on_exhaust: 'handoff',
  },
  exit_config: {
    conditions: [{ id: 'agent_assigned', type: 'conversation_assigned' }],
  },
  nodes: [
    node('start', 'start', { next_node_key: 'recovery_message' }, 0, 0),
    node(
      'recovery_message',
      'send_template',
      {
        template_name: 'recovery_payment_choice_v2',
        language: 'en_US',
        variables: {
          // Each brand uploads its header image fallback in the flow before activation.
          header_media: '{{ vars.product_image }}',
          '1': '{{ vars.customer_name | "there" }}',
          '2': '{{ vars.order_items | "Your cart" }}',
          '3': '{{ vars.order_total | "-" }}',
        },
        buttons: [
          { reply_id: 'Cash on Delivery', title: 'Cash on Delivery', next_node_key: 'review_cod' },
          { reply_id: 'Pay by UPI', title: 'Pay by UPI', next_node_key: 'review_upi' },
          { reply_id: 'I have a question', title: 'I have a question', next_node_key: 'ask_question' },
        ],
        next_node_key: '',
      },
      0,
      150
    ),
    node(
      // Waits here: the typed question goes to the inbox or AI agent, and
      // the customer can still order when ready.
      'ask_question',
      'send_buttons',
      {
        text: 'Sure, please type your question and we will help.\nWhenever you are ready, choose how to pay.',
        buttons: [
          { reply_id: 'ask_cod', title: 'Cash on Delivery', next_node_key: 'review_cod' },
          { reply_id: 'ask_upi', title: 'Pay by UPI', next_node_key: 'review_upi' },
        ],
      },
      0,
      330
    ),
    node(
      'review_cod',
      'recover_checkout',
      {
        action: 'prepare_cod',
        cod_mode: 'create_order',
        ready_next: 'confirm_cod',
        checkout_next: 'checkout_link',
        failed_next: 'assistance',
        address_next: 'address_cod',
      },
      -320,
      330
    ),
    node(
      'confirm_cod',
      'send_buttons',
      {
        text: '{{ vars.checkout_order_summary | "Please contact us to review your order." }}\n\nPayment: Cash on Delivery. Place this order?\nPrefer UPI? Tap Pay by UPI above.',
        buttons: [
          { reply_id: 'confirm_cod', title: 'Confirm order', next_node_key: 'place_cod' },
          { reply_id: 'change_address', title: 'Change address', next_node_key: 'address_cod' },
          { reply_id: 'cancel_recovery', title: 'Not now', next_node_key: 'not_now' },
        ],
      },
      -320,
      540
    ),
    node(
      'address_cod',
      'send_address',
      {
        body_text: 'Please share your delivery address. You can check the order before it is placed.',
        country: 'IN',
        var_key: 'delivery_address',
        // A saved-address reply carries no fields, so always ask for them.
        prefill_from_shopify: false,
        next_node_key: 'review_cod',
      },
      -640,
      540
    ),
    node(
      'place_cod',
      'recover_checkout',
      {
        action: 'place_cod',
        cod_mode: 'create_order',
        ready_next: 'cod_receipt',
        checkout_next: 'assistance',
        failed_next: 'assistance',
      },
      -320,
      760
    ),
    node(
      'cod_receipt',
      'send_message',
      {
        text: 'Your COD order {{ vars.order_number | "confirmed" }} has been placed. Pay INR {{ vars.checkout_amount | "the confirmed total" }} on delivery. Thank you!',
        next_node_key: 'end',
      },
      -320,
      960
    ),
    node(
      'checkout_link',
      'send_message',
      {
        text: 'Please complete your order securely here: {{ vars.checkout_url | "Please ask our team for your checkout link." }}\nYou can review your address and choose from the payment options available on checkout.',
        next_node_key: 'end',
      },
      -640,
      760
    ),
    node(
      'review_upi',
      'recover_checkout',
      {
        // Unsupported carts get the checkout link before any payment exists.
        action: 'prepare_prepaid',
        cod_mode: 'create_order',
        ready_next: 'confirm_upi',
        checkout_next: 'checkout_link',
        failed_next: 'assistance',
        address_next: 'address_upi',
      },
      320,
      330
    ),
    node(
      'confirm_upi',
      'send_buttons',
      {
        text: '{{ vars.checkout_order_summary | "Please contact us to review your order." }}\n\nPayment: UPI. Confirm to get your payment link.\nPrefer cash? Tap Cash on Delivery above.',
        buttons: [
          { reply_id: 'confirm_upi', title: 'Confirm and pay', next_node_key: 'collect_checkout_payment' },
          { reply_id: 'change_address', title: 'Change address', next_node_key: 'address_upi' },
          { reply_id: 'cancel_recovery', title: 'Not now', next_node_key: 'not_now' },
        ],
      },
      320,
      540
    ),
    node(
      'address_upi',
      'send_address',
      {
        body_text: 'Please share your delivery address. You can check the order before you pay.',
        country: 'IN',
        var_key: 'delivery_address',
        prefill_from_shopify: false,
        next_node_key: 'review_upi',
      },
      640,
      540
    ),
    node(
      'collect_checkout_payment',
      'collect_payment',
      {
        provider: 'razorpay',
        razorpay_checkout: 'upi',
        currency: 'INR',
        amount: 0,
        shopify_checkout_recovery: true,
        description: 'Complete your checkout',
        expiry_hours: 1,
        reminder_minutes: 15,
        max_reminders: 1,
        request_template: {
          template_name: 'recovery_payment_request',
          language: 'en_US',
          variables: {
            '1': '{{ vars.customer_name | "Customer" }}',
            '2': '{{ vars.payment_amount | "See payment page" }}',
            // Pay now button. The link is created before sending, and a
            // mismatched link is refused, so the fallback is never sent.
            button_0: '{{ vars.payment_url_suffix | "payment-link-unavailable" }}',
          },
          next_node_key: '',
        },
        reminder_template: {
          template_name: 'recovery_payment_request',
          language: 'en_US',
          variables: {
            '1': '{{ vars.customer_name | "Customer" }}',
            '2': '{{ vars.payment_amount | "See payment page" }}',
            // Pay now button. The link is created before sending, and a
            // mismatched link is refused, so the fallback is never sent.
            button_0: '{{ vars.payment_url_suffix | "payment-link-unavailable" }}',
          },
          next_node_key: '',
        },
        paid_next: 'paid_receipt',
        expired_next: 'payment_expired',
        failed_next: 'assistance',
      },
      320,
      760
    ),
    node(
      'paid_receipt',
      'send_message',
      {
        text: 'Payment received. Your order {{ vars.order_number | "confirmed" }} has been placed successfully. Thank you!',
        next_node_key: 'end',
      },
      320,
      960
    ),
    node(
      'payment_expired',
      'send_buttons',
      {
        text: 'Your payment link has expired. Would you like to try again?',
        buttons: [
          { reply_id: 'new_link', title: 'New payment link', next_node_key: 'review_upi' },
          { reply_id: 'switch_cod', title: 'Cash on Delivery', next_node_key: 'review_cod' },
          { reply_id: 'cancel_recovery', title: 'Not now', next_node_key: 'not_now' },
        ],
      },
      640,
      960
    ),
    node(
      'not_now',
      'send_message',
      {
        text: 'No problem, your cart is saved. Finish any time: {{ vars.checkout_url | "just message us here" }}',
        next_node_key: 'end',
      },
      0,
      960
    ),
    node(
      'assistance',
      'send_message',
      {
        text: 'We could not finish this order automatically. Our team will help you. If you have already paid, please do not pay again.',
        next_node_key: 'handoff',
      },
      80,
      1140
    ),
    node(
      'handoff',
      'handoff',
      {
        note: 'Checkout recovery needs assistance. Check payment status and Shopify recovery reference before placing an order or requesting payment.',
      },
      160,
      1320
    ),
    node('end', 'end', {}, -320, 1140),
  ],
};
