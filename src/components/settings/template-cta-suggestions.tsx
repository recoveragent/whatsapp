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

export function TemplateCtaSuggestions({
  buttons,
  onChange,
  initialPurpose = 'custom',
}: {
  buttons: TemplateButton[];
  onChange: (buttons: TemplateButton[]) => void;
  initialPurpose?: CtaPurpose;
}) {
  const firstUrl = buttons.find((b) => b.type === 'URL');
  const [purpose, setPurpose] = useState<CtaPurpose>(
    firstUrl ? buttonCtaPurpose(firstUrl) : initialPurpose
  );
  const [storeUrl, setStoreUrl] = useState(() => {
    if (
      firstUrl?.type === 'URL' &&
      ['checkout', 'order_status'].includes(buttonCtaPurpose(firstUrl))
    ) {
      try {
        return new URL(firstUrl.url).origin;
      } catch {
        /* Ask for a valid origin below. */
      }
    }
    return '';
  });
  const [gateway, setGateway] = useState<
    'razorpay' | 'cashfree' | 'cashfree_sandbox'
  >(
    firstUrl?.type === 'URL' &&
      firstUrl.url.includes('payments-test.cashfree.com')
      ? 'cashfree_sandbox'
      : firstUrl?.type === 'URL' &&
          firstUrl.url.includes('payments.cashfree.com')
        ? 'cashfree'
        : 'razorpay'
  );
  function apply() {
    if (purpose === 'custom') return;
    try {
      const site =
        getConfiguredSiteUrl() ||
        (typeof window !== 'undefined' ? window.location.origin : '');
      const button = suggestedCta(purpose, site, storeUrl, gateway);
      const index = buttons.findIndex((b) => b.type === 'URL');
      if (index < 0 && buttons.length >= 10)
        throw new Error('Remove a button before adding a suggested CTA.');
      onChange(
        index < 0
          ? [...buttons, button]
          : buttons.map((b, i) => (i === index ? button : b))
      );
    } catch (err) {
      toast.error(
        err instanceof Error
          ? err.message
          : 'Enter a valid HTTPS website address.'
      );
    }
  }
  return (
    <div className="border-border space-y-2 rounded-lg border border-dashed p-3">
      <label className="flex flex-wrap items-center gap-2 text-xs">
        <span className="text-muted-foreground">Quick add a link button</span>
        <Select
          value={purpose === 'custom' ? null : purpose}
          onValueChange={(v) => {
            if (isCtaPurpose(v)) setPurpose(v);
          }}
        >
          <SelectTrigger className="bg-background min-w-48 flex-1">
            <SelectValue placeholder="Choose what it opens">
              {(value: CtaPurpose | null) =>
                value ? CTA_LABELS[value] : 'Choose what it opens'
              }
            </SelectValue>
          </SelectTrigger>
          <SelectContent>
            {CTA_PURPOSES.filter((p) => p !== 'custom').map((p) => (
              <SelectItem key={p} value={p}>
                {CTA_LABELS[p]}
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
              {firstUrl ? 'Replace link button' : 'Add'}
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
