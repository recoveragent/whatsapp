import { afterEach, describe, expect, it, vi } from 'vitest';
import { lookupPinPlace } from './pincode';

const reply = (offices: unknown) =>
  new Response(JSON.stringify([{ PostOffice: offices }]), { status: 200 });

afterEach(() => vi.unstubAllGlobals());

describe('lookupPinPlace', () => {
  it('retries a timeout and uses a state name Shopify knows', async () => {
    const fetch = vi
      .fn()
      .mockRejectedValueOnce(new Error('timeout'))
      .mockResolvedValue(reply([{ District: 'Puducherry', State: 'Pondicherry' }]));
    vi.stubGlobal('fetch', fetch);
    await expect(lookupPinPlace('605001')).resolves.toEqual({
      city: 'Puducherry',
      province: 'Puducherry',
    });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('gives up on an unknown, malformed or two-state PIN', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(reply(null))
      .mockResolvedValueOnce(
        reply([
          { District: 'A', State: 'Punjab' },
          { District: 'B', State: 'Haryana' },
        ])
      );
    vi.stubGlobal('fetch', fetch);
    await expect(lookupPinPlace('999999')).resolves.toBeNull();
    await expect(lookupPinPlace('140001')).resolves.toBeNull();
    await expect(lookupPinPlace('-')).resolves.toBeNull();
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});
