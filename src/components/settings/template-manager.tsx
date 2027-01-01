'use client';

import { useEffect, useMemo, useState } from 'react';
import { toast } from 'sonner';
import {
  Plus,
  Trash2,
  Loader2,
  RefreshCw,
  AlertCircle,
  X,
  Pencil,
  Copy,
  RotateCcw,
  FileText,
  Library,
} from 'lucide-react';
import {
  TemplateLibraryDialog,
  type LibraryTemplateItem,
} from './template-library-dialog';
import { cn } from '@/lib/utils';
import { TemplateCtaSuggestions } from './template-cta-suggestions';
import { CTA_LABELS, buttonCtaPurpose, isCtaPurpose, type CtaPurpose } from '@/lib/whatsapp/template-cta';
import { createClient } from '@/lib/supabase/client';
import { useAuth } from '@/hooks/use-auth';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { Badge } from '@/components/ui/badge';
import { useTranslations } from 'next-intl';
import { Card, CardContent } from '@/components/ui/card';
import { SettingsPanelHead } from './settings-panel-head';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@/components/ui/dialog';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import type {
  MessageTemplate,
  TemplateButton,
  TemplateSampleValues,
} from '@/types';
import { templateStatusConfig } from '@/lib/template-status';
import {
  COPY_CODE_BUTTON_TEXT,
  extractVariableIndices,
  TEMPLATE_LIMITS,
} from '@/lib/whatsapp/template-validators';
import { TemplateMobilePreview } from '@/components/shared/template-mobile-preview';
import { TemplateHeaderMediaField } from '@/components/shared/template-header-media-field';

const CATEGORIES = ['Marketing', 'Utility', 'Authentication'] as const;
type HeaderFormat = 'none' | 'text' | 'image' | 'video' | 'document';
const HEADER_FORMATS: HeaderFormat[] = ['none', 'text', 'image', 'video', 'document'];

const categoryColors: Record<string, string> = {
  Marketing: 'border-purple-500/20 bg-purple-500/10 text-purple-700 dark:text-purple-300',
  Utility: 'border-blue-500/20 bg-blue-500/10 text-blue-700 dark:text-blue-300',
  Authentication: 'border-amber-500/20 bg-amber-500/10 text-amber-700 dark:text-amber-300',
};

/** Frosted material — cards and panels float above content. */
const glassSurface =
  'rounded-2xl border border-border/60 bg-card/70 shadow-sm ring-1 ring-white/20 backdrop-blur-xl backdrop-saturate-150';

/** Instant press feedback — highlight on pointer-down, not release. */
const pressable =
  'transition-[transform,background-color,color,box-shadow,border-color] duration-100 active:scale-[0.97] motion-reduce:transition-none motion-reduce:active:scale-100';

const glassButtonOutline = cn(
  'h-9 gap-2 rounded-xl border-border/80 bg-card/80 shadow-sm backdrop-blur-sm',
  pressable,
);

const glassButtonPrimary = cn('h-9 gap-2 rounded-xl shadow-md', pressable);

interface TemplateFormData {
  name: string;
  category: MessageTemplate['category'];
  language: string;
  header_format: HeaderFormat;
  header_content: string;
  header_media_url: string;
  header_sample: string;
  body_text: string;
  body_samples: string[];
  footer_text: string;
  buttons: TemplateButton[];
}

const emptyForm: TemplateFormData = {
  name: '',
  category: 'Utility',
  language: 'en_US',
  header_format: 'none',
  header_content: '',
  header_media_url: '',
  header_sample: '',
  body_text: '',
  body_samples: [],
  footer_text: '',
  buttons: [],
};

const COMMON_LANGUAGE_CODES = [
  'en_US',
  'en_GB',
  'en',
  'es',
  'es_ES',
  'es_MX',
  'fr',
  'fr_FR',
  'de',
  'it',
  'pt_BR',
  'pt_PT',
  'nl',
  'pl',
  'ru',
  'tr',
  'lt',
];

function emptyButton(type: TemplateButton['type']): TemplateButton {
  switch (type) {
    case 'QUICK_REPLY':
      return { type: 'QUICK_REPLY', text: '' };
    case 'URL':
      return { type: 'URL', text: '', url: '' };
    case 'PHONE_NUMBER':
      return { type: 'PHONE_NUMBER', text: '', phone_number: '' };
    case 'COPY_CODE':
      return { type: 'COPY_CODE', text: COPY_CODE_BUTTON_TEXT, example: '' };
  }
}

function renderFormPreviewBody(body: string, samples: string[]): string {
  return body.replace(/\{\{(\d+)\}\}/g, (_, n) => {
    const idx = Number(n) - 1;
    const value = samples[idx]?.trim();
    return value || `{{${n}}}`;
  });
}

function renderFormPreviewHeader(header: string, sample: string): string {
  return header.replace(/\{\{(\d+)\}\}/g, (_, n) =>
    n === '1' ? sample.trim() || `{{${n}}}` : `{{${n}}}`,
  );
}

export function TemplateManager() {
  const t = useTranslations('Settings.templates');
  const supabase = createClient();
  const { accountId, account, loading: authLoading, profileLoading } =
    useAuth();

  const [loading, setLoading] = useState(true);
  const [templates, setTemplates] = useState<MessageTemplate[]>([]);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [whatsappNumbers, setWhatsappNumbers] = useState<Array<{ id: string; reference_name: string; phone_number_id: string }>>([]);
  const [syncConfigId, setSyncConfigId] = useState('');
  const [form, setForm] = useState<TemplateFormData>(emptyForm);
  const [creationPurpose, setCreationPurpose] = useState<CtaPurpose>('custom');
  const [libraryItems, setLibraryItems] = useState<LibraryTemplateItem[]>([]);
  const [libraryOpen, setLibraryOpen] = useState(false);
  const [approvingSlug, setApprovingSlug] = useState<string | null>(null);
  useEffect(() => {
    const purpose = new URLSearchParams(window.location.search).get('templatePurpose');
    if (isCtaPurpose(purpose)) {
      setCreationPurpose(purpose);
      setDialogOpen(true);
    }
  }, []);
  // Non-null when the dialog is editing an existing row — switches the
  // submit handler from POST /submit to PATCH /[id] and changes the
  // dialog title + CTA. Set to the template id to pre-fill from a row.
  const [editingId, setEditingId] = useState<string | null>(null);
  const editingDraft = editingId !== null && templates.some(
    (template) => template.id === editingId && template.status === 'DRAFT' && !template.meta_template_id,
  );
  const [deletingId, setDeletingId] = useState<string | null>(null);
  // Template selected for the confirm-delete dialog. The destructive
  // action goes through this two-step so a slip on the trash icon
  // doesn't take the template off Meta as well as locally.
  const [templateToDelete, setTemplateToDelete] =
    useState<MessageTemplate | null>(null);
  // Body variable indices — `[1, 2, 3]` for "{{1}} {{2}} {{3}}". We
  // re-run the extractor on every render to keep the sample-value rows
  // in sync with what the user typed.
  const bodyVarCount = useMemo(
    () => extractVariableIndices(form.body_text).length,
    [form.body_text],
  );
  const headerVarCount = useMemo(
    () =>
      form.header_format === 'text'
        ? extractVariableIndices(form.header_content).length
        : 0,
    [form.header_format, form.header_content],
  );

  const previewBodyText = useMemo(
    () => renderFormPreviewBody(form.body_text, form.body_samples),
    [form.body_text, form.body_samples],
  );

  const previewHeaderContent = useMemo(() => {
    if (form.header_format !== 'text' || !form.header_content.trim()) {
      return null;
    }
    return renderFormPreviewHeader(form.header_content, form.header_sample);
  }, [form.header_format, form.header_content, form.header_sample]);

  const previewButtons = useMemo(
    () => form.buttons.filter((button) => button.text.trim()),
    [form.buttons],
  );

  const previewHeaderType =
    form.header_format === 'none' ? null : form.header_format;

  const previewHeaderMediaUrl =
    form.header_format !== 'none' && form.header_format !== 'text'
      ? form.header_media_url.trim() || null
      : null;

  // Resize body_samples so it always has exactly bodyVarCount entries.
  // (We mutate via setForm in an effect so React owns the state.)
  useEffect(() => {
    setForm((prev) => {
      if (prev.body_samples.length === bodyVarCount) return prev;
      const next = prev.body_samples.slice(0, bodyVarCount);
      while (next.length < bodyVarCount) next.push('');
      return { ...prev, body_samples: next };
    });
  }, [bodyVarCount]);

  useEffect(() => {
    if (authLoading || profileLoading) return;
    if (!accountId) {
      setLoading(false);
      return;
    }
    void fetchTemplates(accountId);
    void fetchLibrary();
    void supabase
      .from('whatsapp_config')
      .select('id, reference_name, phone_number_id')
      .eq('account_id', accountId)
      .order('created_at', { ascending: true })
      .then(({ data }) => {
        const rows = (data ?? []) as Array<{ id: string; reference_name: string; phone_number_id: string }>;
        setWhatsappNumbers(rows);
        if (!syncConfigId && rows[0]) setSyncConfigId(rows[0].id);
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authLoading, profileLoading, accountId]);

  useEffect(() => {
    if (accountId && syncConfigId) void fetchTemplates(accountId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [syncConfigId]);

  // The server checks Meta in the background; re-read our own rows while
  // something is pending so an approval shows without a page refresh.
  const hasPending = templates.some((template) => template.status === 'PENDING');
  useEffect(() => {
    if (!accountId || !hasPending) return;
    const timer = setInterval(
      () => void fetchTemplates(accountId, { silent: true }),
      60_000,
    );
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accountId, syncConfigId, hasPending]);

  async function fetchTemplates(id: string, { silent = false } = {}) {
    try {
      if (!silent) setLoading(true);
      let templatesQuery = supabase
        .from('message_templates')
        .select('*')
        .not('name', 'ilike', 'auto\\_generated\\_%')
        .eq('account_id', id)
        .order('created_at', { ascending: false });
      // Drafts pushed by a super admin have no number yet; list them too.
      if (syncConfigId) {
        templatesQuery = templatesQuery.or(
          `whatsapp_config_id.eq.${syncConfigId},and(whatsapp_config_id.is.null,status.eq.DRAFT)`,
        );
      }
      const { data, error } = await templatesQuery;
      if (error) throw error;
      setTemplates(data || []);
    } catch (err) {
      console.error('Failed to fetch templates:', err);
      if (!silent) toast.error(t('toastLoadFailed'));
    } finally {
      if (!silent) setLoading(false);
    }
  }

  async function fetchLibrary() {
    try {
      const res = await fetch('/api/whatsapp/templates/library');
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
      setLibraryItems((data.templates ?? []) as LibraryTemplateItem[]);
    } catch (err) {
      // The library is an extra — never block the templates page on it.
      console.error('Failed to load template library:', err);
    }
  }

  function libraryItemToForm(item: LibraryTemplateItem): TemplateFormData {
    const { payload } = item;
    return {
      ...payload,
      body_samples: [...payload.body_samples],
      buttons: payload.buttons.map((button) => ({ ...button })),
    };
  }

  /** Open the normal editor prefilled with a library template. */
  function editLibraryTemplate(item: LibraryTemplateItem) {
    setLibraryOpen(false);
    setEditingId(null);
    setCreationPurpose('custom');
    setForm(libraryItemToForm(item));
    setDialogOpen(true);
  }

  /** Submit a library template to Meta exactly as published. */
  async function approveLibraryTemplate(item: LibraryTemplateItem) {
    setApprovingSlug(item.slug);
    try {
      const res = await fetch('/api/whatsapp/templates/submit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(buildSubmitPayload(libraryItemToForm(item))),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data?.error || `Submit failed (HTTP ${res.status})`);
      }
      toast.success(data.dry_run ? t('toastSaveNewDry') : t('libraryApproved'));
      if (accountId) await fetchTemplates(accountId);
      await fetchLibrary();
    } catch (err) {
      console.error('Library submit error:', err);
      toast.error(err instanceof Error ? err.message : t('toastSubmitFailed'));
    } finally {
      setApprovingSlug(null);
    }
  }

  function buildSubmitPayload(source: TemplateFormData = form) {
    const sample_values: TemplateSampleValues = {};
    if (source.body_samples.some((v) => v.trim())) {
      sample_values.body = source.body_samples.map((v) => v.trim());
    }
    if (source.header_format === 'text' && source.header_sample.trim()) {
      sample_values.header = [source.header_sample.trim()];
    }

    return {
      name: source.name.trim(),
      category: source.category,
      language: source.language.trim() || 'en_US',
      header_type: source.header_format === 'none' ? undefined : source.header_format,
      header_content:
        source.header_format === 'text' ? source.header_content.trim() : undefined,
      header_media_url:
        source.header_format !== 'none' && source.header_format !== 'text'
          ? source.header_media_url.trim() || undefined
          : undefined,
      body_text: source.body_text.trim(),
      whatsapp_config_id: syncConfigId || undefined,
      footer_text: source.footer_text.trim() || undefined,
      buttons: source.buttons.length > 0 ? source.buttons : undefined,
      sample_values:
        Object.keys(sample_values).length > 0 ? sample_values : undefined,
    };
  }

  function openEdit(template: MessageTemplate, duplicate = false) {
    let name = template.name;
    if (duplicate) {
      let suffix = '_copy';
      let copyNumber = 2;
      name = `${template.name.slice(0, 512 - suffix.length)}${suffix}`;
      while (templates.some((existing) => existing.name === name)) {
        suffix = `_copy_${copyNumber++}`;
        name = `${template.name.slice(0, 512 - suffix.length)}${suffix}`;
      }
      setCreationPurpose('custom');
    }
    setEditingId(duplicate ? null : template.id);
    setForm({
      name,
      category: template.category,
      language: template.language || 'en_US',
      header_format: (template.header_type ?? 'none') as HeaderFormat,
      header_content: template.header_content ?? '',
      header_media_url: template.header_media_url ?? '',
      header_sample: template.sample_values?.header?.[0] ?? '',
      body_text: template.body_text,
      body_samples: [...(template.sample_values?.body ?? [])],
      footer_text: template.footer_text ?? '',
      buttons: (template.buttons ?? []).map((button) => ({ ...button })),
    });
    setDialogOpen(true);
  }

  function openCreate() {
    setEditingId(null);
    setForm(emptyForm);
    setDialogOpen(true);
  }

  async function handleSubmit(saveDraftOnly = false) {
    // AUTHENTICATION is blocked by the persistent banner + disabled
    // submit button; this is a defensive second line of defense.
    if (form.category === 'Authentication') return;
    try {
      setSubmitting(true);
      const isEdit = editingId !== null;
      const url = isEdit
        ? `/api/whatsapp/templates/${editingId}`
        : '/api/whatsapp/templates/submit';
      let res = await fetch(url, {
        method: isEdit ? 'PATCH' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(buildSubmitPayload()),
      });
      let data = await res.json();
      if (res.ok && editingDraft && !saveDraftOnly) {
        res = await fetch('/api/whatsapp/templates/submit', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(buildSubmitPayload()),
        });
        data = await res.json();
      }
      if (!res.ok) {
        throw new Error(
          data?.error || `${isEdit ? 'Edit' : 'Submit'} failed (HTTP ${res.status})`,
        );
      }
      // Refresh first, then close — re-opening the dialog
      // immediately should not show a stale list.
      if (accountId) await fetchTemplates(accountId);
      void fetchLibrary();
      toast.success(
        data.draft ? t('toastDraftSaved') : data.dry_run
          ? isEdit
            ? t('toastSaveEditDry')
            : t('toastSaveNewDry')
          : isEdit
            ? t('toastSubmitEditSuccess')
            : t('toastSubmitNewSuccess'),
      );
      setDialogOpen(false);
      setForm(emptyForm);
      setEditingId(null);
    } catch (err) {
      console.error('Submit error:', err);
      toast.error(err instanceof Error ? err.message : t('toastSubmitFailed'));
    } finally {
      setSubmitting(false);
    }
  }

  async function handleSyncFromMeta() {
    if (!accountId) return;
    setSyncing(true);
    try {
      const res = await fetch('/api/whatsapp/templates/sync', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ whatsapp_config_id: syncConfigId || undefined }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data?.error || `Sync failed (HTTP ${res.status})`);
      }
      toast.success(
        t('toastSyncCount', { total: data.total }) +
          (data.inserted || data.updated
            ? t('toastSyncDetails', { inserted: data.inserted, updated: data.updated })
            : ''),
      );
      if (Array.isArray(data.errors) && data.errors.length > 0) {
        const preview = data.errors.slice(0, 3).map(
          (e: { name: string; language: string; message: string }) =>
            `${e.name} (${e.language})`,
        );
        const suffix =
          data.errors.length > 3 ? `, +${data.errors.length - 3} more` : '';
        toast.error(t('toastSyncFailed', { preview: preview.join(', ') + suffix }));
      }
      if (data.truncated) {
        // Use error (not warning) so the message survives long
        // enough to read — sonner's `warning` auto-dismisses on
        // the same short timer as `success`.
        toast.error(
          t('toastSyncTruncated'),
          { duration: 10000 },
        );
      }
      await fetchTemplates(accountId);
    } catch (err) {
      console.error('Template sync error:', err);
      toast.error(err instanceof Error ? err.message : t('toastSyncError'));
    } finally {
      setSyncing(false);
    }
  }

  async function confirmDelete() {
    const target = templateToDelete;
    if (!target || deletingId) return;
    setDeletingId(target.id);
    try {
      // Route handler scopes the Meta delete via hsm_id (so sibling
      // language variants survive) and falls through to remove the
      // local row. Local-only rows skip the Meta call.
      const res = await fetch(`/api/whatsapp/templates/${target.id}`, {
        method: 'DELETE',
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data?.error || `Delete failed (HTTP ${res.status})`);
      }
      toast.success(t('toastDeleteSuccess'));
      setTemplates((prev) => prev.filter((t) => t.id !== target.id));
      setTemplateToDelete(null);
    } catch (err) {
      console.error('Delete error:', err);
      toast.error(err instanceof Error ? err.message : t('toastDeleteError'));
    } finally {
      setDeletingId(null);
    }
  }

  // The patch type unions every field across button variants. The
  // conditional rendering below ensures only fields valid for the
  // current button's `type` reach this function, so the runtime
  // assertion + per-type spread preserves discriminated-union
  // invariants without forcing every call site to thread the type
  // through generics (which TS can't infer from a partial literal).
  type ButtonPatch = {
    text?: string;
    url?: string;
    phone_number?: string;
    example?: string;
  };
  function updateButton(index: number, patch: ButtonPatch) {
    setForm((prev) => {
      const current = prev.buttons[index];
      if (!current) return prev;
      const next = [...prev.buttons];
      // Per-variant spread keeps the discriminant pinned. Switch
      // exhaustiveness is enforced by TypeScript.
      switch (current.type) {
        case 'QUICK_REPLY':
          next[index] = {
            ...current,
            ...(patch.text !== undefined && { text: patch.text }),
          };
          break;
        case 'URL':
          next[index] = {
            ...current,
            ...(patch.text !== undefined && { text: patch.text }),
            ...(patch.url !== undefined && { url: patch.url }),
            ...(patch.example !== undefined && { example: patch.example }),
          };
          break;
        case 'PHONE_NUMBER':
          next[index] = {
            ...current,
            ...(patch.text !== undefined && { text: patch.text }),
            ...(patch.phone_number !== undefined && {
              phone_number: patch.phone_number,
            }),
          };
          break;
        case 'COPY_CODE':
          next[index] = {
            ...current,
            ...(patch.text !== undefined && { text: patch.text }),
            ...(patch.example !== undefined && { example: patch.example }),
          };
          break;
      }
      return { ...prev, buttons: next };
    });
  }

  function changeButtonType(index: number, type: TemplateButton['type']) {
    setForm((prev) => {
      const next = [...prev.buttons];
      next[index] = emptyButton(type);
      return { ...prev, buttons: next };
    });
  }

  function removeButton(index: number) {
    setForm((prev) => ({
      ...prev,
      buttons: prev.buttons.filter((_, i) => i !== index),
    }));
  }

  function addButton() {
    if (form.buttons.length >= TEMPLATE_LIMITS.maxButtonsTotal) return;
    setForm((prev) => ({
      ...prev,
      buttons: [...prev.buttons, emptyButton('QUICK_REPLY')],
    }));
  }

  if (loading) {
    return (
      <div className="flex flex-col items-center justify-center gap-3 py-20">
        <div
          className={cn(
            glassSurface,
            'flex size-12 items-center justify-center border-0 bg-card/50',
          )}
        >
          <Loader2 className="size-5 animate-spin text-primary" />
        </div>
      </div>
    );
  }

  const headerNeedsMedia =
    form.header_format !== 'none' && form.header_format !== 'text';

  return (
    <section className="animate-in fade-in-50 space-y-5 duration-300 motion-reduce:animate-none">
      <SettingsPanelHead
        className="mb-6"
        title={t('title')}
        description={t('description')}
        action={
          <div className="flex items-center gap-2">
            {whatsappNumbers.length > 1 && (
              <select
                value={syncConfigId}
                onChange={(event) => setSyncConfigId(event.target.value)}
                aria-label="WhatsApp number for template sync"
                className="h-9 w-48 rounded-xl border border-border/80 bg-card/80 px-3 text-sm"
              >
                {whatsappNumbers.map((number) => (
                  <option key={number.id} value={number.id}>{number.reference_name} ({number.phone_number_id})</option>
                ))}
              </select>
            )}
            <Button
              variant="outline"
              onClick={handleSyncFromMeta}
              disabled={syncing}
              title={t('syncTitle')}
              className={glassButtonOutline}
            >
              <RefreshCw className={cn('size-4', syncing && 'animate-spin')} />
              {syncing ? t('syncing') : t('syncFromMeta')}
            </Button>
            <Button
              variant="outline"
              onClick={() => setLibraryOpen(true)}
              className={glassButtonOutline}
            >
              <Library className="size-4" />
              {t('library')}
            </Button>
            <Button onClick={openCreate} className={glassButtonPrimary}>
              <Plus className="size-4" />
              {t('newTemplate')}
            </Button>
          </div>
        }
      />

      {templates.length === 0 ? (
        <Card className={cn(glassSurface, 'border-0 py-0 shadow-none')}>
          <CardContent className="flex flex-col items-center justify-center gap-4 px-6 py-16 text-center">
            <div className="flex size-12 items-center justify-center rounded-2xl bg-primary/10 ring-1 ring-primary/20">
              <FileText className="size-6 text-primary" />
            </div>
            <div className="space-y-1.5">
              <p className="text-base font-semibold tracking-tight text-foreground">
                {t('noTemplates')}
              </p>
              <p className="max-w-sm text-sm leading-relaxed text-muted-foreground">
                {t('createFirst')}
              </p>
            </div>
            <Button onClick={openCreate} className={cn(glassButtonPrimary, 'mt-1')}>
              <Plus className="size-4" />
              {t('newTemplate')}
            </Button>
          </CardContent>
        </Card>
      ) : (
        <div className="grid gap-4 xl:grid-cols-2">
          {templates.map((template, index) => {
            const statusKey = template.status || 'DRAFT';
            const status = templateStatusConfig[statusKey];
            const isLocalDraft = statusKey === 'DRAFT' && !template.meta_template_id;
            return (
              <Card
                key={template.id}
                style={{ animationDelay: `${Math.min(index, 12) * 40}ms` }}
                className={cn(
                  glassSurface,
                  'group/card border-0 py-0 shadow-none transition-[transform,box-shadow,border-color] duration-200 hover:shadow-md motion-reduce:transition-none',
                  'animate-in fade-in slide-in-from-bottom-1 duration-300 [animation-fill-mode:backwards] motion-reduce:animate-none',
                )}
              >
                <CardContent className="p-4 sm:p-5">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0 flex-1 space-y-3">
                      <h3 className="truncate text-[15px] font-semibold tracking-tight text-foreground">
                        {template.name}
                      </h3>

                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge
                          className={cn(
                            'border text-[10px]',
                            categoryColors[template.category] || '',
                          )}
                        >
                          {template.category}
                        </Badge>
                        <Badge className={cn('border text-[10px]', status.classes)}>
                          {status.label}
                        </Badge>
                        {template.language ? (
                          <span className="text-[11px] font-medium tracking-wider text-muted-foreground uppercase">
                            {template.language}
                          </span>
                        ) : null}
                        {template.quality_score ? (
                          <span
                            className={cn(
                              'text-[10px] font-semibold tracking-wider uppercase',
                              template.quality_score === 'GREEN'
                                ? 'text-emerald-600 dark:text-emerald-400'
                                : template.quality_score === 'YELLOW'
                                  ? 'text-amber-600 dark:text-yellow-400'
                                  : 'text-red-600 dark:text-red-400',
                            )}
                            title="Meta quality score"
                          >
                            {template.quality_score}
                          </span>
                        ) : null}
                      </div>

                      <div className="rounded-xl bg-muted/45 px-3.5 py-2.5 ring-1 ring-black/5 dark:ring-white/5">
                        <p className="line-clamp-3 text-sm leading-relaxed text-muted-foreground">
                          {template.body_text}
                        </p>
                        {template.footer_text ? (
                          <p className="mt-1.5 text-[11px] tracking-wide text-muted-foreground/80 italic">
                            {template.footer_text}
                          </p>
                        ) : null}
                      </div>

                      {(template.rejection_reason || template.submission_error) && (
                        <div className="flex items-start gap-2 rounded-xl border border-destructive/20 bg-destructive/8 px-3 py-2 text-xs leading-relaxed text-destructive">
                          <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
                          <span>
                            {template.rejection_reason || template.submission_error}
                          </span>
                        </div>
                      )}
                      {isLocalDraft && (
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => openEdit(template)}
                          className={glassButtonOutline}
                        >
                          <Pencil className="size-3.5" />
                          {t('editLabel')}
                        </Button>
                      )}
                    </div>

                    <div className="flex shrink-0 flex-col gap-0.5 opacity-100 sm:opacity-0 sm:transition-opacity sm:duration-150 sm:group-hover/card:opacity-100 sm:group-focus-within/card:opacity-100">
                      {statusKey === 'APPROVED' && (
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          onClick={() => openEdit(template)}
                          title={t('editTitle')}
                          aria-label={t('editLabel')}
                          className={cn(
                            pressable,
                            'rounded-full text-muted-foreground hover:bg-primary/10 hover:text-primary',
                          )}
                        >
                          <Pencil className="size-3.5" />
                        </Button>
                      )}
                      {(statusKey === 'REJECTED' || statusKey === 'PAUSED') && (
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          onClick={() => openEdit(template)}
                          title={t('resubmitTitle')}
                          aria-label={t('resubmitLabel')}
                          className={cn(
                            pressable,
                            'rounded-full text-muted-foreground hover:bg-primary/10 hover:text-primary',
                          )}
                        >
                          <RotateCcw className="size-3.5" />
                        </Button>
                      )}
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        onClick={() => openEdit(template, true)}
                        title={t('duplicateTitle')}
                        aria-label={t('duplicateLabel')}
                        className={cn(
                          pressable,
                          'rounded-full text-muted-foreground hover:bg-primary/10 hover:text-primary',
                        )}
                      >
                        <Copy className="size-3.5" />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        onClick={() => setTemplateToDelete(template)}
                        disabled={deletingId === template.id}
                        aria-label={
                          template.meta_template_id
                            ? t('deleteMetaLocallyAria')
                            : t('deleteLocallyAria')
                        }
                        title={
                          template.meta_template_id
                            ? t('deleteMetaLocallyTitle')
                            : t('deleteLocallyTitle')
                        }
                        className={cn(
                          pressable,
                          'rounded-full text-muted-foreground hover:bg-destructive/10 hover:text-destructive',
                        )}
                      >
                        {deletingId === template.id ? (
                          <Loader2 className="size-3.5 animate-spin" />
                        ) : (
                          <Trash2 className="size-3.5" />
                        )}
                      </Button>
                    </div>
                  </div>
                </CardContent>
              </Card>
            );
          })}
        </div>
      )}

      <Dialog
        open={dialogOpen}
        onOpenChange={(open) => {
          setDialogOpen(open);
          if (!open) {
            setEditingId(null);
            setForm(emptyForm);
          }
        }}
      >
        <DialogContent className="flex h-[calc(100dvh-2rem)] max-h-[800px] min-w-0 flex-col overflow-hidden rounded-2xl border-border/60 bg-popover/95 p-0 shadow-xl ring-1 ring-white/20 backdrop-blur-xl backdrop-saturate-150 sm:max-w-6xl motion-reduce:backdrop-blur-none">
          <DialogHeader className="shrink-0 px-6 pt-6 pr-12">
            <DialogTitle className="text-popover-foreground">
              {editingId ? t('dialogEditTitle') : t('dialogNewTitle')}
            </DialogTitle>
            <DialogDescription className="text-muted-foreground">
              {editingDraft
                ? t('dialogDraftDesc')
                : editingId
                ? t('dialogEditDesc')
                : t('dialogNewDesc')}
            </DialogDescription>
          </DialogHeader>

          <div className="min-h-0 flex-1 overflow-x-auto">
            <div className={cn(
              'grid h-full min-h-0',
              form.category !== 'Authentication'
                ? 'min-w-[620px] grid-cols-[minmax(0,1fr)_300px] lg:grid-cols-[minmax(0,1fr)_360px]'
                : 'grid-cols-1',
            )}>
              <div className="min-h-0 min-w-0 space-y-4 overflow-y-auto overscroll-contain px-6 pb-6 [overflow-wrap:anywhere]">
                {form.category === 'Authentication' && (
                  <div className="flex items-start gap-2 rounded-md border border-warn/40 bg-warn/10 px-3 py-2 text-xs text-amber-800">
                    <AlertCircle className="size-4 mt-0.5 shrink-0" />
                    <p>{t.rich('authWarning', { bold: (chunks) => <strong>{chunks}</strong> })}</p>
                  </div>
                )}

                <div className="space-y-4 py-2">
                  <div className="space-y-2">
                    <Label className="text-muted-foreground">{t('templateName')}</Label>
                    <Input
                      placeholder={t('namePlaceholder')}
                      value={form.name}
                      onChange={(e) => setForm({ ...form, name: e.target.value })}
                      disabled={editingId !== null && !editingDraft}
                      className="bg-muted border-border text-foreground placeholder:text-muted-foreground disabled:opacity-60 disabled:cursor-not-allowed"
                    />
                    <p className="text-[11px] text-muted-foreground">
                      {editingId && !editingDraft
                        ? t('nameFixed')
                        : t('nameHint')}
                    </p>
                  </div>

                  <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                    <div className="min-w-0 space-y-2">
                      <Label className="text-muted-foreground">{t('category')}</Label>
                      <Select
                        modal={false}
                        value={form.category}
                        onValueChange={(val) =>
                          setForm({
                            ...form,
                            category: val as MessageTemplate['category'],
                          })
                        }
                      >
                        <SelectTrigger className="w-full bg-muted border-border text-foreground">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent
                          alignItemWithTrigger={false}
                          className="bg-popover border-border"
                        >
                          {CATEGORIES.map((cat) => (
                            <SelectItem
                              key={cat}
                              value={cat}
                              className="text-popover-foreground focus:bg-muted focus:text-popover-foreground"
                            >
                              {cat}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>

                    <div className="min-w-0 space-y-2">
                      <Label className="text-muted-foreground">{t('language')}</Label>
                      <Input
                        list="template-language-codes"
                        placeholder="en_US"
                        value={form.language}
                        onChange={(e) =>
                          setForm({ ...form, language: e.target.value })
                        }
                        disabled={editingId !== null && !editingDraft}
                        className="bg-muted border-border text-foreground placeholder:text-muted-foreground disabled:opacity-60 disabled:cursor-not-allowed"
                      />
                      <datalist id="template-language-codes">
                        {COMMON_LANGUAGE_CODES.map((code) => (
                          <option key={code} value={code} />
                        ))}
                      </datalist>
                      <p className="text-[11px] text-muted-foreground">
                        {editingId && !editingDraft ? (
                          t('langFixed')
                        ) : (
                          <span>{t.rich('langHint', { code: (chunks) => <code>{chunks}</code> })}</span>
                        )}
                      </p>
                    </div>
                  </div>

                  <div className="space-y-2">
                    <Label className="text-muted-foreground">{t('header')}</Label>
                    <Select
                      modal={false}
                      value={form.header_format}
                      onValueChange={(val) =>
                        // Preserve header_content, header_media_url, and
                        // header_sample across format switches. The submit
                        // payload builder only reads the field that matches
                        // the active format, so an orphan value on a hidden
                        // field is harmless — and keeping it lets the user
                        // switch formats to compare without losing typing.
                        setForm({
                          ...form,
                          header_format: (val || 'none') as HeaderFormat,
                        })
                      }
                    >
                      <SelectTrigger className="w-full bg-muted border-border text-foreground">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent
                        alignItemWithTrigger={false}
                        className="bg-popover border-border"
                      >
                        {HEADER_FORMATS.map((type) => (
                          <SelectItem
                            key={type}
                            value={type}
                            className="text-popover-foreground focus:bg-muted focus:text-popover-foreground"
                          >
                            {type === 'none'
                              ? t('headerNone')
                              : type === 'text'
                                ? t('headerText')
                                : type === 'image'
                                  ? t('headerImage')
                                  : type === 'video'
                                    ? t('headerVideo')
                                    : t('headerDocument')}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>

                    {form.header_format === 'text' && (
                      <div className="space-y-2 mt-2">
                        <Input
                          id="template-header-text"
                          aria-label="Header text"
                          placeholder={t.raw('headerTextPlaceholder')}
                          value={form.header_content}
                          onChange={(e) =>
                            setForm({ ...form, header_content: e.target.value })
                          }
                          maxLength={TEMPLATE_LIMITS.headerTextMaxLength}
                          className="bg-muted border-border text-foreground placeholder:text-muted-foreground"
                        />
                        {headerVarCount > 0 && (
                          <Input
                            id="template-header-sample"
                            aria-label={t('headerSampleAria')}
                            placeholder={t.raw('headerSamplePlaceholder')}
                            value={form.header_sample}
                            onChange={(e) =>
                              setForm({ ...form, header_sample: e.target.value })
                            }
                            className="bg-muted border-border text-foreground placeholder:text-muted-foreground"
                          />
                        )}
                      </div>
                    )}

                    {headerNeedsMedia && (
                      <div className="mt-2">
                        <TemplateHeaderMediaField
                          headerFormat={form.header_format as 'image' | 'video' | 'document'}
                          value={form.header_media_url}
                          onChange={(header_media_url) =>
                            setForm({ ...form, header_media_url })
                          }
                          labels={{
                            uploadImage: t('uploadImage'),
                            uploadHint: t('uploadHint'),
                            imageHint: t('imageHint'),
                            mediaHint: t('mediaHint'),
                            videoHint: t('videoHint'),
                            documentHint: t('documentHint'),
                            mediaUrlPlaceholder: t('mediaUrlPlaceholder', {
                              format: form.header_format,
                            }),
                            pasteUrlInstead: t('pasteUrlInstead'),
                            useUploadInstead: t('useUploadInstead'),
                            toastInvalidImage: t('toastInvalidImage'),
                            toastImageTooLarge: t('toastImageTooLarge', {
                              size: '{size}',
                            }),
                            toastUploadSuccess: t('toastUploadSuccess'),
                            toastUploadFailed: t('toastUploadFailed'),
                          }}
                        />
                      </div>
                    )}
                  </div>

                  <div className="space-y-2">
                    <Label className="text-muted-foreground">{t('bodyText')}</Label>
                    <Textarea
                      placeholder={t.raw('bodyPlaceholder')}
                      value={form.body_text}
                      onChange={(e) =>
                        setForm({ ...form, body_text: e.target.value })
                      }
                      rows={4}
                      maxLength={TEMPLATE_LIMITS.bodyMaxLength}
                      className="bg-muted border-border text-foreground placeholder:text-muted-foreground resize-none"
                    />
                    <p className="text-[11px] text-muted-foreground">
                      {t.raw('bodyHint')}
                    </p>

                    {bodyVarCount > 0 && (
                      <div className="space-y-1.5 pt-1">
                        <Label className="text-[11px] text-muted-foreground">
                          {t('sampleValues')}
                        </Label>
                        {form.body_samples.map((val, i) => {
                          const inputId = `template-body-sample-${i}`;
                          return (
                            <Input
                              key={i}
                              id={inputId}
                              aria-label={t('sampleAria', { var: `{{${i + 1}}}` })}
                              placeholder={t('samplePlaceholder', { var: `{{${i + 1}}}` })}
                              value={val}
                              onChange={(e) => {
                                const next = [...form.body_samples];
                                next[i] = e.target.value;
                                setForm({ ...form, body_samples: next });
                              }}
                              className="bg-muted border-border text-foreground placeholder:text-muted-foreground"
                            />
                          );
                        })}
                      </div>
                    )}
                  </div>

                  <div className="space-y-2">
                    <Label className="text-muted-foreground">{t('footer')}</Label>
                    <Input
                      placeholder={t('footerPlaceholder')}
                      value={form.footer_text}
                      onChange={(e) =>
                        setForm({ ...form, footer_text: e.target.value })
                      }
                      maxLength={TEMPLATE_LIMITS.footerMaxLength}
                      className="bg-muted border-border text-foreground placeholder:text-muted-foreground"
                    />
                  </div>

                  <div className="space-y-2">
                    <div className="flex items-center justify-between">
                      <Label className="text-muted-foreground">{t('buttons')}</Label>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={addButton}
                        disabled={form.buttons.length >= TEMPLATE_LIMITS.maxButtonsTotal}
                        className="border-border bg-transparent text-muted-foreground hover:bg-muted h-7 text-xs"
                      >
                        <Plus className="size-3" />
                        {t('addButton')}
                      </Button>
                    </div>
                    {form.buttons.length === 0 ? (
                      <p className="text-[11px] text-muted-foreground">
                        {t('buttonsLimit', { max: TEMPLATE_LIMITS.maxButtonsTotal })}
                      </p>
                    ) : (
                      <div className="space-y-2">
                        {form.buttons.map((btn, i) => (
                          <div
                            key={i}
                            className="space-y-2 rounded border border-border bg-muted/50 p-2"
                          >
                            <div className="flex flex-wrap items-center gap-2 sm:flex-nowrap">
                              <Select
                                modal={false}
                                value={btn.type}
                                onValueChange={(val) => {
                                  // Same null guard as the Header Select
                                  // (per PR 148): @base-ui Select fires
                                  // onValueChange(null) on deselect.
                                  if (!val) return;
                                  changeButtonType(i, val as TemplateButton['type']);
                                }}
                              >
                                <SelectTrigger className="w-full bg-muted border-border text-foreground h-8 text-xs sm:w-40">
                                  <SelectValue />
                                </SelectTrigger>
                                <SelectContent
                                  alignItemWithTrigger={false}
                                  className="bg-popover border-border"
                                >
                                  <SelectItem
                                    value="QUICK_REPLY"
                                    className="text-popover-foreground focus:bg-muted focus:text-popover-foreground"
                                  >
                                    {t('btnQuickReply')}
                                  </SelectItem>
                                  <SelectItem
                                    value="URL"
                                    className="text-popover-foreground focus:bg-muted focus:text-popover-foreground"
                                  >
                                    {t('btnUrl')}
                                  </SelectItem>
                                  <SelectItem
                                    value="PHONE_NUMBER"
                                    className="text-popover-foreground focus:bg-muted focus:text-popover-foreground"
                                  >
                                    {t('btnPhone')}
                                  </SelectItem>
                                  <SelectItem
                                    value="COPY_CODE"
                                    className="text-popover-foreground focus:bg-muted focus:text-popover-foreground"
                                  >
                                    {t('btnCopyCode')}
                                  </SelectItem>
                                </SelectContent>
                              </Select>
                              <Input
                                placeholder={t('btnLabelPlaceholder')}
                                value={btn.type === 'COPY_CODE' ? COPY_CODE_BUTTON_TEXT : btn.text}
                                disabled={btn.type === 'COPY_CODE'}
                                title={btn.type === 'COPY_CODE' ? 'WhatsApp sets this text' : undefined}
                                maxLength={TEMPLATE_LIMITS.buttonTextMaxLength}
                                onChange={(e) =>
                                  updateButton(i, { text: e.target.value })
                                }
                                className="min-w-0 flex-1 bg-muted border-border text-foreground placeholder:text-muted-foreground h-8 text-xs"
                              />
                              <Button
                                type="button"
                                variant="ghost"
                                size="icon"
                                onClick={() => removeButton(i)}
                                className="text-muted-foreground hover:text-red-400 hover:bg-red-950/30 size-7"
                              >
                                <X className="size-3.5" />
                              </Button>
                            </div>
                            {btn.type === 'URL' && (
                              <div className="space-y-1 pl-1">
                                <TemplateCtaSuggestions
                                  // Rows are keyed by position, so reset when the list changes.
                                  key={`${editingId ?? 'new'}-${i}-${form.buttons.length}`}
                                  initialPurpose={creationPurpose}
                                  button={btn}
                                  onApply={(next) =>
                                    setForm((prev) => ({
                                      ...prev,
                                      buttons: prev.buttons.map((b, index) =>
                                        index === i ? next : b,
                                      ),
                                    }))
                                  }
                                />
                                <Input
                                  placeholder={t.raw('urlPlaceholder')}
                                  value={btn.url}
                                  onChange={(e) =>
                                    updateButton(i, { url: e.target.value })
                                  }
                                  className="bg-muted border-border text-foreground placeholder:text-muted-foreground h-8 text-xs"
                                />
                                {extractVariableIndices(btn.url).length > 0 && (
                                  <Input
                                    placeholder={t.raw('urlSamplePlaceholder')}
                                    value={btn.example ?? ''}
                                    onChange={(e) =>
                                      updateButton(i, { example: e.target.value })
                                    }
                                    className="bg-muted border-border text-foreground placeholder:text-muted-foreground h-8 text-xs"
                                  />
                                )}
                                <p className="text-[10px] text-muted-foreground">
                                  {buttonCtaPurpose(btn) !== 'custom'
                                    ? `${CTA_LABELS[buttonCtaPurpose(btn)]}: the flow will suggest the matching URL variable.`
                                    : 'Custom URL: map its variable manually in the flow.'}
                                  {' '}A static URL sends the same link to every customer.
                                </p>
                              </div>
                            )}
                            {btn.type === 'PHONE_NUMBER' && (
                              <Input
                                placeholder={t('phonePlaceholder')}
                                value={btn.phone_number}
                                onChange={(e) =>
                                  updateButton(i, { phone_number: e.target.value })
                                }
                                className="bg-muted border-border text-foreground placeholder:text-muted-foreground h-8 text-xs"
                              />
                            )}
                            {btn.type === 'COPY_CODE' && (
                              <Input
                                placeholder={t('codePlaceholder')}
                                value={btn.example}
                                onChange={(e) =>
                                  updateButton(i, { example: e.target.value })
                                }
                                className="bg-muted border-border text-foreground placeholder:text-muted-foreground h-8 text-xs"
                              />
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              </div>
              {form.category !== 'Authentication' && (
                <aside aria-label="Template preview" className="min-h-0 overflow-y-auto overscroll-contain border-l border-border bg-muted/30 p-4 [overflow-wrap:anywhere]">
                  <div className="mb-3 flex flex-wrap items-center gap-2">
                    <p className="text-xs font-medium text-foreground">Preview</p>
                    <Badge
                      variant="outline"
                      className="border-primary/30 text-[10px] text-primary"
                    >
                      {form.category}
                    </Badge>
                    <span className="text-[10px] text-muted-foreground">
                      As seen on customer&apos;s phone
                    </span>
                  </div>
                  <TemplateMobilePreview
                    bodyText={previewBodyText.trim() || 'Your message body…'}
                    headerType={previewHeaderType}
                    headerContent={previewHeaderContent}
                    headerMediaUrl={previewHeaderMediaUrl}
                    footerText={form.footer_text.trim() || null}
                    buttons={previewButtons}
                  />
                </aside>
              )}
            </div>
          </div>

          <DialogFooter className="m-0 shrink-0 bg-popover border-border px-6">
            <Button
              variant="outline"
              onClick={() => setDialogOpen(false)}
              className="border-border text-muted-foreground hover:bg-muted"
            >
              {t('cancel')}
            </Button>
            {editingDraft && (
              <Button
                variant="outline"
                onClick={() => handleSubmit(true)}
                disabled={submitting || form.category === 'Authentication'}
              >
                {t('saveDraft')}
              </Button>
            )}
            <Button
              onClick={() => handleSubmit()}
              disabled={submitting || form.category === 'Authentication'}
              className="bg-primary hover:bg-primary/90 text-primary-foreground"
            >
              {submitting ? (
                <>
                  <Loader2 className="size-4 animate-spin" />
                  {editingId ? t('saving') : t('submitting')}
                </>
              ) : editingId && !editingDraft ? (
                t('saveResubmit')
              ) : (
                t('submitApproval')
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <TemplateLibraryDialog
        open={libraryOpen}
        onOpenChange={setLibraryOpen}
        items={libraryItems}
        approvingSlug={approvingSlug}
        businessName={account?.name}
        onApprove={(item) => void approveLibraryTemplate(item)}
        onEdit={editLibraryTemplate}
      />

      {/* Confirm-delete dialog. Surfacing the meta_template_id case
          separately so users understand a real Meta delete is happening,
          not just a local cleanup. */}
      <Dialog
        open={templateToDelete !== null}
        onOpenChange={(open) => {
          if (!open) setTemplateToDelete(null);
        }}
      >
        <DialogContent className="rounded-2xl border-border/60 bg-popover/95 shadow-xl ring-1 ring-white/20 backdrop-blur-xl backdrop-saturate-150 sm:max-w-sm motion-reduce:backdrop-blur-none">
          <DialogHeader>
            <DialogTitle className="text-popover-foreground">{t('deleteDialogTitle')}</DialogTitle>
            <DialogDescription className="text-muted-foreground">
              {templateToDelete?.meta_template_id
                ? t('deleteMetaDesc', { name: templateToDelete.name })
                : t('deleteLocalDesc', { name: templateToDelete?.name || '' })}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="bg-popover border-border">
            <Button
              variant="outline"
              onClick={() => setTemplateToDelete(null)}
              disabled={deletingId !== null}
              className="border-border text-muted-foreground hover:bg-muted"
            >
              {t('cancel')}
            </Button>
            <Button
              onClick={confirmDelete}
              disabled={deletingId !== null}
              className="bg-red-600 hover:bg-red-700 text-white"
            >
              {deletingId !== null ? (
                <>
                  <Loader2 className="size-4 animate-spin" />
                  {t('deleting')}
                </>
              ) : (
                t('delete')
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}
