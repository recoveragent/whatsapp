/** Stable, server-validated definitions for Shopify customer audiences. */
export const SHOPIFY_SEGMENT_PRESETS = [
  { id: 'preset:all', name: 'All Shopify customers', description: 'All customers in Shopify' },
  { id: 'preset:never', name: 'Never purchased', description: 'No orders' },
  { id: 'preset:once', name: 'One-time buyers', description: 'Exactly one order' },
  { id: 'preset:repeat', name: 'Repeat buyers', description: 'At least two orders' },
  { id: 'preset:recent:30', name: 'Recent buyers', description: 'Last order within the past 30 days' },
  { id: 'preset:inactive:90', name: 'Inactive buyers', description: 'Last order more than 90 days ago' },
] as const;

/** Uses absolute dates so synchronous and asynchronous Shopify queries agree. */
export function shopifyPresetQuery(id: string, timezone: string, now = new Date()): string | null {
  const fixed: Record<string, string> = {
    'preset:all': 'number_of_orders >= 0',
    'preset:never': 'number_of_orders = 0',
    'preset:once': 'number_of_orders = 1',
    'preset:repeat': 'number_of_orders >= 2',
  };
  if (fixed[id]) return fixed[id];
  const match = /^preset:(recent|inactive):(\d{1,4})$/.exec(id);
  if (match) {
    const days = Number(match[2]);
    if (days < 1 || days > 3650) return null;
    const parts = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now);
    const get = (type: string) => Number(parts.find(part => part.type === type)?.value);
    const date = new Date(Date.UTC(get('year'), get('month') - 1, get('day') - days)).toISOString().slice(0, 10);
    return match[1] === 'recent' ? `last_order_date >= ${date}` : `number_of_orders >= 1 AND last_order_date < ${date}`;
  }
  const value = /^preset:high_value:(\d{1,9}(?:\.\d{1,2})?)$/.exec(id)?.[1];
  if (value && Number(value) > 0) return `amount_spent >= ${value}`;
  return null;
}
