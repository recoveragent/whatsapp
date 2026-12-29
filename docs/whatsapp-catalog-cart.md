# Plan: WhatsApp catalog, cart and in-chat ordering

Status: phases 1 and 2 built (not yet tried on a real number); later phases proposed. Written 2026-12-29.

## Goal

A customer browses the brand's catalog in WhatsApp, adds items to a cart,
sends the cart, confirms delivery details, pays (or picks COD), and gets a
Shopify order.

## What exists today

| Piece | Where | Reuse |
|---|---|---|
| Shopify product cache, one row per variant | `shopify_products`, `lib/shopify/products-sync.ts` | Price, title, image and stock lookup |
| Product card and 10-card carousel | `lib/shopify/send-product-card.ts`, `send-product-carousel.ts` | Stay as they are |
| Address Message replies | `whatsapp/webhook/route.ts`, `vars.delivery_address` | Delivery details |
| Razorpay and Cashfree payment links, reminders, verification | `lib/payments/collect-payment.ts` | Payment |
| Shopify draft order, COD terms, completion, mark paid | `lib/shopify/recovery-orders.ts`, `lib/payments/shopify-order-sync.ts` | Order creation |

Gap: an incoming `order` message is saved as
`[Unsupported message type: order]`. Because that is non-empty text, the AI
agent can also try to answer it when no flow or automation does.

## Choices made in this plan

1. **Catalog source:** use the Meta catalog that Shopify's Facebook & Instagram
   channel already syncs. We don't build our own product feed.
2. **Payment first version:** the existing Razorpay / Cashfree links, plus COD.
   Native WhatsApp Pay is a later phase.
3. **Price:** always re-priced by Shopify. The `item_price` in the cart message
   is only what the customer saw.
4. **One open cart order per contact.** A newer cart replaces an unpaid one and
   cancels its payment link.

## Phase 0: setup and checks (per brand, before code is relied on)

- Connect the catalog to the WhatsApp Business Account in Meta's manager screens.
- Turn on catalog visibility. `POST /<PHONE_NUMBER_ID>/whatsapp_commerce_settings`
  takes `is_cart_enabled` (default true) and `is_catalog_visible` (default false).
- **Check the retailer ID format** of real items in Commerce Manager. It decides
  how a cart line maps to `shopify_variant_id`. Public sources disagree: a bare
  variant ID, or `shopify_<country>_<productId>_<variantId>`.
- Confirm the current access token can send catalog messages for that number.
  Meta's pages fetched for this plan did not state the connection permissions.

## Phase 1: receive cart orders

- Parse `message.type === 'order'`: `catalog_id`, `text`,
  `product_items[{ product_retailer_id, quantity, item_price, currency }]`.
- Store the lines in `messages.content_payload` (`type: "order"`) on a normal
  text message, so no change to the `messages` table is needed.
- Inbox bubble listing items, quantities and total, matched to product names.
- Keep the AI reply off for order messages until phase 4.
- Flow trigger "WhatsApp order received", with variables for item summary and total.

Done when a cart sent from a test phone shows correctly in the inbox and can
start a flow.

## Phase 2: send the catalog

- `meta-api.ts`: catalog message, single product, and multi-product list
  (up to 30 products in sections, text header required).
- Store `catalog_id` on the WhatsApp number's config, with a settings field.
- Flow node "Send catalog" (whole catalog, or chosen products) and an inbox
  action.
- These are free-form messages for an open chat. Reaching a customer outside the
  24-hour window needs an approved catalog or multi-product template; verify the
  template rules when building it.

## Phase 3: cart to paid Shopify order

- Table `whatsapp_cart_orders`: account, contact, source message ID (unique),
  lines, quoted amount, draft order ID, payment request ID, Shopify order ID,
  status (`received`, `quoted`, `awaiting_payment`, `placed`, `failed`,
  `replaced`). RLS by account membership.
- Flow steps: collect address, create the Shopify draft, show the summary with
  shipping and total, choose prepaid or COD.
- Prepaid: `collect_payment` gets a "use cart total" option, like its current
  checkout recovery option. Verified payment completes the draft and marks it paid.
- COD: confirm by button, then complete with payment terms, as recovery does.
- Move the shared draft-order code out of `recovery-orders.ts` rather than
  copying it.
- Shipping charge: recovery takes it from the abandoned checkout, which a cart
  does not have. Use Shopify's draft order calculation for available rates, and
  confirm that it returns them for the brand's shipping setup.
- A ready-made flow template for the whole journey.

Must hold:

- A replayed webhook or double tap never creates a second order or payment link.
- Out-of-stock or unknown items stop before payment, with a clear message.
- Payment after the link is replaced or expired is flagged for a human.

## Phase 4: AI agent

- Agent can send the catalog or a product list when the customer asks to browse.
- Agent answers questions about a received cart and hands checkout to the flow.
  It never computes totals itself.

## Phase 5 (optional): native WhatsApp Pay, India

`order_details` message with `review_and_pay`, so the customer pays inside
WhatsApp.

- Gateways: Razorpay, PayU, BillDesk, Zaakpay. INR only.
- Needs a verified merchant, a payment configuration in WhatsApp Manager, and a
  messaging tier of at least 1,000 a day.
- Payment status arrives in the `messages` webhook; Meta says to confirm it with
  the payment lookup API as well.
- UPI is capped at ₹5,00,000. An order with a successful or pending payment
  can't be cancelled.

## Testing

- Unit tests for retailer ID mapping, order parsing, totals and each status
  change.
- One real-number run per phase on a test brand: the cart button and order
  webhook can't be proven locally.

## Open questions

1. Which brand goes first, and is its Shopify catalog already in Commerce Manager?
2. Is COD needed in the first release?

## Sources

- [Receive order responses](https://developers.facebook.com/documentation/business-messaging/whatsapp/catalogs/receive-responses)
- [Order webhook reference](https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/reference/messages/order)
- [Multi-product messages](https://developers.facebook.com/documentation/business-messaging/whatsapp/catalogs/multi-product-messages)
- [Commerce settings](https://developers.facebook.com/documentation/business-messaging/whatsapp/catalogs/set-commerce-settings)
- [India payment gateways](https://developers.facebook.com/documentation/business-messaging/whatsapp/payments/payments-in/pg)
- Retailer ID format (community, unverified): [Shopify community thread](https://community.shopify.com/t/0-catalog-match-rate-facebook-instagram-app-sends-parent-product-id-as-content-ids-but-catalog-uses-variant-id/653321),
  [product ID format guide](https://awesomestoreapps.com/docs/product-ids-and-facebook-pixel-matching)
