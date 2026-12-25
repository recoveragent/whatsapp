import { describe, expect, it } from 'vitest';
import { personalizeTemplate, storeOrigin } from './personalize-template';

const base = {
  header_format: 'none' as 'none' | 'text' | 'image',
  header_content: '',
  body_text: 'Hi {{1}}',
  footer_text: '',
  buttons: [],
};

describe('personalizeTemplate', () => {
  it('replaces {brand} and adds nothing else', () => {
    const result = personalizeTemplate(
      { ...base, body_text: 'Hi {{1}}, thanks from {brand}' },
      { brandName: 'Pehrile' }
    );
    expect(result.body_text).toBe('Hi {{1}}, thanks from Pehrile');
    expect(result.footer_text).toBe('');
  });

  it('uses the footer, then the header, then appends', () => {
    const brand = { brandName: 'Pehrile' };
    expect(personalizeTemplate(base, brand).footer_text).toBe('Pehrile');
    const taken = { ...base, footer_text: 'Reply STOP' };
    expect(personalizeTemplate(taken, brand)).toMatchObject({
      header_format: 'text',
      header_content: 'Pehrile',
      footer_text: 'Reply STOP',
    });
    expect(
      personalizeTemplate({ ...taken, header_format: 'image' }, brand)
        .footer_text
    ).toBe('Reply STOP · Pehrile');
  });

  it('points checkout links at the brand store', () => {
    const result = personalizeTemplate(
      {
        ...base,
        buttons: [
          {
            type: 'URL' as const,
            text: 'Order',
            url: 'https://www.example.com/{{1}}',
            example: '123456',
            url_purpose: 'checkout' as const,
          },
        ],
      },
      { brandName: 'Pehrile', storeUrl: 'pehrile.in/shop' }
    );
    expect(result.buttons[0]).toMatchObject({
      url: 'https://pehrile.in/{{1}}',
      example: '123456',
    });
  });

  it('rejects unusable store addresses', () => {
    expect(storeOrigin('http://shop.com')).toBeNull();
    expect(storeOrigin('shop')).toBeNull();
  });
});
