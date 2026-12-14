export function parseShopifyOrderTags(value: unknown): string[] {
  if (typeof value !== "string") return [];
  return [...new Set(value.split(",").map((tag) => tag.trim()).filter(Boolean))];
}

export function shopifyOrderTagConfigError(config: Record<string, unknown>) {
  if (config.mode !== "add" && config.mode !== "remove") {
    return { field: "mode", message: "Choose whether to add or remove Shopify order tags." };
  }
  if (parseShopifyOrderTags(config.tags).length === 0) {
    return { field: "tags", message: "Enter at least one Shopify order tag." };
  }
  return null;
}
