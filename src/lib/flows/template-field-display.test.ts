import { describe, expect, it } from 'vitest';
import {
  placeholderContext,
  sampleTemplateBody,
  singleVariableKey,
  usesLinkSuffix,
  variableLabels,
} from './template-field-display';
import { templateVariableGroupsForFlow } from './template-variables';

const labels = variableLabels(
  templateVariableGroupsForFlow('shopify_checkout_abandoned'),
);

describe('singleVariableKey', () => {
  it('reads one variable, with or without a fallback', () => {
    expect(singleVariableKey('{{ vars.shop_name | "our store" }}')).toBe(
      'vars.shop_name',
    );
  });

  it('rejects fixed or mixed text', () => {
    expect(singleVariableKey('there')).toBeNull();
    expect(singleVariableKey('Hi {{ vars.name }}')).toBeNull();
  });
});

describe('variableLabels', () => {
  it('uses the picker names, not the fallback presets', () => {
    expect(labels.get('vars.name')).toBe('Full name');
    expect(labels.get('vars.shop_name')).toBe('Shop name');
  });
});

describe('sampleTemplateBody', () => {
  it('fills samples, names unknown variables and keeps unmapped ones', () => {
    expect(
      sampleTemplateBody(
        'Hi {{1}}, {{2}} {{3}}',
        {
          '1': '{{ vars.customer_name | "there" }}',
          '2': '{{ vars.landing_page }}',
        },
        labels,
      ),
    ).toBe('Hi Priya, [Landing page] {{3}}');
  });
});

describe('placeholderContext', () => {
  it('shows the line around the placeholder', () => {
    expect(placeholderContext('Hi {{1}} 👋\n\nOrder {{2}}', '1')).toBe(
      'Hi ___ 👋',
    );
    expect(placeholderContext('No placeholders', '1')).toBe('');
  });
});

describe('usesLinkSuffix', () => {
  it('flags a button link ending used as text', () => {
    expect(usesLinkSuffix('{{ vars.checkout_url_suffix }}')).toBe(true);
    expect(usesLinkSuffix('{{ vars.checkout_url }}')).toBe(false);
  });
});
