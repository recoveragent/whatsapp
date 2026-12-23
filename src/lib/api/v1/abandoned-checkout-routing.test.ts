import { describe, expect, it, vi } from 'vitest';

const runFlowsForTrigger = vi.hoisted(() => vi.fn(async () => ({ started: ["flow"], no_active_flows: false })));

vi.mock('@/lib/flows/dispatch-external', () => ({ runFlowsForTrigger }));
vi.mock('@/lib/api/v1/external-send', () => ({ resolveOwnerUserId: vi.fn(async () => 'owner') }));
vi.mock('@/lib/shopify/ensure-contact', () => ({
  ensureShopifyContact: vi.fn(async () => ({ id: 'contact' })),
  ensureConversation: vi.fn(async () => ({ id: 'conversation', created: false })),
  deleteConversationIfEmpty: vi.fn(),
}));
vi.mock('@/lib/shopify/send-campaign', () => ({
  loadCampaign: vi.fn(async () => null),
  sendShopifyCampaign: vi.fn(),
}));

import { processRecoverAgentAbandonedCheckout } from './abandoned-checkout-event';

describe('Recover Agent trigger routing', () => {
  it.each([
    ['shopify_draft_abc_ingest', 'shopify_draft_order_abandoned'],
    ['shopify_abc_ingest', 'shopify_checkout_app_abandoned'],
    ['shopify_webhook_abc_ingest', 'shopify_checkout_app_abandoned'],
    [undefined, 'shopify_checkout_app_abandoned'],
  ])('%s starts %s flows', async (workflow_slug, triggerType) => {
    runFlowsForTrigger.mockClear();
    await processRecoverAgentAbandonedCheckout({
      db: {} as never,
      accountId: 'account',
      event: { checkout_id: '1', phone: '+919876543210', metadata: { workflow_slug } },
    });
    expect(runFlowsForTrigger).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ triggerType }),
    );
  });
});
