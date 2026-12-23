/**
 * City and state for an Indian PIN code, from India Post's public directory.
 * Only the PIN is sent. Draft orders from COD forms often carry nothing else.
 */
export interface PinPlace {
  city: string;
  province: string;
}

/** India Post spellings that Shopify does not recognise. */
const STATE_NAMES: Record<string, string> = {
  'andaman & nicobar islands': 'Andaman and Nicobar Islands',
  chattisgarh: 'Chhattisgarh',
  'jammu & kashmir': 'Jammu and Kashmir',
  orissa: 'Odisha',
  pondicherry: 'Puducherry',
  uttaranchal: 'Uttarakhand',
};

const found = new Map<string, PinPlace>();

export async function lookupPinPlace(pin: string): Promise<PinPlace | null> {
  if (!/^[1-9]\d{5}$/.test(pin)) return null;
  const cached = found.get(pin);
  if (cached) return cached;
  // The service times out now and then, so try twice.
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const response = await fetch(
        `https://api.postalpincode.in/pincode/${pin}`,
        { cache: 'no-store', signal: AbortSignal.timeout(6_000) }
      );
      if (!response.ok) continue;
      const body = (await response.json()) as Array<{
        PostOffice?: Array<{ District?: string; State?: string }> | null;
      }>;
      const offices = body?.[0]?.PostOffice;
      if (!offices?.length) return null;
      const { District: city, State: state } = offices[0];
      // A PIN spanning two states cannot be filled in for the customer.
      if (!city || !state || offices.some((o) => o.State !== state))
        return null;
      const place = {
        city,
        province: STATE_NAMES[state.toLowerCase()] ?? state,
      };
      found.set(pin, place);
      return place;
    } catch {
      /* Retry, then leave the address incomplete. */
    }
  }
  return null;
}
