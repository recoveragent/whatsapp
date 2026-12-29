import { describe, expect, it } from 'vitest';

import { buildCatalogInteractive, catalogRetailerId } from './catalog-message';

describe('catalog messages', () => {
  it('builds both content ID formats', () => {
    const product = { shopify_product_id: 9, shopify_variant_id: 222 };
    expect(catalogRetailerId(product, null)).toBe('222');
    expect(catalogRetailerId(product, 'in')).toBe('shopify_IN_9_222');
  });

  it('sends the whole catalog without a catalog ID', () => {
    expect(buildCatalogInteractive({ bodyText: ' Shop ' })).toEqual({
      type: 'catalog_message',
      body: { text: 'Shop' },
      action: { name: 'catalog_message' },
    });
  });

  it('picks a single product or a list by count', () => {
    const base = { catalogId: '55', bodyText: 'Shop', footerText: 'Bye' };
    expect(buildCatalogInteractive({ ...base, retailerIds: ['1'] })).toMatchObject({
      type: 'product',
      footer: { text: 'Bye' },
      action: { catalog_id: '55', product_retailer_id: '1' },
    });
    expect(buildCatalogInteractive({ ...base, retailerIds: ['1', '2'] })).toMatchObject({
      type: 'product_list',
      header: { type: 'text', text: 'Our products' },
      action: {
        sections: [
          { product_items: [{ product_retailer_id: '1' }, { product_retailer_id: '2' }] },
        ],
      },
    });
  });

  it('refuses what Meta would reject', () => {
    expect(() => buildCatalogInteractive({ bodyText: ' ' })).toThrow('message text');
    expect(() => buildCatalogInteractive({ bodyText: 'x', retailerIds: ['1'] })).toThrow(
      'catalog ID',
    );
    expect(() =>
      buildCatalogInteractive({
        bodyText: 'x',
        catalogId: '5',
        retailerIds: Array.from({ length: 31 }, (_, i) => String(i)),
      }),
    ).toThrow('at most 30');
  });
});
