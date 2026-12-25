'use client';

import { useState } from 'react';
import { toast } from 'sonner';
import type { TemplateButton } from '@/types';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { getConfiguredSiteUrl } from '@/lib/auth/site-url';
import {
  CTA_LABELS,
  CTA_PURPOSES,
  buttonCtaPurpose,
  isCtaPurpose,
  suggestedCta,
  type CtaPurpose,
} from '@/lib/whatsapp/template-cta';

/** Fills in one URL button for a known kind of link. */
export function TemplateCtaSuggestions({
  button,
  onApply,
  initialPurpose = 'custom',
}: {
  button: Extract<TemplateButton, { type: 'URL' }>;
  onApply: (button: TemplateButton) => void;
  initialPurpose?: CtaPurpose;
}) {
  // Read from the button, not local state: the choice has to be saved with it,
  // even when the admin keeps their own URL and never clicks "Fill in link".
  const purpose =
    button.url_purpose || button.url ? buttonCtaPurpose(button) : initialPurpose;
  const [storeUrl, setStoreUrl] = useState(() => {
    if (['checkout', 'order_status'].includes(buttonCtaPurpose(button))) {
      try {
        return new URL(button.url).origin;
      } catch {
        /* Ask for a valid origin below. */
      }
    }
    return '';
  });
  const [gateway, setGateway] = useState<
    'razorpay' | 'cashfree' | 'cashfree_sandbox'
  >(
    button.url.includes('payments-test.cashfree.com')
      ? 'cashfree_sandbox'
      : button.url.includes('payments.cashfree.com')
        ? 'cashfree'
        : 'razorpay'
  );
  function apply() {
    if (purpose === 'custom') return;
    try {
      const site =
        getConfiguredSiteUrl() ||
        (typeof window !== 'undefined' ? window.location.origin : '');
      onApply(suggestedCta(purpose, site, storeUrl, gateway));
    } catch (err) {
      toast.error(
        err instanceof Error
          ? err.message
          : 'Enter a valid HTTPS website address.'
      );
    }
  }
  return (
    <div className="space-y-2">
      <label className="flex flex-wrap items-center gap-2 text-xs">
        <span className="text-muted-foreground">Link opens</span>
        <Select
          value={purpose}
          onValueChange={(v) => {
            if (isCtaPurpose(v)) onApply({ ...button, url_purpose: v });
          }}
        >
          <SelectTrigger className="bg-background min-w-48 flex-1">
            <SelectValue>
              {(value: CtaPurpose) =>
                value === 'custom' ? 'Custom link' : CTA_LABELS[value]
              }
            </SelectValue>
          </SelectTrigger>
          <SelectContent>
            {CTA_PURPOSES.map((p) => (
              <SelectItem key={p} value={p}>
                {p === 'custom' ? 'Custom link' : CTA_LABELS[p]}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </label>
      {purpose !== 'custom' && (
        <>
          <div className="flex flex-wrap items-end gap-2">
            {purpose === 'payment' && (
              <label className="min-w-48 flex-1 space-y-1 text-xs">
                Payment gateway
                <select
                  className="bg-background h-9 w-full rounded-lg border px-2"
                  value={gateway}
                  onChange={(e) => setGateway(e.target.value as typeof gateway)}
                >
                  <option value="razorpay">Razorpay</option>
                  <option value="cashfree">Cashfree</option>
                  <option value="cashfree_sandbox">Cashfree sandbox</option>
                </select>
              </label>
            )}
            {['checkout', 'order_status'].includes(purpose) && (
              <label className="min-w-48 flex-1 space-y-1 text-xs">
                <span>Store website</span>
                <Input
                  type="url"
                  value={storeUrl}
                  onChange={(e) => setStoreUrl(e.target.value)}
                  placeholder="https://your-store.com"
                />
              </label>
            )}
            <Button type="button" size="sm" variant="outline" onClick={apply}>
              Fill in link
            </Button>
          </div>
          <p className="text-muted-foreground text-[11px]">
            {['checkout', 'order_status'].includes(purpose)
              ? 'Use the domain from your real customer links. '
              : ''}
            Each customer gets their own link when the message is sent.
          </p>
        </>
      )}
    </div>
  );
}
