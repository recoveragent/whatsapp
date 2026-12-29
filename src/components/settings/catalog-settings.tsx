'use client';

import { useEffect, useState } from 'react';
import { Loader2, ShoppingBag } from 'lucide-react';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';

interface CatalogNumber {
  id: string;
  catalog_id: string | null;
  catalog_country: string | null;
}

function CatalogForm({ number, canEdit }: { number: CatalogNumber; canEdit: boolean }) {
  const [catalogId, setCatalogId] = useState(number.catalog_id ?? '');
  const [country, setCountry] = useState(number.catalog_country ?? '');
  const [saving, setSaving] = useState(false);

  const save = async () => {
    setSaving(true);
    try {
      const res = await fetch('/api/whatsapp/catalog', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: number.id,
          catalog_id: catalogId,
          catalog_country: country,
        }),
      });
      const payload = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(payload.error ?? 'Could not save');
      toast.success('Catalog settings saved');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not save');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-3">
      <label className="block text-xs text-muted-foreground">
        Meta catalog ID
        <Input
          className="mt-1"
          inputMode="numeric"
          value={catalogId}
          disabled={!canEdit}
          onChange={(e) => setCatalogId(e.target.value)}
        />
      </label>
      <label className="block text-xs text-muted-foreground">
        Content ID country code (leave empty if Content IDs are plain numbers)
        <Input
          className="mt-1 w-24"
          maxLength={2}
          placeholder="IN"
          value={country}
          disabled={!canEdit}
          onChange={(e) => setCountry(e.target.value.toUpperCase())}
        />
      </label>
      <p className="text-xs text-muted-foreground">
        In Commerce Manager, open an item and look at its Content ID. If it reads
        like shopify_IN_123_456, enter IN above.
      </p>
      {canEdit && (
        <Button type="button" size="sm" disabled={saving} onClick={() => void save()}>
          {saving ? <Loader2 className="size-4 animate-spin" /> : 'Save'}
        </Button>
      )}
    </div>
  );
}

export function CatalogSettings({ canEdit }: { canEdit: boolean }) {
  const [numbers, setNumbers] = useState<CatalogNumber[]>([]);

  useEffect(() => {
    let cancelled = false;
    void fetch('/api/whatsapp/catalog', { cache: 'no-store' })
      .then(async (res) => {
        if (!res.ok) return;
        const payload = await res.json();
        if (!cancelled) setNumbers(payload.numbers ?? []);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  if (numbers.length === 0) return null;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base text-foreground">
          <ShoppingBag className="size-4" />
          WhatsApp catalog
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-5 text-sm">
        {numbers.map((number) => (
          <CatalogForm key={number.id} number={number} canEdit={canEdit} />
        ))}
      </CardContent>
    </Card>
  );
}
