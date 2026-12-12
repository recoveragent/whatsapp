'use client';

import { useEffect, useState, useCallback, useMemo, useRef } from 'react';
import { createClient } from '@/lib/supabase/client';
import { parseBroadcastCsv } from '@/lib/broadcast-csv';
import { CustomField, Tag } from '@/types';
import { Button } from '@/components/ui/button';
import { toast } from 'sonner';
import {
  Users,
  Tags,
  Filter,
  Upload,
  FileText,
  Loader2,
  ArrowRight,
  ArrowLeft,
  X,
  Store,
  Activity,
} from 'lucide-react';
import type {
  LastActivityFilter,
  LastMessageActivity,
} from '@/hooks/use-broadcast-sending';
import type { WooCommerceSegmentKey } from '@/lib/woocommerce/segments';
import { estimateAudienceCount } from '@/lib/broadcast-audience';
import { SHOPIFY_SEGMENT_PRESETS, shopifyPresetQuery } from '@/lib/shopify/segment-presets';
import { useTranslations } from 'next-intl';

type AudienceType = 'all' | 'tags' | 'custom_field' | 'csv' | 'woocommerce' | 'shopify';
type CustomFieldOperator = 'is' | 'is_not' | 'contains';

interface CustomFieldFilter {
  fieldId: string;
  operator: CustomFieldOperator;
  value: string;
}

interface AudienceConfig {
  type: AudienceType;
  tagIds?: string[];
  customField?: CustomFieldFilter;
  csvContacts?: import('@/lib/broadcast-csv').BroadcastCsvContact[];
  excludeTagIds?: string[];
  woocommerceSegment?: WooCommerceSegmentKey;
  shopifySegmentId?: string;
  lastActivity?: LastActivityFilter;
}

const LAST_ACTIVITY_OPTIONS: LastMessageActivity[] = [
  'read',
  'delivered',
  'sent',
  'failed',
  'replied',
  'none',
];

const LAST_ACTIVITY_WINDOWS = [0, 7, 30, 90] as const;

interface WooSegmentOption {
  key: WooCommerceSegmentKey;
  label: string;
  description: string;
  count: number;
}

interface Step2Props {
  audience: AudienceConfig;
  onUpdate: (audience: AudienceConfig) => void;
  onNext: () => void;
  onBack: () => void;
}

export function Step2SelectAudience({
  audience,
  onUpdate,
  onNext,
  onBack,
}: Step2Props) {
  const t = useTranslations('Broadcasts.wizard');

  const OPERATOR_OPTIONS = useMemo<{ value: CustomFieldOperator; label: string }[]>(() => [
    { value: 'is', label: t('selectAudience.operatorIs') },
    { value: 'is_not', label: t('selectAudience.operatorIsNot') },
    { value: 'contains', label: t('selectAudience.operatorContains') },
  ], [t]);

  const audienceOptions = useMemo<{
    type: AudienceType;
    label: string;
    description: string;
    icon: typeof Users;
  }[]>(() => [
    {
      type: 'all',
      label: t('selectAudience.method.all'),
      description: t('selectAudience.allDescLoading'),
      icon: Users,
    },
    {
      type: 'tags',
      label: t('selectAudience.method.tags'),
      description: t('selectAudience.tagDesc'),
      icon: Tags,
    },
    {
      type: 'custom_field',
      label: t('selectAudience.method.customField'),
      description: t('selectAudience.customFieldDesc'),
      icon: Filter,
    },
    {
      type: 'csv',
      label: t('selectAudience.method.csv'),
      description: t('selectAudience.csvDesc'),
      icon: Upload,
    },
  ], [t]);
  const [tags, setTags] = useState<Tag[]>([]);
  const [customFields, setCustomFields] = useState<CustomField[]>([]);
  const [loadingTags, setLoadingTags] = useState(false);
  const [loadingFields, setLoadingFields] = useState(false);
  const [estimatedCount, setEstimatedCount] = useState<number | null>(null);
  const [loadingCount, setLoadingCount] = useState(false);
  const [countError, setCountError] = useState(false);
  const [shopifyBreakdown, setShopifyBreakdown] = useState<import('@/lib/broadcast-audience').ShopifyAudienceBreakdown | null>(null);
  const countRequest = useRef(0);
  const [highValue, setHighValue] = useState(() => audience.shopifySegmentId?.match(/^preset:high_value:(.+)$/)?.[1] ?? '');
  const [recentDays, setRecentDays] = useState(() => audience.shopifySegmentId?.match(/^preset:recent:(.+)$/)?.[1] ?? '30');
  const [inactiveDays, setInactiveDays] = useState(() => audience.shopifySegmentId?.match(/^preset:inactive:(.+)$/)?.[1] ?? '90');
  const [shopifySegments, setShopifySegments] = useState<{ id: string; name: string; query: string }[]>([]);
  const [shopifyAvailable, setShopifyAvailable] = useState(false);
  const [shopifyError, setShopifyError] = useState('');
  const [customerSync, setCustomerSync] = useState<{ completedAt: string | null; inProgress: boolean; error: string | null } | null>(null);
  const [shopifySyncAt, setShopifySyncAt] = useState<string | null>(null);
  const [shopifySyncError, setShopifySyncError] = useState<string | null>(null);
  const [loadingShopify, setLoadingShopify] = useState(false);
  const [wooSegments, setWooSegments] = useState<WooSegmentOption[]>([]);
  const [wooAvailable, setWooAvailable] = useState(false);
  const [loadingWooSegments, setLoadingWooSegments] = useState(false);
  // The picked file's name, shown back to the user. The parsed rows
  // themselves live on `audience.csvContacts` (owned by the wizard) so
  // they survive stepping forward and back.
  const [pickedCsvName, setPickedCsvName] = useState<string | null>(null);
  const csvInputRef = useRef<HTMLInputElement>(null);
  const [sheets, setSheets] = useState<{ name: string; csv: string }[]>([]);
  const [selectedSheet, setSelectedSheet] = useState('');
  const [loadingFile, setLoadingFile] = useState(false);

  const csvCount = audience.csvContacts?.length ?? 0;
  // Only meaningful while the rows it produced are still in play â€”
  // picking another audience type wipes `csvContacts`.
  const csvFileName = pickedCsvName;

  // Tags are used both by the primary "Filter by Tags" audience type
  // AND by the exclude-list below â€” so always load once on mount.
  useEffect(() => {
    async function fetchTags() {
      setLoadingTags(true);
      try {
        const supabase = createClient();
        const { data } = await supabase.from('tags').select('*').order('name');
        setTags(data ?? []);
      } finally {
        setLoadingTags(false);
      }
    }
    fetchTags();
  }, []);

  useEffect(() => {
    async function fetchWooSegments() {
      setLoadingWooSegments(true);
      try {
        const res = await fetch('/api/woocommerce/customers/segments', { cache: 'no-store' });
        if (!res.ok) {
          setWooAvailable(false);
          return;
        }
        const data = (await res.json()) as { segments?: WooSegmentOption[] };
        setWooSegments(data.segments ?? []);
        setWooAvailable((data.segments?.length ?? 0) > 0);
      } catch {
        setWooAvailable(false);
      } finally {
        setLoadingWooSegments(false);
      }
    }
    void fetchWooSegments();
  }, []);

  const fetchShopifySegments = useCallback(async (refresh = false) => {
    setLoadingShopify(true);
    try {
      const res = await fetch(`/api/shopify/customers/segments${refresh ? '?refresh=1' : ''}`, { cache: 'no-store' });
      if (res.status === 403 || res.status === 409 || res.status === 404) { setShopifyAvailable(false); return; }
      setShopifyAvailable(true);
      const data = await res.json() as { segments?: { id: string; name: string; query: string }[]; error?: string; syncedAt?: string; syncError?: string | null; customerSync?: { completedAt: string | null; inProgress: boolean; error: string | null } };
      if (!res.ok) throw new Error(data.error || 'Unable to load Shopify segments.');
      setShopifySegments(data.segments ?? []);
      setCustomerSync(data.customerSync ?? null);
      setShopifySyncAt(data.syncedAt ?? null);
      setShopifySyncError(data.syncError ?? null);
      setShopifyError('');
    } catch (err) { setShopifyAvailable(true); setShopifyError(err instanceof Error ? err.message : 'Unable to load Shopify segments.'); }
    finally { setLoadingShopify(false); }
  }, []);
  useEffect(() => { void fetchShopifySegments(); }, [fetchShopifySegments]);

  // Lazy-load custom fields only when that audience type is active.
  useEffect(() => {
    if (audience.type !== 'custom_field') return;
    async function fetchFields() {
      setLoadingFields(true);
      try {
        const supabase = createClient();
        const { data } = await supabase
          .from('custom_fields')
          .select('*')
          .order('field_name');
        setCustomFields(data ?? []);
      } finally {
        setLoadingFields(false);
      }
    }
    fetchFields();
  }, [audience.type]);

  const fetchEstimatedCount = useCallback(async () => {
    const requestId = ++countRequest.current;
    setLoadingCount(true);
    setCountError(false);
    setShopifyBreakdown(null);
    try {
      const supabase = createClient();
      const count = await estimateAudienceCount(supabase, audience, breakdown => { if (requestId === countRequest.current) setShopifyBreakdown(breakdown); });
      if (requestId === countRequest.current) setEstimatedCount(count);
    } catch (err) {
      console.error('Failed to estimate audience:', err);
      if (requestId === countRequest.current) { setEstimatedCount(null); setCountError(true); }
    } finally {
      if (requestId === countRequest.current) setLoadingCount(false);
    }
  }, [audience]);

  useEffect(() => {
    fetchEstimatedCount();
  }, [fetchEstimatedCount]);

  function selectSheet(name: string, availableSheets: { name: string; csv: string }[]) {
    setSelectedSheet(name);
    const sheet = availableSheets.find((item) => item.name === name);
    const result = sheet && parseBroadcastCsv(sheet.csv);
    if (!result || !result.ok) {
      toast.error(
        result && result.error === 'missing_phone_column'
          ? t('selectAudience.errorCsvMissingPhone')
          : t('selectAudience.errorCsvParse'),
      );
      onUpdate({ ...audience, csvContacts: undefined });
      return;
    }
    onUpdate({ ...audience, csvContacts: result.contacts });
  }

  async function handleCsvChange(e: React.ChangeEvent<HTMLInputElement>) {
    const selected = e.target.files?.[0];
    if (!selected) return;
    e.target.value = '';
    setLoadingFile(true);
    setSheets([]);
    setSelectedSheet('');
    setPickedCsvName(selected.name);
    onUpdate({ ...audience, csvContacts: undefined });

    try {
      if (/\.xlsx$/i.test(selected.name)) {
        const ExcelJS = await import('exceljs');
        const workbook = new ExcelJS.Workbook();
        await workbook.xlsx.load(await selected.arrayBuffer());
        const availableSheets = workbook.worksheets.map((worksheet) => {
          const lines: string[] = [];
          worksheet.eachRow({ includeEmpty: true }, (row) => {
            const cells: string[] = [];
            for (let column = 1; column <= row.cellCount; column++) {
              cells.push(`"${row.getCell(column).text.replace(/"/g, '""')}"`);
            }
            lines.push(cells.join(','));
          });
          return { name: worksheet.name, csv: lines.join('\n') };
        });
        if (!availableSheets.length) throw new Error('Empty workbook');
        setSheets(availableSheets);
        selectSheet(availableSheets[0].name, availableSheets);
      } else {
        const result = parseBroadcastCsv(await selected.text());
        if (!result.ok) {
          toast.error(result.error === 'missing_phone_column'
            ? t('selectAudience.errorCsvMissingPhone')
            : t('selectAudience.errorCsvParse'));
          return;
        }
        onUpdate({ ...audience, csvContacts: result.contacts });
      }
    } catch {
      toast.error(t('selectAudience.errorCsvParse'));
    } finally {
      setLoadingFile(false);
    }
  }

  function toggleTag(tagId: string) {
    const current = audience.tagIds ?? [];
    const updated = current.includes(tagId)
      ? current.filter((id) => id !== tagId)
      : [...current, tagId];
    onUpdate({ ...audience, tagIds: updated });
  }

  function toggleExcludeTag(tagId: string) {
    const current = audience.excludeTagIds ?? [];
    const updated = current.includes(tagId)
      ? current.filter((id) => id !== tagId)
      : [...current, tagId];
    onUpdate({ ...audience, excludeTagIds: updated });
  }

  function toggleLastActivity(activity: LastMessageActivity) {
    const current = audience.lastActivity?.activities ?? [];
    const activities = current.includes(activity)
      ? current.filter((a) => a !== activity)
      : [...current, activity];
    onUpdate({
      ...audience,
      lastActivity: activities.length
        ? { ...audience.lastActivity, activities }
        : undefined,
    });
  }

  function setLastActivityWindow(days: number) {
    if (!audience.lastActivity) return;
    onUpdate({
      ...audience,
      lastActivity: {
        ...audience.lastActivity,
        withinDays: days || undefined,
      },
    });
  }

  function updateCustomField(patch: Partial<CustomFieldFilter>) {
    const prev = audience.customField ?? {
      fieldId: '',
      operator: 'is' as CustomFieldOperator,
      value: '',
    };
    onUpdate({ ...audience, customField: { ...prev, ...patch } });
  }

  const isValid =
    audience.type === 'all' ||
    (audience.type === 'tags' && audience.tagIds && audience.tagIds.length > 0) ||
    (audience.type === 'custom_field' &&
      !!audience.customField?.fieldId &&
      audience.customField.value.length > 0) ||
    (audience.type === 'csv' &&
      audience.csvContacts &&
      audience.csvContacts.length > 0) ||
    (audience.type === 'woocommerce' && !!audience.woocommerceSegment) ||
    (audience.type === 'shopify' && !loadingShopify && !shopifyError && (shopifySegments.some(segment => segment.id === audience.shopifySegmentId) || !!shopifyPresetQuery(audience.shopifySegmentId ?? '', 'UTC')));

  const audienceOptionsList = [
    ...audienceOptions,
    ...(shopifyAvailable ? [{ type: 'shopify' as const, label: 'Shopify segments', description: 'Target Shopify customers by purchase behavior or saved segment', icon: Store }] : []),
    ...(wooAvailable
      ? [
          {
            type: 'woocommerce' as const,
            label: 'WooCommerce Segment',
            description: 'Target customers by purchase behavior',
            icon: Store,
          },
        ]
      : []),
  ];

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-lg font-semibold text-foreground">{t('selectAudience.title')}</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          {t('selectAudience.subtitle')}
        </p>
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        {audienceOptionsList.map((option) => {
          const isSelected = audience.type === option.type;
          const Icon = option.icon;
          return (
            <button
              key={option.type}
              disabled={loadingFile}
              onClick={() =>
                onUpdate({
                  ...audience,
                  type: option.type,
                  // Wipe shape fields from other types to avoid stale
                  // config leaking across selections.
                  tagIds: option.type === 'tags' ? audience.tagIds : undefined,
                  customField:
                    option.type === 'custom_field'
                      ? audience.customField
                      : undefined,
                  csvContacts:
                    option.type === 'csv' ? audience.csvContacts : undefined,
                  shopifySegmentId: option.type === 'shopify' ? audience.shopifySegmentId : undefined,
                  woocommerceSegment:
                    option.type === 'woocommerce'
                      ? audience.woocommerceSegment
                      : undefined,
                })
              }
              className={`flex items-start gap-3 rounded-xl border p-4 text-left transition-all ${
                isSelected
                  ? 'border-primary bg-primary/5 ring-1 ring-primary/30'
                  : 'border-border bg-card/50 hover:border-border'
              }`}
            >
              <div
                className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-lg ${
                  isSelected
                    ? 'bg-primary/10 text-primary'
                    : 'bg-muted text-muted-foreground'
                }`}
              >
                <Icon className="h-4 w-4" />
              </div>
              <div>
                <p className="text-sm font-medium text-foreground">{option.label}</p>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  {option.description}
                </p>
              </div>
            </button>
          );
        })}
      </div>

      {audience.type === 'tags' && (
        <div className="rounded-xl border border-border bg-card/50 p-4">
          <p className="mb-3 text-sm font-medium text-foreground">{t('selectAudience.selectTags')}</p>
          {loadingTags ? (
            <Loader2 className="h-5 w-5 animate-spin text-primary" />
          ) : tags.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              {t('selectAudience.noTagsFound')}
            </p>
          ) : (
            <div className="flex flex-wrap gap-2">
              {tags.map((tag) => {
                const isSelected = audience.tagIds?.includes(tag.id);
                return (
                  <button
                    key={tag.id}
                    onClick={() => toggleTag(tag.id)}
                    className={`inline-flex items-center rounded-full border px-3 py-1 text-xs font-medium transition-all ${
                      isSelected
                        ? 'border-primary/30 bg-primary/10 text-primary'
                        : 'border-border bg-muted text-muted-foreground hover:border-border'
                    }`}
                  >
                    <span
                      className="mr-1.5 h-2 w-2 rounded-full"
                      style={{ backgroundColor: tag.color }}
                    />
                    {tag.name}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}

      {audience.type === 'shopify' && (
        <div className="rounded-xl border border-border bg-card/50 p-4 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <p className="text-sm font-medium">Shopify customer segments</p>
            <Button type="button" variant="outline" size="sm" onClick={() => void fetchShopifySegments(true)} disabled={loadingShopify}>Refresh</Button>
          </div>
          {shopifySyncAt && <p className="text-xs text-muted-foreground">Segments last refreshed {new Date(shopifySyncAt).toLocaleString()}{shopifySyncError ? ` · ${shopifySyncError}` : ''}</p>}
          {customerSync && <p className="text-xs text-muted-foreground">{customerSync.error ? customerSync.error : customerSync.inProgress ? 'Shopify customer import in progress.' : customerSync.completedAt ? `Customer import last completed ${new Date(customerSync.completedAt).toLocaleString()}.` : 'Customer import is waiting to start.'}</p>}
          <p className="text-xs text-muted-foreground">Only existing CRM contacts with an exactly matching Shopify phone number are included. Scheduled audiences are captured when scheduled. Marketing sends exclude contacts with a recorded opt-out.</p>
          {loadingShopify ? <Loader2 className="h-5 w-5 animate-spin" /> : shopifyError ? <p className="text-sm text-destructive">{shopifyError}</p> : (
            <div className="space-y-3">
              <p className="text-sm font-medium">Recommended segments</p>
              {SHOPIFY_SEGMENT_PRESETS.map(segment => {
                const id = segment.id.startsWith('preset:recent:') ? `preset:recent:${recentDays}` : segment.id.startsWith('preset:inactive:') ? `preset:inactive:${inactiveDays}` : segment.id;
                const selected = audience.shopifySegmentId === id;
                return <div key={segment.id} className={`rounded-lg border p-3 ${selected ? 'border-primary bg-primary/5' : 'border-border bg-muted/30'}`}>
                  <button type="button" className="block w-full text-left" onClick={() => onUpdate({ ...audience, shopifySegmentId: id })}>
                    <span className="block text-sm font-medium">{segment.name}</span>
                    <span className="block text-xs text-muted-foreground">{segment.id.startsWith('preset:recent:') ? `Last order within the past ${recentDays} days` : segment.id.startsWith('preset:inactive:') ? `Last order more than ${inactiveDays} days ago` : segment.description}</span>
                  </button>
                  {(segment.id.startsWith('preset:recent:') || segment.id.startsWith('preset:inactive:')) && <label className="mt-2 flex items-center gap-2 text-xs">Days
                    <input aria-label={`${segment.name} days`} type="number" min="1" max="3650" value={segment.id.startsWith('preset:recent:') ? recentDays : inactiveDays} onChange={event => {
                      const value = event.target.value;
                      const kind = segment.id.startsWith('preset:recent:') ? 'recent' : 'inactive';
                      if (kind === 'recent') setRecentDays(value); else setInactiveDays(value);
                      if (audience.shopifySegmentId?.startsWith(`preset:${kind}:`)) onUpdate({ ...audience, shopifySegmentId: `preset:${kind}:${value}` });
                    }} className="w-24 rounded border border-border bg-background px-2 py-1 text-sm" />
                  </label>}
                </div>;
              })}
              <div className={`rounded-lg border p-3 ${audience.shopifySegmentId?.startsWith('preset:high_value:') ? 'border-primary bg-primary/5' : 'border-border bg-muted/30'}`}>
                <p className="text-sm font-medium">High-value buyers</p>
                <label className="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">Lifetime spend at least (store currency)
                  <input aria-label="Minimum lifetime spend in store currency" type="number" min="0.01" step="0.01" value={highValue} onChange={event => { setHighValue(event.target.value); onUpdate({ ...audience, shopifySegmentId: `preset:high_value:${event.target.value}` }); }} className="w-28 rounded border border-border bg-background px-2 py-1 text-sm text-foreground" />
                </label>
              </div>
              <p className="pt-2 text-sm font-medium">Saved in Shopify</p>
              {shopifySegments.length === 0 ? <p className="text-sm text-muted-foreground">No saved segments found in Shopify.</p> : shopifySegments.map(segment => (
                <button key={segment.id} type="button" onClick={() => onUpdate({ ...audience, shopifySegmentId: segment.id })}
                  className={`block w-full rounded-lg border px-3 py-2.5 text-left ${audience.shopifySegmentId === segment.id ? 'border-primary bg-primary/5' : 'border-border bg-muted/30'}`}>
                  <span className="block text-sm font-medium">{segment.name}</span>
                  <span className="block break-words text-xs text-muted-foreground">{segment.query}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {audience.type === 'woocommerce' && (
        <div className="rounded-xl border border-border bg-card/50 p-4">
          <p className="mb-3 text-sm font-medium text-foreground">WooCommerce Segment</p>
          {loadingWooSegments ? (
            <Loader2 className="h-5 w-5 animate-spin text-primary" />
          ) : wooSegments.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              No synced customers yet. Sync customers from Settings â†’ WooCommerce first.
            </p>
          ) : (
            <div className="space-y-2">
              {wooSegments.map((segment) => {
                const isSelected = audience.woocommerceSegment === segment.key;
                return (
                  <button
                    key={segment.key}
                    type="button"
                    onClick={() =>
                      onUpdate({ ...audience, woocommerceSegment: segment.key })
                    }
                    className={`flex w-full items-start justify-between gap-3 rounded-lg border px-3 py-2.5 text-left transition-all ${
                      isSelected
                        ? 'border-primary bg-primary/5 ring-1 ring-primary/30'
                        : 'border-border bg-muted/30 hover:border-border'
                    }`}
                  >
                    <div>
                      <p className="text-sm font-medium text-foreground">{segment.label}</p>
                      <p className="mt-0.5 text-xs text-muted-foreground">
                        {segment.description}
                      </p>
                    </div>
                    <span className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-xs text-muted-foreground">
                      {segment.count}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}

      {audience.type === 'custom_field' && (
        <div className="space-y-3 rounded-xl border border-border bg-card/50 p-4">
          <p className="text-sm font-medium text-foreground">{t('selectAudience.method.customField')}</p>
          {loadingFields ? (
            <Loader2 className="h-5 w-5 animate-spin text-primary" />
          ) : customFields.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              {t('selectAudience.errorLoadFields')}
            </p>
          ) : (
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-[minmax(0,1fr)_140px_minmax(0,1fr)]">
              <select
                value={audience.customField?.fieldId ?? ''}
                onChange={(e) => updateCustomField({ fieldId: e.target.value })}
                className="h-9 rounded-lg border border-border bg-muted px-2.5 text-sm text-foreground outline-none focus:border-primary focus:ring-1 focus:ring-primary"
              >
                <option value="">{t('selectAudience.selectField')}</option>
                {customFields.map((f) => (
                  <option key={f.id} value={f.id}>
                    {f.field_name}
                  </option>
                ))}
              </select>
              <select
                value={audience.customField?.operator ?? 'is'}
                onChange={(e) =>
                  updateCustomField({
                    operator: e.target.value as CustomFieldOperator,
                  })
                }
                className="h-9 rounded-lg border border-border bg-muted px-2.5 text-sm text-foreground outline-none focus:border-primary focus:ring-1 focus:ring-primary"
              >
                {OPERATOR_OPTIONS.map((op: { value: CustomFieldOperator; label: string }) => (
                  <option key={op.value} value={op.value}>
                    {op.label}
                  </option>
                ))}
              </select>
              <input
                type="text"
                value={audience.customField?.value ?? ''}
                onChange={(e) => updateCustomField({ value: e.target.value })}
                placeholder={t('selectAudience.valuePlaceholder')}
                className="h-9 rounded-lg border border-border bg-muted px-2.5 text-sm text-foreground outline-none placeholder:text-muted-foreground focus:border-primary focus:ring-1 focus:ring-primary"
              />
            </div>
          )}
        </div>
      )}

      {audience.type === 'csv' && (
        <div className="space-y-3 rounded-xl border border-border bg-card/50 p-4">
          <div>
            <p className="text-sm font-medium text-foreground">
              {t('selectAudience.uploadCsv')}
            </p>
            <p className="mt-0.5 text-xs text-muted-foreground">
              {t('selectAudience.csvFormatDesc')}
            </p>
          </div>

          <button
            type="button"
            disabled={loadingFile}
            onClick={() => csvInputRef.current?.click()}
            className="group flex w-full flex-col items-center gap-2 rounded-lg border border-dashed border-border bg-muted/40 px-4 py-6 text-center transition-colors hover:border-primary/40 hover:bg-muted/70"
          >
            <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-muted text-muted-foreground group-hover:text-foreground">
              {csvFileName ? (
                <FileText className="h-5 w-5" />
              ) : (
                <Upload className="h-5 w-5" />
              )}
            </div>
            <p className="text-sm text-foreground">
              {csvFileName ?? t('selectAudience.uploadCsv')}
            </p>
            {csvCount > 0 && (
              <p className="text-xs text-primary">
                {t('selectAudience.csvContactsFound', { count: csvCount })}
              </p>
            )}
          </button>

          {sheets.length > 0 && (
            <div className="space-y-1">
              <label htmlFor="broadcast-sheet" className="text-sm font-medium text-foreground">
                {t('selectAudience.selectSheet')}
              </label>
              <select
                id="broadcast-sheet"
                value={selectedSheet}
                onChange={(e) => selectSheet(e.target.value, sheets)}
                className="h-9 w-full rounded-lg border border-border bg-muted px-2.5 text-sm text-foreground outline-none focus:border-primary focus:ring-1 focus:ring-primary"
              >
                {sheets.map((sheet) => <option key={sheet.name} value={sheet.name}>{sheet.name}</option>)}
              </select>
            </div>
          )}

          <input
            ref={csvInputRef}
            type="file"
            accept=".csv,text/csv,.xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
            onChange={handleCsvChange}
            className="hidden"
          />
        </div>
      )}

      {/* Exclude list â€” applies regardless of audience type */}
      <div className="rounded-xl border border-border bg-card/50 p-4">
        <div className="mb-3 flex items-center gap-2">
          <X className="h-4 w-4 text-red-400" />
          <p className="text-sm font-medium text-foreground">
            {t('selectAudience.excludeTags')}
          </p>
        </div>
        {tags.length === 0 ? (
          <p className="text-xs text-muted-foreground">{t('selectAudience.noTagsFound')}</p>
        ) : (
          <div className="flex flex-wrap gap-2">
            {tags.map((tag) => {
              const isExcluded = audience.excludeTagIds?.includes(tag.id);
              return (
                <button
                  key={tag.id}
                  onClick={() => toggleExcludeTag(tag.id)}
                  className={`inline-flex items-center rounded-full border px-3 py-1 text-xs font-medium transition-all ${
                    isExcluded
                      ? 'border-red-500/30 bg-red-500/10 text-red-300'
                      : 'border-border bg-muted text-muted-foreground hover:border-border'
                  }`}
                >
                  <span
                    className="mr-1.5 h-2 w-2 rounded-full"
                    style={{ backgroundColor: tag.color }}
                  />
                  {tag.name}
                </button>
              );
            })}
          </div>
        )}
      </div>

      {/* Last message activity â€” narrows any contact-derived audience */}
      {audience.type !== 'csv' && (
        <div className="rounded-xl border border-border bg-card/50 p-4">
          <div className="mb-1 flex items-center gap-2">
            <Activity className="h-4 w-4 text-primary" />
            <p className="text-sm font-medium text-foreground">
              {t('selectAudience.lastActivity.title')}
            </p>
          </div>
          <p className="mb-3 text-xs text-muted-foreground">
            {t('selectAudience.lastActivity.desc')}
          </p>
          <div className="flex flex-wrap gap-2">
            {LAST_ACTIVITY_OPTIONS.map((activity) => {
              const isSelected =
                audience.lastActivity?.activities.includes(activity);
              return (
                <button
                  key={activity}
                  type="button"
                  onClick={() => toggleLastActivity(activity)}
                  className={`inline-flex items-center rounded-full border px-3 py-1 text-xs font-medium transition-all ${
                    isSelected
                      ? 'border-primary/30 bg-primary/10 text-primary'
                      : 'border-border bg-muted text-muted-foreground hover:border-border'
                  }`}
                >
                  {t(`selectAudience.lastActivity.status.${activity}`)}
                </button>
              );
            })}
          </div>
          {audience.lastActivity && (
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <span className="text-xs text-muted-foreground">
                {t('selectAudience.lastActivity.window')}
              </span>
              <select
                value={audience.lastActivity.withinDays ?? 0}
                onChange={(e) => setLastActivityWindow(Number(e.target.value))}
                className="h-8 rounded-lg border border-border bg-muted px-2.5 text-xs text-foreground outline-none focus:border-primary focus:ring-1 focus:ring-primary"
              >
                {LAST_ACTIVITY_WINDOWS.map((days) => (
                  <option key={days} value={days}>
                    {days
                      ? t('selectAudience.lastActivity.withinDays', { days })
                      : t('selectAudience.lastActivity.anyTime')}
                  </option>
                ))}
              </select>
            </div>
          )}
        </div>
      )}

      {/* Audience Summary */}
      <div className="rounded-xl border border-border bg-card/50 p-4">
        <p className="mb-2 text-sm font-medium text-foreground">Audience Summary</p>
        {loadingCount ? (
          <div className="flex items-center gap-2">
            <Loader2 className="h-4 w-4 animate-spin text-primary" />
            <span className="text-xs text-muted-foreground">Calculatingâ€¦</span>
          </div>
        ) : estimatedCount !== null ? (
          <div className="flex items-center gap-2">
            <Users className="h-4 w-4 text-primary" />
            <span className="text-sm text-foreground">
              {estimatedCount.toLocaleString()}
            </span>
            <span className="text-xs text-muted-foreground">{audience.type === 'shopify' ? 'matched CRM contacts after exclusions' : 'estimated recipients'}</span>
          </div>
        ) : (
          <p className="text-xs text-muted-foreground">
            {countError ? 'Could not calculate the audience. Check the connection and try again.' : 'Select an audience type to see the estimate.'}
          </p>
        )}
        {audience.type === 'shopify' && !loadingCount && !countError && shopifyBreakdown && (
          <p className="mt-2 text-xs text-muted-foreground">
            Shopify members: {shopifyBreakdown.members.toLocaleString()} · Missing or too-short phone: {shopifyBreakdown.missingPhone.toLocaleString()} · Duplicate phones: {shopifyBreakdown.duplicatePhones.toLocaleString()} · No CRM match: {shopifyBreakdown.unmatchedPhones.toLocaleString()}
          </p>
        )}
      </div>

      <div className="flex items-center justify-between border-t border-border pt-4">
        <Button
          variant="outline"
          onClick={onBack}
          className="border-border text-muted-foreground"
        >
          <ArrowLeft className="h-4 w-4" />
          {t('back')}
        </Button>
        <Button
          onClick={onNext}
          disabled={!isValid || loadingFile}
          className="bg-primary text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
        >
          {t('next')}
          <ArrowRight className="h-4 w-4" />
        </Button>
      </div>
    </div>
  );
}
