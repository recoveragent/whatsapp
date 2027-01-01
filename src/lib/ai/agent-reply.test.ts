import type { SupabaseClient } from '@supabase/supabase-js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { generateAgentReply } from './agent-reply';
import { AiError, type AiConfig } from './types';

const h = vi.hoisted(() => ({
  generateReply: vi.fn(),
  retrieveKnowledge: vi.fn(),
  retrieveShopifyContext: vi.fn(),
}));

vi.mock('./generate', () => ({ generateReply: h.generateReply }));
vi.mock('./product-delivery', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./product-delivery')>()),
  loadRecommendationStore: async () => ({
    shopDomain: 'shop.example.com',
    carouselEnabled: true,
  }),
}));
vi.mock('./product-recommendations', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./product-recommendations')>()),
  resolveRecommendedProducts: async () => [
    { shopify_product_id: 1, shopify_variant_id: 2, title: 'Rose Quartz' },
  ],
}));
vi.mock('./knowledge', () => ({ retrieveKnowledge: h.retrieveKnowledge }));
vi.mock('./shopify-context', () => ({
  retrieveShopifyContext: h.retrieveShopifyContext,
}));
vi.mock('./store-profile', () => ({ loadStoreProfile: async () => null }));
vi.mock('./reply-guidance', () => ({
  loadReplyGuidance: async () => [],
  formatReplyGuidance: () => null,
}));

const baseArgs = {
  db: {} as SupabaseClient,
  accountId: 'acct-1',
  config: { systemPrompt: null } as unknown as AiConfig,
  messages: [{ role: 'user' as const, content: 'What are your hours?' }],
};

beforeEach(() => {
  vi.clearAllMocks();
  h.retrieveKnowledge.mockResolvedValue([]);
  h.retrieveShopifyContext.mockResolvedValue('ORDER #1001 shipped');
  h.generateReply.mockResolvedValue({
    text: 'We open at 9.',
    handoff: false,
    usage: null,
    quickReplies: ['Thanks'],
  });
});

describe('generateAgentReply', () => {
  it('retrieves no order data without a verified contact', async () => {
    const outcome = await generateAgentReply(baseArgs);

    expect(h.retrieveShopifyContext).not.toHaveBeenCalled();
    expect(h.generateReply.mock.calls[0][0].systemPrompt).not.toContain(
      'ORDER #1001'
    );
    expect(outcome.status).toBe('generated');
  });

  it('grounds the reply in orders for a verified contact', async () => {
    await generateAgentReply({ ...baseArgs, verifiedContactId: 'contact-1' });

    expect(h.retrieveShopifyContext).toHaveBeenCalledWith(
      baseArgs.db,
      'acct-1',
      'contact-1',
      expect.any(Object)
    );
    expect(h.generateReply.mock.calls[0][0].systemPrompt).toContain(
      'ORDER #1001'
    );
  });

  it('keeps the WhatsApp prompt by default', async () => {
    await generateAgentReply(baseArgs);

    const { systemPrompt } = h.generateReply.mock.calls[0][0];
    expect(systemPrompt).toContain('recent WhatsApp conversation');
    expect(systemPrompt).not.toContain('Website chat rule');
  });

  it('tells the website agent where it is and not to collect order numbers', async () => {
    await generateAgentReply({ ...baseArgs, channel: 'website' });

    const { systemPrompt } = h.generateReply.mock.calls[0][0];
    expect(systemPrompt).toContain('prefers to continue on WhatsApp');
    expect(systemPrompt).toContain('chat widget');
    expect(systemPrompt).toContain('do not ask for an order number');
  });

  it('returns the reply for the channel to deliver', async () => {
    const outcome = await generateAgentReply(baseArgs);

    expect(outcome).toEqual({
      status: 'generated',
      reply: {
        text: 'We open at 9.',
        handoff: false,
        quickReplies: ['Thanks'],
        usage: null,
        recommendedProducts: [],
        recommendationStore: null,
        hasProductCards: false,
      },
    });
  });

  it('reports a provider failure without throwing', async () => {
    const error = new AiError('bad key', { code: 'invalid_key', status: 401 });
    h.generateReply.mockRejectedValue(error);

    await expect(generateAgentReply(baseArgs)).resolves.toEqual({
      status: 'generation_failed',
      error,
    });
  });

  it('throws when retrieval fails, so it is not mistaken for a provider failure', async () => {
    h.retrieveKnowledge.mockRejectedValue(new Error('db down'));

    await expect(generateAgentReply(baseArgs)).rejects.toThrow('db down');
    expect(h.generateReply).not.toHaveBeenCalled();
  });
});

describe('product cards and questions', () => {
  const ask = (content: string) =>
    generateAgentReply({
      ...baseArgs,
      messages: [{ role: 'user', content }],
    });

  beforeEach(() => {
    h.generateReply.mockResolvedValue({
      text: 'Are you single, or in a relationship?',
      handoff: false,
      usage: null,
      quickReplies: ['Single', 'In a relationship'],
    });
  });

  it('holds cards back while asking about a stated need', async () => {
    const outcome = await ask('i want to improve my love life');
    expect(outcome).toMatchObject({
      reply: {
        recommendedProducts: [],
        hasProductCards: false,
        quickReplies: ['Single', 'In a relationship'],
      },
    });
  });

  it('keeps cards when the customer asks to see products', async () => {
    const outcome = await ask('show me something to improve my love life');
    expect(outcome).toMatchObject({ reply: { hasProductCards: true } });
  });

  it('keeps cards when the reply asks nothing', async () => {
    h.generateReply.mockResolvedValue({
      text: 'These may suit you.',
      handoff: false,
      usage: null,
    });
    const outcome = await ask('i want to improve my love life');
    expect(outcome).toMatchObject({ reply: { hasProductCards: true } });
  });
});
