/**
 * WhatsApp cart orders: the `type: "order"` message Meta sends when a
 * customer submits a cart from a catalog or product message.
 *
 * Prices here are what the customer saw in the catalog. They are for
 * display and routing only — never charge from them.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

export interface CartOrderItem {
  retailer_id: string;
  quantity: number;
  item_price: number;
  currency: string;
  /** Product name from the synced store catalog, when the ID matched. */
  title?: string;
}

export interface CartOrderPayload {
  type: 'order';
  catalog_id: string;
  note: string;
  items: CartOrderItem[];
  item_count: number;
  total: number;
  currency: string;
}

export function parseCartOrder(order: unknown): CartOrderPayload | null {
  if (!order || typeof order !== 'object') return null;
  const raw = order as Record<string, unknown>;
  const items: CartOrderItem[] = [];
  for (const entry of Array.isArray(raw.product_items) ? raw.product_items : []) {
    const item = (entry ?? {}) as Record<string, unknown>;
    const retailerId = String(item.product_retailer_id ?? '').trim();
    const quantity = Number(item.quantity);
    if (!retailerId || !Number.isFinite(quantity) || quantity <= 0) continue;
    const price = Number(item.item_price);
    items.push({
      retailer_id: retailerId,
      quantity,
      item_price: Number.isFinite(price) ? price : 0,
      currency: String(item.currency ?? '').trim().toUpperCase(),
    });
  }
  if (items.length === 0) return null;
  const total = items.reduce((sum, i) => sum + i.item_price * i.quantity, 0);
  return {
    type: 'order',
    catalog_id: String(raw.catalog_id ?? ''),
    note: typeof raw.text === 'string' ? raw.text.trim() : '',
    items,
    item_count: items.reduce((sum, i) => sum + i.quantity, 0),
    total: Math.round(total * 100) / 100,
    currency: items[0]!.currency,
  };
}

/**
 * The Shopify variant behind a catalog retailer ID. Shopify's Meta channel
 * uses either the bare variant ID or `shopify_<country>_<product>_<variant>`.
 */
export function variantIdFromRetailerId(retailerId: string): string | null {
  const match = /^(?:shopify_[a-z]{2}_\d+_)?(\d+)$/i.exec(retailerId.trim());
  return match ? match[1]! : null;
}

export function formatCartAmount(amount: number, currency: string): string {
  const value = Number.isInteger(amount) ? String(amount) : amount.toFixed(2);
  if (currency === 'INR') return `₹${value}`;
  return currency ? `${currency} ${value}` : value;
}

export function cartItemLines(payload: CartOrderPayload): string {
  return payload.items
    .map(
      (i) =>
        `${i.quantity} × ${i.title ?? i.retailer_id} — ${formatCartAmount(i.item_price * i.quantity, i.currency)}`,
    )
    .join('\n');
}

export function formatCartOrder(payload: CartOrderPayload): string {
  return [
    `Cart order (${payload.item_count} item${payload.item_count === 1 ? '' : 's'})`,
    cartItemLines(payload),
    `Total: ${formatCartAmount(payload.total, payload.currency)}`,
    ...(payload.note ? [`Note: ${payload.note}`] : []),
  ].join('\n');
}

/** Run variables available to a flow started by a cart. */
export function cartFlowVars(payload: CartOrderPayload): Record<string, string> {
  return {
    cart_items: cartItemLines(payload),
    cart_item_count: String(payload.item_count),
    cart_total: String(payload.total),
    cart_currency: payload.currency,
    cart_note: payload.note,
  };
}

/** Adds product names. A failed lookup keeps the retailer IDs: never lose the order. */
export async function nameCartItems(
  db: SupabaseClient,
  accountId: string,
  payload: CartOrderPayload,
): Promise<CartOrderPayload> {
  const variantIds = payload.items
    .map((i) => variantIdFromRetailerId(i.retailer_id))
    .filter((id): id is string => id !== null);
  if (variantIds.length === 0) return payload;
  try {
    const { data, error } = await db
      .from('shopify_products')
      .select('shopify_variant_id, title, variant_title')
      .eq('account_id', accountId)
      .in('shopify_variant_id', variantIds);
    if (error) throw new Error(error.message);
    const names = new Map(
      (data ?? []).map((row) => {
        const variant = row.variant_title as string | null;
        return [
          String(row.shopify_variant_id),
          variant && variant !== 'Default Title'
            ? `${row.title} (${variant})`
            : (row.title as string),
        ];
      }),
    );
    return {
      ...payload,
      items: payload.items.map((item) => {
        const title = names.get(variantIdFromRetailerId(item.retailer_id) ?? '');
        return title ? { ...item, title } : item;
      }),
    };
  } catch (error) {
    console.error(
      '[cart-order] product lookup failed:',
      error instanceof Error ? error.message : error,
    );
    return payload;
  }
}
