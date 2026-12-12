import { describe, expect, it } from 'vitest';
import { shopifyPresetQuery } from './segment-presets';

describe('Shopify segment presets', () => {
  it('uses the store calendar date around midnight', () => {
    const now = new Date('2026-12-09T20:00:00Z');
    expect(shopifyPresetQuery('preset:recent:30', 'Asia/Kolkata', now)).toBe('last_order_date >= 2026-11-10');
    expect(shopifyPresetQuery('preset:inactive:90', 'Asia/Kolkata', now)).toBe('number_of_orders >= 1 AND last_order_date < 2026-09-11');
  });
  it('validates inputs before inserting them into a segment query', () => {
    expect(shopifyPresetQuery('preset:high_value:250.50', 'UTC')).toBe('amount_spent >= 250.50');
    for (const id of ['preset:recent:0', 'preset:recent:3651', 'preset:high_value:0', 'preset:high_value:5 OR number_of_orders > 0', 'preset:unknown']) {
      expect(shopifyPresetQuery(id, 'UTC')).toBeNull();
    }
  });
});
