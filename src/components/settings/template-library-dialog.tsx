'use client';

import { useState } from 'react';
import { CheckCircle2, ImageOff, Loader2, Pencil } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { TemplateHeaderMediaField } from '@/components/shared/template-header-media-field';
import {
  isStoreLinkButton,
  personalizeTemplate,
  storeOrigin,
} from '@/lib/whatsapp/personalize-template';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { TemplateMobilePreview } from '@/components/shared/template-mobile-preview';
import { cn } from '@/lib/utils';
import type { MessageTemplate, TemplateButton } from '@/types';

export interface LibraryTemplatePayload {
  name: string;
  category: MessageTemplate['category'];
  language: string;
  header_format: 'none' | 'text' | 'image' | 'video' | 'document';
  header_content: string;
  header_media_url: string;
  header_sample: string;
  body_text: string;
  body_samples: string[];
  footer_text: string;
  buttons: TemplateButton[];
}

export interface LibraryTemplateItem {
  slug: string;
  title: string;
  description: string;
  media_note: string | null;
  payload: LibraryTemplatePayload;
}

/** A media header (image/video/document) needs a link before Meta review. */
export function libraryTemplateNeedsMedia(item: LibraryTemplateItem): boolean {
  const { header_format, header_media_url } = item.payload;
  return (
    header_format !== 'none' &&
    header_format !== 'text' &&
    !header_media_url.trim()
  );
}

function fillSamples(text: string, samples: string[]): string {
  return text.replace(/\{\{(\d+)\}\}/g, (match, n) => {
    const value = samples[Number(n) - 1]?.trim();
    return value || match;
  });
}

interface TemplateLibraryDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  items: LibraryTemplateItem[];
  approvingSlug: string | null;
  businessName?: string;
  onApprove: (item: LibraryTemplateItem) => void;
  onEdit: (item: LibraryTemplateItem) => void;
}

/** What the brand types in before a library template goes to Meta. */
interface BrandDetails {
  brandName: string | null;
  storeUrl: string;
}

export function TemplateLibraryDialog({
  open,
  onOpenChange,
  items,
  approvingSlug,
  businessName,
  onApprove,
  onEdit,
}: TemplateLibraryDialogProps) {
  const t = useTranslations('Settings.templates');
  const [selection, setSelection] = useState<{
    slug: string;
    index: number;
  } | null>(null);
  // Kept across templates so the brand types these only once. `null` means
  // untouched, so the account name can still arrive and prefill it.
  const [details, setDetails] = useState<BrandDetails>({
    brandName: null,
    storeUrl: '',
  });

  // Keep the picked template while it is listed. Once it leaves the list (it
  // was approved), move to whichever template took its place.
  const foundIndex = selection
    ? items.findIndex((item) => item.slug === selection.slug)
    : -1;
  const selectedIndex =
    foundIndex >= 0
      ? foundIndex
      : Math.min(selection?.index ?? 0, Math.max(items.length - 1, 0));
  const selected = items[selectedIndex] ?? null;

  const select = (index: number) => {
    const item = items[index];
    if (!item) return;
    setSelection({ slug: item.slug, index });
    document.getElementById(`library-item-${item.slug}`)?.focus();
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex h-[min(42rem,calc(100dvh-2rem))] flex-col overflow-hidden rounded-2xl p-0 sm:max-w-4xl">
        <DialogHeader className="shrink-0 gap-1 px-5 pt-5 pr-12">
          <DialogTitle>{t('libraryTitle')}</DialogTitle>
          <DialogDescription>{t('libraryDesc')}</DialogDescription>
        </DialogHeader>
        {items.length === 0 || !selected ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 px-5 pb-5 text-center">
            <CheckCircle2 className="text-primary size-8" />
            <p className="text-muted-foreground text-sm">{t('libraryEmpty')}</p>
          </div>
        ) : (
          <div className="grid min-h-0 flex-1 gap-4 overflow-y-auto px-5 pb-5 md:grid-cols-[minmax(0,1fr)_22rem] md:overflow-hidden">
            {/* Template list: pick one to preview it on the right. */}
            <div
              role="listbox"
              aria-label={t('libraryTitle')}
              className="border-border min-h-0 overflow-y-auto rounded-xl border md:h-full"
              onKeyDown={(event) => {
                if (event.key === 'ArrowDown') {
                  event.preventDefault();
                  select(selectedIndex + 1);
                } else if (event.key === 'ArrowUp') {
                  event.preventDefault();
                  select(selectedIndex - 1);
                }
              }}
            >
              {items.map((item, index) => {
                const { payload } = item;
                const isSelected = item.slug === selected.slug;
                return (
                  <button
                    key={item.slug}
                    id={`library-item-${item.slug}`}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    tabIndex={isSelected ? 0 : -1}
                    onClick={() => select(index)}
                    className={cn(
                      'border-border focus-visible:ring-ring flex w-full items-center gap-3 border-b px-4 py-3 text-left transition-colors last:border-b-0 focus-visible:ring-2 focus-visible:outline-none focus-visible:ring-inset',
                      isSelected ? 'bg-primary/10' : 'hover:bg-muted/50'
                    )}
                  >
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <p className="text-foreground truncate text-sm font-semibold">
                        {item.title}
                      </p>
                      {item.description ? (
                        <p className="text-muted-foreground truncate text-xs">
                          {item.description}
                        </p>
                      ) : null}
                      <p className="text-muted-foreground truncate font-mono text-[11px]">
                        {payload.name} · {payload.language} · {payload.category}
                      </p>
                    </div>
                    {libraryTemplateNeedsMedia(item) ? (
                      <ImageOff
                        className="size-4 shrink-0 text-amber-600 dark:text-amber-300"
                        aria-label={t('libraryNeedsMedia')}
                      />
                    ) : null}
                    <Badge
                      variant="outline"
                      className="shrink-0 border-amber-500/30 bg-amber-500/10 text-[10px] text-amber-700 dark:text-amber-300"
                    >
                      {t('libraryWaiting')}
                    </Badge>
                  </button>
                );
              })}
            </div>

            <LibraryPreviewPanel
              item={selected}
              approvingSlug={approvingSlug}
              businessName={businessName}
              details={details}
              onDetailsChange={setDetails}
              onApprove={onApprove}
              onEdit={onEdit}
            />
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

function LibraryPreviewPanel({
  item,
  approvingSlug,
  businessName,
  details,
  onDetailsChange,
  onApprove,
  onEdit,
}: {
  item: LibraryTemplateItem;
  approvingSlug: string | null;
  businessName?: string;
  details: BrandDetails;
  onDetailsChange: (details: BrandDetails) => void;
  onApprove: (item: LibraryTemplateItem) => void;
  onEdit: (item: LibraryTemplateItem) => void;
}) {
  const t = useTranslations('Settings.templates');
  const [media, setMedia] = useState<{ slug: string; url: string } | null>(null);
  const brandName = details.brandName ?? businessName ?? '';
  const needsMedia = libraryTemplateNeedsMedia(item);
  const mediaUrl = media?.slug === item.slug ? media.url : '';
  const needsStore = item.payload.buttons.some(isStoreLinkButton);
  const payload = personalizeTemplate(
    needsMedia
      ? { ...item.payload, header_media_url: mediaUrl }
      : item.payload,
    { brandName, storeUrl: details.storeUrl }
  );
  const filled: LibraryTemplateItem = { ...item, payload };
  const ready =
    brandName.trim() !== '' &&
    (!needsStore || storeOrigin(details.storeUrl) !== null) &&
    !libraryTemplateNeedsMedia(filled);
  const busy = approvingSlug === item.slug;
  const format = item.payload.header_format;

  return (
    <div className="flex min-h-0 flex-col gap-3 overflow-y-auto">
      <div className="shrink-0 space-y-3">
        <div className="space-y-1">
          <Label htmlFor="library-brand-name" className="text-xs">
            {t('libraryBrandName')}
          </Label>
          <Input
            id="library-brand-name"
            value={brandName}
            maxLength={60}
            onChange={(e) =>
              onDetailsChange({ ...details, brandName: e.target.value })
            }
          />
        </div>
        {needsStore ? (
          <div className="space-y-1">
            <Label htmlFor="library-store-url" className="text-xs">
              {t('libraryStoreUrl')}
            </Label>
            <Input
              id="library-store-url"
              type="url"
              placeholder="https://your-store.com"
              value={details.storeUrl}
              onChange={(e) =>
                onDetailsChange({ ...details, storeUrl: e.target.value })
              }
            />
          </div>
        ) : null}
        {needsMedia && format !== 'none' && format !== 'text' ? (
          <div className="space-y-2">
            <p className="rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300">
              {item.media_note || t('libraryNeedsMedia')}
            </p>
            <TemplateHeaderMediaField
              key={item.slug}
              headerFormat={format}
              value={mediaUrl}
              onChange={(url) => setMedia({ slug: item.slug, url })}
            />
          </div>
        ) : null}
      </div>

      <div className="bg-muted/30 min-h-64 flex-1 overflow-y-auto rounded-xl px-3 py-4">
        <TemplateMobilePreview
          key={item.slug}
          bodyText={fillSamples(payload.body_text, payload.body_samples)}
          headerType={
            payload.header_format === 'none' ? null : payload.header_format
          }
          headerContent={
            payload.header_format === 'text'
              ? fillSamples(payload.header_content, [payload.header_sample])
              : null
          }
          headerMediaUrl={payload.header_media_url || null}
          footerText={payload.footer_text || null}
          buttons={payload.buttons}
          businessName={brandName || businessName}
        />
      </div>

      <div className="flex shrink-0 gap-2">
        <Button
          type="button"
          variant="outline"
          className="flex-1"
          onClick={() => onEdit(filled)}
          disabled={busy}
        >
          <Pencil className="size-4" />
          {t('libraryEdit')}
        </Button>
        <Button
          type="button"
          className="flex-1"
          onClick={() => onApprove(filled)}
          disabled={!ready || approvingSlug !== null}
        >
          {busy ? (
            <Loader2 className="size-4 animate-spin" />
          ) : (
            <CheckCircle2 className="size-4" />
          )}
          {t('libraryApprove')}
        </Button>
      </div>
    </div>
  );
}
