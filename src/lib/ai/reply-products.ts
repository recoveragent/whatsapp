import type { SupabaseClient } from '@supabase/supabase-js';
import {
  getShopifyCatalogProductsByHandles,
  type ShopifyCatalogProduct,
} from '@/lib/shopify/product-store';
import {
  productMatchScore,
  weightedSearchTerms,
  extractProductSearchTerms,
} from './product-recommendations';
import {
  productMatchesPreferences,
  type ProductPreferences,
} from './product-preferences';

/** A link to a product page on any domain: stores use custom domains. */
const PRODUCT_LINK_PATTERN =
  /https?:\/\/[^\s()<>]*?\/products\/([^\s/?#()<>]+)(?:[?#][^\s()<>]*[^\s()<>.,!;:])?\/?/gi;

function handleFrom(raw: string): string {
  const trimmed = raw.replace(/[.,!;:*_'"\]]+$/, '');
  try {
    return decodeURIComponent(trimmed).toLowerCase();
  } catch {
    return trimmed.toLowerCase();
  }
}

/** Product handles the reply links to, in order, without repeats. */
export function productHandlesInText(text: string): string[] {
  return [
    ...new Set(
      [...text.matchAll(PRODUCT_LINK_PATTERN)].map((match) =>
        handleFrom(match[1])
      )
    ),
  ].filter(Boolean);
}

/** Drop the links that are being sent as cards instead. */
export function removeProductLinks(
  text: string,
  handles: ReadonlySet<string>
): string {
  return text
    .replace(
      // "[Name](url)": keep the name, not an empty pair of brackets.
      /\[([^\]\n]+)\]\((https?:\/\/[^\s()]+)\)/g,
      (link, label: string, url: string) =>
        productHandlesInText(url).some((handle) => handles.has(handle))
          ? label
          : link
    )
    .replace(PRODUCT_LINK_PATTERN, (url, handle: string) => {
      if (!handles.has(handleFrom(handle))) return url;
      // Keep the sentence's own punctuation.
      return url.match(/[.,!;:]+$/)?.[0] ?? '';
    })
    .replace(/[ \t]*:[ \t]*\.?[ \t]*$/gm, '.')
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * One catalog variant per linked product. A listing that covers many choices
 * ("Choose Your Crystal Bracelet": Pyrite, Rose Quartz…) uses the variant
 * the conversation is about, so the card shows that variant and its price.
 */
export async function resolveLinkedProducts(
  db: SupabaseClient,
  accountId: string,
  handles: string[],
  context: string,
  preferences: ProductPreferences = {}
): Promise<ShopifyCatalogProduct[]> {
  const rows = await getShopifyCatalogProductsByHandles({
    db,
    accountId,
    handles,
  });
  const terms = weightedSearchTerms(extractProductSearchTerms(context));
  return handles.flatMap((handle) => {
    const variants = rows.filter(
      (row) =>
        row.handle?.toLowerCase() === handle &&
        productMatchesPreferences(row, preferences)
    );
    const score = (variant: ShopifyCatalogProduct) =>
      productMatchScore(
        { title: variant.variant_title ?? '', variant_title: null },
        terms
      );
    const best = variants.sort(
      (a, b) =>
        score(b) - score(a) ||
        Number(!!b.image_url) - Number(!!a.image_url) ||
        Number(a.price) - Number(b.price)
    )[0];
    return best ? [best] : [];
  });
}
