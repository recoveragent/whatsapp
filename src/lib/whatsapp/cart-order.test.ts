import { describe, expect, it } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

import {
  cartFlowVars,
  formatCartOrder,
  nameCartItems,
  parseCartOrder,
  variantIdFromRetailerId,
} from './cart-order';

const order = {
  catalog_id: 'cat-1',
  text: ' Please gift wrap ',
  product_items: [
    { product_retailer_id: '111', quantity: 2, item_price: 249.5, currency: 'INR' },
    { product_retailer_id: 'shopify_IN_9_222', quantity: 1, item_price: 100, currency: 'INR' },
  ],
};

function fakeDb(result: { data?: unknown; error?: { message: string } }) {
  const query = {
    select: () => query,
    eq: () => query,
    in: async () => ({ data: result.data ?? null, error: result.error ?? null }),
  };
  return { from: () => query } as unknown as SupabaseClient;
}

describe('cart orders', () => {
  it('parses lines, counts and the total', () => {
    expect(parseCartOrder(order)).toMatchObject({
      type: 'order',
      catalog_id: 'cat-1',
      note: 'Please gift wrap',
      item_count: 3,
      total: 599,
      currency: 'INR',
    });
  });

  it('rejects an order with no usable lines', () => {
    expect(parseCartOrder(undefined)).toBeNull();
    expect(parseCartOrder({ product_items: [] })).toBeNull();
    expect(
      parseCartOrder({ product_items: [{ product_retailer_id: '1', quantity: 0 }] }),
    ).toBeNull();
  });

  it('reads the variant ID from both retailer ID formats', () => {
    expect(variantIdFromRetailerId('111')).toBe('111');
    expect(variantIdFromRetailerId('shopify_IN_9_222')).toBe('222');
    expect(variantIdFromRetailerId('SKU-RED-1')).toBeNull();
  });

  it('names items from the synced catalog and fills flow variables', async () => {
    const db = fakeDb({
      data: [
        { shopify_variant_id: 111, title: 'Mug', variant_title: 'Default Title' },
        { shopify_variant_id: 222, title: 'Tee', variant_title: 'Large' },
      ],
    });
    const named = await nameCartItems(db, 'acc-1', parseCartOrder(order)!);
    expect(formatCartOrder(named)).toBe(
      'Cart order (3 items)\n2 × Mug — ₹499\n1 × Tee (Large) — ₹100\nTotal: ₹599\nNote: Please gift wrap',
    );
    expect(cartFlowVars(named)).toMatchObject({
      cart_total: '599',
      cart_item_count: '3',
      cart_currency: 'INR',
    });
  });

  it('keeps the order when the product lookup fails', async () => {
    const named = await nameCartItems(
      fakeDb({ error: { message: 'down' } }),
      'acc-1',
      parseCartOrder(order)!,
    );
    expect(formatCartOrder(named)).toContain('2 × 111 — ₹499');
  });
});
