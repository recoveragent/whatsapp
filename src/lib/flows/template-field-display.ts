/** Display helpers for the send-template editor. Stored values are never changed here. */
import { variableFallbacks, withoutVariableFallbacks } from './variable-fallback';
import type { TemplateVariableGroup } from './template-variables';

const SINGLE_TOKEN = /^\{\{\s*([\w.]+)\s*\}\}$/;
const ANY_TOKEN = /\{\{\s*([\w.]+)\s*\}\}/g;

/** The variable name when a value is exactly one `{{ variable }}`, else null. */
export function singleVariableKey(value: string): string | null {
  return withoutVariableFallbacks(value).trim().match(SINGLE_TOKEN)?.[1] ?? null;
}

/** Friendly names by variable key, taken from the picker options. */
export function variableLabels(
  groups: TemplateVariableGroup[],
): Map<string, string> {
  const labels = new Map<string, string>();
  for (const group of groups) {
    // Fallback presets reuse other variables' keys under different names.
    if (group.id === 'fallback') continue;
    for (const option of group.options) {
      const key = singleVariableKey(option.token);
      if (key && !labels.has(key)) labels.set(key, option.label);
    }
  }
  return labels;
}

export function variableLabel(key: string, labels: Map<string, string>): string {
  return labels.get(key) ?? key.replace(/^(vars|trigger)\./, '');
}

const SAMPLES: Record<string, string> = {
  name: 'Priya Sharma',
  first_name: 'Priya',
  last_name: 'Sharma',
  customer_name: 'Priya',
  customer_lastname: 'Sharma',
  shop_name: 'Acme Store',
  store_name: 'Acme Store',
  company: 'Acme Store',
  order_number: '#1042',
  order_total: '₹1,499',
  checkout_amount: '1,499',
  product_title: 'Cotton T-shirt',
  product_price: '₹1,499',
  email: 'priya@example.com',
  phone: '+91 98765 43210',
};

/** Body text with sample values, so the preview reads like a real message. */
export function sampleTemplateBody(
  body: string,
  variables: Record<string, string>,
  labels: Map<string, string>,
): string {
  return body.replace(/\{\{(\d+)\}\}/g, (_, n) => {
    const raw = withoutVariableFallbacks(variables[n]?.trim() ?? '');
    if (!raw) return `{{${n}}}`;
    return raw.replace(ANY_TOKEN, (_match, key: string) => {
      const sample = SAMPLES[key.replace(/^(vars|trigger)\./, '')];
      return sample ?? `[${variableLabel(key, labels)}]`;
    });
  });
}

/** The part of the message around `{{key}}`, e.g. `Hi ___ 👋`. */
export function placeholderContext(body: string, key: string): string {
  const marker = `{{${key}}}`;
  const line = body.split('\n').find((l) => l.includes(marker));
  if (!line) return '';
  const text = line
    .replace(marker, '___')
    .replace(/\{\{\d+\}\}/g, '…')
    .replace(/[*~`]/g, '');
  const at = text.indexOf('___');
  const start = Math.max(0, at - 24);
  const end = Math.min(text.length, at + 27);
  return `${start > 0 ? '…' : ''}${text.slice(start, end).trim()}${end < text.length ? '…' : ''}`;
}

/** True when a message-text value is a link ending meant for a URL button. */
export function usesLinkSuffix(value: string): boolean {
  return variableFallbacks(value).some((item) => item.key.endsWith('_suffix'));
}
