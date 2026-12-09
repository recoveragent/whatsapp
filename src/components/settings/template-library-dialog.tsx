'use client';

import { CheckCircle2, Loader2, Pencil } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { TemplateMobilePreview } from '@/components/shared/template-mobile-preview';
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

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[calc(100dvh-2rem)] flex-col overflow-hidden rounded-2xl p-0 sm:max-w-6xl">
        <DialogHeader className="shrink-0 gap-1 px-5 pt-5 pr-12">
          <DialogTitle>{t('libraryTitle')}</DialogTitle>
          <DialogDescription>{t('libraryDesc')}</DialogDescription>
        </DialogHeader>
        <div className="min-h-0 flex-1 overflow-y-auto px-5 pb-5">
          {items.length === 0 ? (
            <div className="flex flex-col items-center gap-2 py-16 text-center">
              <CheckCircle2 className="text-primary size-8" />
              <p className="text-muted-foreground text-sm">
                {t('libraryEmpty')}
              </p>
            </div>
          ) : (
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {items.map((item) => {
                const { payload } = item;
                const needsMedia = libraryTemplateNeedsMedia(item);
                const busy = approvingSlug === item.slug;
                return (
                  <div
                    key={item.slug}
                    className="border-border bg-card/70 flex min-w-0 flex-col gap-2 rounded-xl border p-3"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0 space-y-1">
                        <p className="text-foreground truncate text-sm font-semibold">
                          {item.title}
                        </p>
                        {item.description ? (
                          <p
                            className="text-muted-foreground line-clamp-1 text-xs"
                            title={item.description}
                          >
                            {item.description}
                          </p>
                        ) : null}
                        <p className="text-muted-foreground truncate font-mono text-[11px]">
                          {payload.name} · {payload.language} ·{' '}
                          {payload.category}
                        </p>
                      </div>
                      <Badge
                        variant="outline"
                        className="shrink-0 border-amber-500/30 bg-amber-500/10 text-[10px] text-amber-700 dark:text-amber-300"
                      >
                        {t('libraryWaiting')}
                      </Badge>
                    </div>

                    {/* Phone preview drawn at ~60% size in a short window that
                        scrolls, so three cards per row and two rows fit. */}
                    <div className="bg-muted/30 h-[clamp(7rem,calc(50dvh-12rem),16rem)] overflow-y-auto rounded-lg py-2">
                      <div className="[zoom:0.6]">
                        <TemplateMobilePreview
                          bodyText={fillSamples(
                            payload.body_text,
                            payload.body_samples
                          )}
                          headerType={
                            payload.header_format === 'none'
                              ? null
                              : payload.header_format
                          }
                          headerContent={
                            payload.header_format === 'text'
                              ? fillSamples(payload.header_content, [
                                  payload.header_sample,
                                ])
                              : null
                          }
                          headerMediaUrl={payload.header_media_url || null}
                          footerText={payload.footer_text || null}
                          buttons={payload.buttons}
                          businessName={businessName}
                        />
                      </div>
                    </div>

                    {needsMedia ? (
                      <p className="line-clamp-2 rounded-md border border-amber-500/30 bg-amber-500/10 px-2 py-1 text-[11px] text-amber-700 dark:text-amber-300">
                        {item.media_note || t('libraryNeedsMedia')}
                      </p>
                    ) : null}

                    <div className="mt-auto flex flex-wrap justify-end gap-1.5">
                      <Button
                        type="button"
                        size="sm"
                        className="h-8"
                        variant="outline"
                        onClick={() => onEdit(item)}
                        disabled={busy}
                      >
                        <Pencil className="size-4" />
                        {t('libraryEdit')}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        className="h-8"
                        onClick={() => onApprove(item)}
                        disabled={busy || needsMedia || approvingSlug !== null}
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
              })}
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
