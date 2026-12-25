/**
 * Fill a shared library template with one brand's own details before it
 * goes to Meta. Admins can write `{brand}` anywhere the brand name belongs.
 */

import type { TemplateButton } from '@/types';
import { buttonCtaPurpose } from './template-cta';
import { TEMPLATE_LIMITS } from './template-validators';

const BRAND_TOKEN = /\{brand\}/gi;

export function fillBrandName(text: string, brandName: string): string {
  return text.replace(BRAND_TOKEN, () => brandName);
}

/**
 * Links that must point at the brand's own store: checkout and order pages,
 * plus the example.com placeholders shipped in templates.
 */
export function isStoreLinkButton(button: TemplateButton): boolean {
  if (button.type !== 'URL') return false;
  return (
    ['checkout', 'order_status'].includes(buttonCtaPurpose(button)) ||
    /^https?:\/\/(www\.)?example\.com(\/|$)/i.test(button.url)
  );
}

/** `shop.com` or `https://shop.com/page` → `https://shop.com`; else null. */
export function storeOrigin(value: string): string | null {
  const text = value.trim();
  if (!text) return null;
  try {
    const url = new URL(text.includes('://') ? text : `https://${text}`);
    if (url.protocol !== 'https:' || url.username || url.password) return null;
    return url.hostname.includes('.') ? url.origin : null;
  } catch {
    return null;
  }
}

interface Personalizable {
  header_format: 'none' | 'text' | 'image' | 'video' | 'document';
  header_content: string;
  body_text: string;
  footer_text: string;
  buttons: TemplateButton[];
}

/**
 * Put the brand name and store address into a template. A template without a
 * `{brand}` placeholder still gets the name: in the footer if it is free,
 * else as a text header if there is no header, else after the footer text.
 */
export function personalizeTemplate<T extends Personalizable>(
  template: T,
  details: { brandName: string; storeUrl?: string }
): T {
  const brand = details.brandName.trim();
  if (!brand) return template;
  const origin = storeOrigin(details.storeUrl ?? '');
  const toStore = (url: string) =>
    origin ? url.replace(/^https?:\/\/[^/?#]+/i, () => origin) : url;

  const next: T = {
    ...template,
    header_content: fillBrandName(template.header_content, brand),
    body_text: fillBrandName(template.body_text, brand),
    footer_text: fillBrandName(template.footer_text, brand),
    buttons: template.buttons.map((button) => {
      const text = fillBrandName(button.text, brand);
      if (button.type !== 'URL' || !isStoreLinkButton(button)) {
        return { ...button, text };
      }
      return {
        ...button,
        text,
        url: toStore(button.url),
        ...(button.example && { example: toStore(button.example) }),
      };
    }),
  };

  const hasToken = [
    template.header_content,
    template.body_text,
    template.footer_text,
    ...template.buttons.map((button) => button.text),
  ].some((text) => text.search(BRAND_TOKEN) >= 0);
  if (hasToken) return next;

  if (!next.footer_text.trim()) {
    next.footer_text = brand.slice(0, TEMPLATE_LIMITS.footerMaxLength);
  } else if (next.header_format === 'none') {
    next.header_format = 'text';
    next.header_content = brand.slice(0, TEMPLATE_LIMITS.headerTextMaxLength);
  } else {
    const footer = `${next.footer_text} · ${brand}`;
    if (footer.length <= TEMPLATE_LIMITS.footerMaxLength) {
      next.footer_text = footer;
    }
  }
  return next;
}
