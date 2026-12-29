'use client';

import { useState } from 'react';
import { Plus, X } from 'lucide-react';

import { ProductPicker } from '@/components/catalog/product-picker';
import { Button } from '@/components/ui/button';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import type { SendCatalogNodeConfig } from '@/lib/flows/types';
import { CATALOG_LIMITS } from '@/lib/whatsapp/catalog-message';
import type { BuilderNode } from '../shared';
import { NextNodeRow, TextRow } from './fields';

const MODE_LABELS = {
  catalog: 'The whole catalog',
  products: 'Chosen products',
} as const;

export function SendCatalogFields({
  cfg,
  allNodes,
  currentKey,
  onUpdateConfig,
}: {
  cfg: SendCatalogNodeConfig;
  allNodes: BuilderNode[];
  currentKey: string;
  onUpdateConfig: (patch: Record<string, unknown>) => void;
}) {
  const [pickerOpen, setPickerOpen] = useState(false);
  const mode = cfg.mode === 'products' ? 'products' : 'catalog';
  const products = cfg.products ?? [];

  return (
    <>
      <p className="text-muted-foreground text-[11px]">
        Sends your WhatsApp catalog so the customer can add items to a cart.
        Chosen products need your catalog ID, saved in WhatsApp settings. Only
        works while the 24-hour chat window is open.
      </p>

      <div>
        <label className="text-muted-foreground mb-1 block text-xs">
          What to send
        </label>
        <Select
          value={mode}
          onValueChange={(v) => {
            if (v) onUpdateConfig({ mode: v });
          }}
        >
          <SelectTrigger className="bg-muted w-full text-xs">
            <SelectValue>{MODE_LABELS[mode]}</SelectValue>
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="catalog">{MODE_LABELS.catalog}</SelectItem>
            <SelectItem value="products">{MODE_LABELS.products}</SelectItem>
          </SelectContent>
        </Select>
      </div>

      {mode === 'products' && (
        <div>
          <label className="text-muted-foreground mb-1 block text-xs">
            Products ({products.length}/{CATALOG_LIMITS.products})
          </label>
          {products.length > 0 && (
            <ul className="divide-border border-border bg-muted/40 mb-2 divide-y rounded-md border">
              {products.map((product) => (
                <li
                  key={product.shopify_variant_id}
                  className="flex items-center gap-2 p-2"
                >
                  <span className="min-w-0 flex-1 truncate text-xs">
                    {product.title || `Variant ${product.shopify_variant_id}`}
                  </span>
                  <button
                    type="button"
                    className="text-muted-foreground hover:text-destructive"
                    aria-label="Remove product"
                    onClick={() =>
                      onUpdateConfig({
                        products: products.filter((p) => p !== product),
                      })
                    }
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </li>
              ))}
            </ul>
          )}
          <Button
            type="button"
            variant="outline"
            className="h-8 w-full justify-start gap-2 text-xs"
            disabled={products.length >= CATALOG_LIMITS.products}
            onClick={() => setPickerOpen(true)}
          >
            <Plus className="h-3.5 w-3.5" />
            Add a product
          </Button>
          <ProductPicker
            open={pickerOpen}
            onOpenChange={setPickerOpen}
            onSelect={(product) => {
              const id = String(product.shopify_variant_id);
              if (products.some((p) => String(p.shopify_variant_id) === id)) {
                return;
              }
              onUpdateConfig({
                products: [
                  ...products,
                  { shopify_variant_id: id, title: product.title },
                ],
              });
            }}
          />
        </div>
      )}

      {mode === 'products' && products.length > 1 && (
        <TextRow
          label={`List title (max ${CATALOG_LIMITS.header} characters)`}
          value={cfg.header_text ?? ''}
          onChange={(header_text) => onUpdateConfig({ header_text })}
        />
      )}
      <TextRow
        label="Message"
        rows={3}
        value={cfg.body_text ?? ''}
        onChange={(body_text) => onUpdateConfig({ body_text })}
      />
      <TextRow
        label={`Footer (optional, max ${CATALOG_LIMITS.footer} characters)`}
        value={cfg.footer_text ?? ''}
        onChange={(footer_text) => onUpdateConfig({ footer_text })}
      />
      <NextNodeRow
        label="Then advance to"
        value={cfg.next_node_key ?? ''}
        allNodes={allNodes}
        currentKey={currentKey}
        onChange={(next_node_key) => onUpdateConfig({ next_node_key })}
      />
    </>
  );
}
