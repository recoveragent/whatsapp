import { beforeEach, describe, expect, it, vi } from 'vitest';

const byHandles = vi.fn();
vi.mock('@/lib/shopify/product-store', () => ({
  getShopifyCatalogProductsByHandles: (args: unknown) => byHandles(args),
  getShopifyCatalogProduct: vi.fn(),
  searchShopifyProducts: vi.fn(),
}));

import {
  productHandlesInText,
  removeProductLinks,
  resolveLinkedProducts,
} from './reply-products';
import { isProductRecommendationQuery } from './product-recommendations';

const variant = (id: number, variant_title: string, price: string) => ({
  shopify_product_id: 1,
  shopify_variant_id: id,
  handle: 'crystal-bracelet',
  title: 'Choose Your Crystal Bracelet',
  variant_title,
  price,
  currency: 'INR',
  in_stock: true,
  image_url: 'https://cdn.example.com/a.jpg',
});

beforeEach(() => byHandles.mockReset());

describe('product links in a reply', () => {
  const reply =
    'You can select it here: https://shop.example.com/products/crystal-bracelet.';

  it('finds handles and removes only the links sent as cards', () => {
    expect(productHandlesInText(reply)).toEqual(['crystal-bracelet']);
    expect(removeProductLinks(reply, new Set(['crystal-bracelet']))).toBe(
      'You can select it here.'
    );
    expect(removeProductLinks(reply, new Set(['other']))).toBe(reply);
  });

  it('keeps the name of a markdown link sent as a card', () => {
    expect(
      removeProductLinks(
        'Try [Crystal Bracelet](https://shop.example.com/products/crystal-bracelet).',
        new Set(['crystal-bracelet'])
      )
    ).toBe('Try Crystal Bracelet.');
  });

  it('ignores collection and page links', () => {
    expect(
      productHandlesInText(
        'https://shop.example.com/collections/services-1 https://shop.example.com/pages/shipping-policy'
      )
    ).toEqual([]);
  });

  it('picks the variant the conversation is about', async () => {
    byHandles.mockResolvedValue([
      variant(1, 'Howlite', '999'),
      variant(2, 'Pyrite (Wealth)', '1499'),
    ]);
    const [product] = await resolveLinkedProducts(
      {} as never,
      'account',
      ['crystal-bracelet'],
      'pyrite bracelet for money'
    );
    expect(product.shopify_variant_id).toBe(2);
  });
});

describe('stated needs', () => {
  it.each([
    'i wan to improve my love life',
    'paise ki dikkat hai',
    'money problem',
    'something for protection',
    'naukri ke liye',
  ])('counts "%s" as a product ask', (text) => {
    expect(isProductRecommendationQuery(text)).toBe(true);
  });

  it.each(['ok thanks', 'what are your timings', 'I love it'])(
    'does not count "%s"',
    (text) => {
      expect(isProductRecommendationQuery(text)).toBe(false);
    }
  );
});
