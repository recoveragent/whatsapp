/**
 * Payloads for WhatsApp's three catalog messages: the whole catalog, one
 * product, or a list of up to 30. Pure, so the flow builder, validator and
 * sender share the same limits.
 */

export const CATALOG_LIMITS = {
  products: 30,
  body: 1024,
  header: 60,
  footer: 60,
  sectionTitle: 24,
} as const;

export const DEFAULT_CATALOG_BODY = 'Browse our catalog and add what you like to your cart.';
export const DEFAULT_CATALOG_HEADER = 'Our products';

/**
 * A product's "Content ID" in the Meta catalog. Without a country code it is
 * the bare Shopify variant ID; with one it is the
 * `shopify_<country>_<product>_<variant>` form.
 */
export function catalogRetailerId(
  product: { shopify_product_id: string | number; shopify_variant_id: string | number },
  country: string | null | undefined,
): string {
  const code = country?.trim().toUpperCase();
  return code
    ? `shopify_${code}_${product.shopify_product_id}_${product.shopify_variant_id}`
    : String(product.shopify_variant_id);
}

export interface CatalogMessageArgs {
  /** Omit or leave empty to send the whole catalog. */
  retailerIds?: string[];
  /** Needed for product and product-list messages only. */
  catalogId?: string | null;
  bodyText: string;
  /** Product lists only, where Meta requires it. */
  headerText?: string;
  footerText?: string;
}

export function buildCatalogInteractive(args: CatalogMessageArgs): Record<string, unknown> {
  const body = args.bodyText.trim();
  const footer = args.footerText?.trim();
  const ids = args.retailerIds ?? [];
  if (!body) throw new Error('Catalog messages need message text.');
  if (body.length > CATALOG_LIMITS.body) {
    throw new Error(`Catalog message text exceeds ${CATALOG_LIMITS.body} characters.`);
  }
  if (footer && footer.length > CATALOG_LIMITS.footer) {
    throw new Error(`Catalog footer exceeds ${CATALOG_LIMITS.footer} characters.`);
  }
  if (ids.length > CATALOG_LIMITS.products) {
    throw new Error(`A product list holds at most ${CATALOG_LIMITS.products} products.`);
  }
  const common = { body: { text: body }, ...(footer ? { footer: { text: footer } } : {}) };

  if (ids.length === 0) {
    return { type: 'catalog_message', ...common, action: { name: 'catalog_message' } };
  }

  const catalogId = args.catalogId?.trim();
  if (!catalogId) {
    throw new Error('Add your Meta catalog ID in WhatsApp settings before sending products.');
  }
  if (ids.length === 1) {
    return {
      type: 'product',
      ...common,
      action: { catalog_id: catalogId, product_retailer_id: ids[0] },
    };
  }
  const header = args.headerText?.trim() || DEFAULT_CATALOG_HEADER;
  if (header.length > CATALOG_LIMITS.header) {
    throw new Error(`Catalog header exceeds ${CATALOG_LIMITS.header} characters.`);
  }
  return {
    type: 'product_list',
    header: { type: 'text', text: header },
    ...common,
    action: {
      catalog_id: catalogId,
      sections: [
        {
          title: header.slice(0, CATALOG_LIMITS.sectionTitle),
          product_items: ids.map((id) => ({ product_retailer_id: id })),
        },
      ],
    },
  };
}
