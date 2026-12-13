"use client";

import { paymentTemplateError, paymentOrigins } from "@/lib/payments/template-compatibility";

import { CTA_VARIABLES, buttonCtaPurpose, seedCtaMappings, type CtaPurpose } from "@/lib/whatsapp/template-cta";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { Info, Loader2, RefreshCw, Upload } from "lucide-react";
import { toast } from "sonner";

import { OptionalFallbacksContext, type FallbackInputProps } from "@/components/shared/variable-fallback-fields";
import { FieldCard, VariableValueField } from "@/components/shared/template-variable-field";
import {
  placeholderContext,
  sampleTemplateBody,
  usesLinkSuffix,
  variableLabels,
} from "@/lib/flows/template-field-display";
import { Switch } from "@/components/ui/switch";
import {
  isMediaFallbackUrl,
  MEDIA_FALLBACK_MESSAGE,
  withoutVariableFallbacks,
} from "@/lib/flows/variable-fallback";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import {
  TemplateSelectPicker,
  fromTemplateOptionValue,
  toTemplateOptionValue,
} from "@/components/shared/template-select-picker";
import { createClient } from "@/lib/supabase/client";
import { useAuth } from "@/hooks/use-auth";
import { extractVariableIndices } from "@/lib/whatsapp/template-validators";
import type { MessageTemplate } from "@/types";
import type { TemplateVariableGroup } from "@/lib/flows/template-variables";
import {
  quickReplyButtonsFromTemplate,
  syncTemplateButtonConfig,
  configQuickReplyIdsKey,
  normalizeTemplateButtons,
  urlButtonsNeedingSuffix,
  type TemplateQuickReplyButton,
} from "@/lib/flows/template-buttons";
import { TemplateMobilePreview } from "@/components/shared/template-mobile-preview";
import { NextNodeRow } from "@/components/flows/forms/fields";
import type { BuilderNode } from "@/components/flows/shared";
import {
  MEDIA_MAX_BYTES_BY_KIND,
  uploadAccountMedia,
} from "@/lib/storage/upload-media";

export interface SendTemplateFieldsValue {
  template_name: string;
  language: string;
  variables?: Record<string, string>;
  buttons?: TemplateQuickReplyButton[];
  next_node_key?: string;
  fail_if_missing_variables?: boolean;
}

interface SendTemplateFieldsProps {
  flowLayout?: boolean;
  additionalFields?: import("react").ReactNode;
  /** Flow popup title, shown above the fields so the preview keeps full height. */
  headerSlot?: import("react").ReactNode;
  /** Payment collection templates cannot branch on customer quick replies. */
  allowQuickReplies?: boolean;
  creationPurpose?: CtaPurpose;
  paymentProvider?: "razorpay" | "cashfree";
  templateName: string;
  language: string;
  variables?: Record<string, string>;
  buttons?: TemplateQuickReplyButton[];
  nextNodeKey?: string;
  allNodes?: BuilderNode[];
  currentNodeKey?: string;
  onChange: (patch: SendTemplateFieldsValue) => void;
  /** Grouped variables offered by each field's picker. */
  variableGroups?: TemplateVariableGroup[];
  /** Offer "fail the message when a variable is empty" (makes fallbacks optional). */
  showFailIfMissingOption?: boolean;
  failIfMissingVariables?: boolean;
}

function bodyPlaceholders(body: string): string[] {
  const matches = body.match(/\{\{\d+\}\}/g) ?? [];
  return [...new Set(matches)]
    .sort((a, b) => Number(a.replace(/\D/g, "")) - Number(b.replace(/\D/g, "")))
    .map((m) => m.replace(/^\{\{|\}\}$/g, ""));
}

const PRODUCT_IMAGE_TOKEN = "{{ vars.product_image }}";

const MEDIA_HEADER_TYPES = ["image", "video", "document"] as const;
type MediaHeaderType = (typeof MEDIA_HEADER_TYPES)[number];

function isMediaHeaderType(value: unknown): value is MediaHeaderType {
  return MEDIA_HEADER_TYPES.includes(value as MediaHeaderType);
}

function isStaticMediaUrl(value: string): boolean {
  const trimmed = value.trim();
  return trimmed.length > 0 && !trimmed.includes("{{");
}

/** Validates and uploads a JPEG/PNG header image; null when rejected or failed. */
async function uploadHeaderImage(file: File): Promise<string | null> {
  if (!["image/jpeg", "image/png"].includes(file.type)) {
    toast.error("Header image must be a JPEG or PNG.");
    return null;
  }
  if (file.size > MEDIA_MAX_BYTES_BY_KIND.image) {
    toast.error(
      `Image is ${(file.size / 1024 / 1024).toFixed(1)} MB — Meta's limit is 5 MB.`,
    );
    return null;
  }
  try {
    const { publicUrl } = await uploadAccountMedia("chat-media", file);
    toast.success("Image uploaded.");
    return publicUrl;
  } catch (err) {
    toast.error(err instanceof Error ? err.message : "Upload failed.");
    return null;
  }
}

/** Fallback for a mapped header image variable: an uploaded image, not a typed URL. */
function ImageFallbackUpload({ id, fallback, invalid, onChange }: FallbackInputProps) {
  const fileRef = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  const url = isStaticMediaUrl(fallback) ? fallback.trim() : "";
  return (
    <div className="flex items-center gap-2">
      <input
        ref={fileRef}
        type="file"
        accept="image/jpeg,image/png"
        className="hidden"
        onChange={async (e) => {
          const file = e.target.files?.[0];
          e.target.value = "";
          if (!file) return;
          setUploading(true);
          const uploaded = await uploadHeaderImage(file);
          setUploading(false);
          if (uploaded) onChange(uploaded);
        }}
      />
      {url && (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={url}
          alt="Fallback header image"
          title={url}
          className="h-10 w-10 shrink-0 rounded-md border border-border object-cover"
        />
      )}
      <Button
        id={id}
        type="button"
        variant="outline"
        size="sm"
        disabled={uploading}
        aria-invalid={invalid}
        aria-describedby={invalid ? `${id}-error` : undefined}
        onClick={() => fileRef.current?.click()}
      >
        {uploading ? (
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
        ) : (
          <Upload className="h-3.5 w-3.5" />
        )}
        {url ? "Replace image" : "Upload image"}
      </Button>
    </div>
  );
}

function HeaderMediaField({
  mediaHeaderType,
  value,
  groups,
  onChange,
}: {
  mediaHeaderType: MediaHeaderType;
  value: string;
  groups: TemplateVariableGroup[];
  onChange: (url: string) => void;
}) {
  const fileRef = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  const isImage = mediaHeaderType === "image";
  const dynamic = value.includes("{{");
  const hasProductImage = groups.some((g) =>
    g.options.some((o) => o.token === PRODUCT_IMAGE_TOKEN),
  );
  const help = `Sent as the message header. ${isImage ? "Upload a JPEG or PNG up to 5 MB, choose an image variable, or paste" : "Choose a variable or paste"} a public HTTPS link.`;

  async function handleHeaderImageFile(file: File) {
    setUploading(true);
    const uploaded = await uploadHeaderImage(file);
    setUploading(false);
    if (uploaded) onChange(uploaded);
  }

  return (
    <FieldCard
      title={`Header ${mediaHeaderType}`}
      aside={
        <span role="img" aria-label={help} title={help}>
          <Info className="h-3.5 w-3.5" />
        </span>
      }
    >
      {isImage && hasProductImage && (
        <div className="flex flex-wrap gap-1.5" role="group" aria-label="Header image source">
          <Button
            type="button"
            size="sm"
            variant={dynamic ? "secondary" : "ghost"}
            aria-pressed={dynamic}
            onClick={() => { if (!dynamic) onChange(PRODUCT_IMAGE_TOKEN); }}
          >
            Product image
          </Button>
          <Button
            type="button"
            size="sm"
            variant={dynamic ? "ghost" : "secondary"}
            aria-pressed={!dynamic}
            onClick={() => { if (dynamic) onChange(""); }}
          >
            Same image for all
          </Button>
        </div>
      )}
      {isImage && !dynamic && (
        <div className="flex flex-wrap items-center gap-2">
          <input
            ref={fileRef}
            type="file"
            accept="image/jpeg,image/png"
            className="hidden"
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) void handleHeaderImageFile(file);
              e.target.value = "";
            }}
          />
          {isStaticMediaUrl(value) && (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={value.trim()}
              alt="Header image"
              className="h-10 w-10 shrink-0 rounded-md border border-border object-cover"
            />
          )}
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={uploading}
            onClick={() => fileRef.current?.click()}
          >
            {uploading ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Upload className="h-3.5 w-3.5" />
            )}
            {isStaticMediaUrl(value) ? "Replace image" : "Upload image"}
          </Button>
        </div>
      )}
      <VariableValueField
        ariaLabel={`header ${mediaHeaderType} link`}
        value={value}
        onChange={onChange}
        groups={groups}
        placeholder="Or paste a public https:// link"
        fallbackLabel={isImage ? "If there is no image, use" : "If empty, use"}
        {...(isImage && {
          FallbackInput: ImageFallbackUpload,
          invalidMessage: MEDIA_FALLBACK_MESSAGE,
          isValidFallback: isMediaFallbackUrl,
        })}
      />
    </FieldCard>
  );
}

export function renderPreviewBody(
  body: string,
  variables: Record<string, string>,
): string {
  return body.replace(/\{\{(\d+)\}\}/g, (_, n) => {
    const raw = withoutVariableFallbacks(variables[n]?.trim() ?? "");
    if (!raw) return `{{${n}}}`;
    const varsRef = raw.match(/\{\{\s*vars\.([\w.]+)\s*\}\}/);
    if (varsRef) return `[${varsRef[1]}]`;
    const triggerRef = raw.match(/\{\{\s*trigger\.([\w.]+)\s*\}\}/);
    if (triggerRef) return `[${triggerRef[1]}]`;
    return raw;
  });
}

export const LibraryTemplatesContext = createContext<MessageTemplate[] | null>(null);

export function useApprovedTemplates() {
  const { accountId } = useAuth();
  const libraryTemplates = useContext(LibraryTemplatesContext);
  const [templates, setTemplates] = useState<MessageTemplate[]>([]);
  const [loading, setLoading] = useState(true);
  const [reloadToken, setReloadToken] = useState(0);

  const reload = useCallback(() => {
    setReloadToken((n) => n + 1);
  }, []);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      if (libraryTemplates !== null) return;
      if (!accountId) {
        setTemplates([]);
        setLoading(false);
        return;
      }
      setLoading(true);
      const supabase = createClient();
      const { data, error } = await supabase
        .from("message_templates")
        .select("*")
        .not('name', 'ilike', 'auto\\_generated\\_%')
        .eq("account_id", accountId)
        .eq("status", "APPROVED")
        .order("name");

      if (cancelled) return;
      if (error) {
        console.error("Failed to load templates:", error);
        setTemplates([]);
      } else {
        setTemplates((data as MessageTemplate[]) ?? []);
      }
      setLoading(false);
    })();
    return () => {
      cancelled = true;
    };
  }, [reloadToken, accountId, libraryTemplates]);

  return { templates: libraryTemplates ?? templates, loading: libraryTemplates === null && loading, reload };
}

export function SendTemplateFields({
  flowLayout = false,
  additionalFields,
  headerSlot,
  allowQuickReplies = true,
  creationPurpose = "custom",
  paymentProvider,
  templateName,
  language,
  variables = {},
  buttons = [],
  nextNodeKey = "",
  allNodes = [],
  currentNodeKey = "",
  onChange,
  variableGroups = [],
  showFailIfMissingOption = false,
  failIfMissingVariables = false,
}: SendTemplateFieldsProps) {
  const failOnMissing = showFailIfMissingOption && failIfMissingVariables;
  const isLibrary = useContext(LibraryTemplatesContext) !== null;
  const { accountId } = useAuth();
  const { templates: approvedTemplates, loading, reload } = useApprovedTemplates();
  const templates = useMemo(
    () => allowQuickReplies
      ? approvedTemplates
      : approvedTemplates.filter((t) => quickReplyButtonsFromTemplate(t).length === 0),
    [approvedTemplates, allowQuickReplies],
  );
  const lang = language || "en_US";
  const [freshTemplate, setFreshTemplate] = useState<MessageTemplate | null>(null);
  const [syncing, setSyncing] = useState(false);

  const selectedTemplate = useMemo(() => {
    const fromList =
      templates.find(
        (t) => t.name === templateName && (t.language ?? "en_US") === lang,
      ) ?? null;
    if (
      freshTemplate &&
      freshTemplate.name === templateName &&
      (freshTemplate.language ?? "en_US") === lang
    ) {
      return freshTemplate;
    }
    return fromList;
  }, [templates, templateName, lang, freshTemplate]);

  useEffect(() => {
    if (isLibrary || !templateName || !accountId) {
      setFreshTemplate(null);
      return;
    }
    let cancelled = false;
    void (async () => {
      const supabase = createClient();
      const { data: rows } = await supabase
        .from("message_templates")
        .select("*")
        .eq("account_id", accountId)
        .eq("name", templateName)
        .eq("status", "APPROVED");
      const data =
        (rows as MessageTemplate[] | null)?.find(
          (t) => (t.language ?? "en_US") === lang,
        ) ?? null;
      if (!cancelled) {
        setFreshTemplate(data);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [templateName, lang, accountId, isLibrary]);

  const placeholders = useMemo(
    () => (selectedTemplate ? bodyPlaceholders(selectedTemplate.body_text) : []),
    [selectedTemplate],
  );

  const mediaHeaderType = isMediaHeaderType(selectedTemplate?.header_type)
    ? selectedTemplate!.header_type
    : null;

  // Seed header media for IMAGE/VIDEO/DOCUMENT templates. Prefer the
  // Shopify product image token when available; otherwise reuse the
  // template sample URL (same idea as broadcast personalization).
  const seededHeaderRef = useRef<string | null>(null);
  useEffect(() => {
    if (!selectedTemplate || !mediaHeaderType) return;
    const seedKey = `${currentNodeKey}:${selectedTemplate.id}`;
    // Marked only once a value is present, so a concurrent update cannot drop the seed.
    if (variables.header_media?.trim()) {
      seededHeaderRef.current = seedKey;
      return;
    }
    if (seededHeaderRef.current === seedKey) return;

    const hasProductImage = variableGroups.some((g) =>
      g.options.some((o) => o.token.includes("vars.product_image")),
    );
    const seed = hasProductImage
      ? "{{ vars.product_image }}"
      : selectedTemplate.header_media_url?.trim() || "";
    if (!seed) return;

    onChange({
      template_name: templateName,
      language: lang,
      variables: { ...variables, header_media: seed },
      buttons,
      next_node_key: nextNodeKey,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mediaHeaderType, selectedTemplate?.id, variableGroups, variables.header_media]);

  const urlSuffixButtons = useMemo(
    () => urlButtonsNeedingSuffix(selectedTemplate),
    [selectedTemplate],
  );

  // Each CTA carries its own purpose; never seed all buttons from one trigger URL.
  useEffect(() => {
    if (!selectedTemplate || urlSuffixButtons.length === 0) return;
    const next = seedCtaMappings(normalizeTemplateButtons(selectedTemplate.buttons), variables);
    if (Object.keys(next).every(key => next[key] === variables[key])) return;
    onChange({
      template_name: templateName,
      language: lang,
      variables: next,
      buttons,
      next_node_key: nextNodeKey,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedTemplate?.id, urlSuffixButtons, variableGroups]);

  const buttonBranches = useMemo(
    () =>
      selectedTemplate
        ? syncTemplateButtonConfig(buttons, selectedTemplate)
        : buttons,
    [selectedTemplate, buttons],
  );

  const quickReplies = useMemo(
    () =>
      selectedTemplate
        ? quickReplyButtonsFromTemplate(selectedTemplate)
        : buttonBranches.map((b) => ({ reply_id: b.reply_id, title: b.title })),
    [selectedTemplate, buttonBranches],
  );

  const hasQuickReplies = quickReplies.length > 0;
  const otherButtons = useMemo(
    () =>
      selectedTemplate
        ? normalizeTemplateButtons(selectedTemplate.buttons).filter(
            (b) => b.type !== "QUICK_REPLY",
          )
        : [],
    [selectedTemplate],
  );

  useEffect(() => {
    if (!selectedTemplate) return;
    const synced = syncTemplateButtonConfig(buttons, selectedTemplate);
    if (configQuickReplyIdsKey(buttons) === configQuickReplyIdsKey(synced)) {
      return;
    }
    onChange({
      template_name: templateName,
      language: lang,
      variables,
      buttons: synced,
      next_node_key: nextNodeKey,
    });
  }, [selectedTemplate, templateName, lang, variables, nextNodeKey, buttons]);

  const syncTemplatesFromMeta = async () => {
    setSyncing(true);
    try {
      const res = await fetch("/api/whatsapp/templates/sync", { method: "POST" });
      const body = (await res.json()) as { error?: string; updated?: number; inserted?: number };
      if (!res.ok) {
        throw new Error(body.error ?? "Sync failed");
      }
      reload();
      if (templateName) {
        const supabase = createClient();
        const { data: rows } = await supabase
          .from("message_templates")
          .select("*")
          .eq("account_id", accountId)
          .eq("name", templateName)
          .eq("status", "APPROVED");
        const data =
          (rows as MessageTemplate[] | null)?.find(
            (t) => (t.language ?? "en_US") === lang,
          ) ?? null;
        setFreshTemplate(data);
        if (data) {
          const synced = syncTemplateButtonConfig(buttons, data);
          onChange({
            template_name: templateName,
            language: lang,
            variables,
            buttons: synced,
            next_node_key: nextNodeKey,
          });
        }
      }
      toast.success("Templates synced from Meta");
    } catch (err) {
      console.error("Template sync failed:", err);
      toast.error(err instanceof Error ? err.message : "Template sync failed");
    } finally {
      setSyncing(false);
    }
  };

  const hasVariableFields =
    placeholders.length > 0 ||
    !!mediaHeaderType ||
    urlSuffixButtons.length > 0 ||
    (selectedTemplate?.header_type === "text" &&
      !!selectedTemplate.header_content &&
      extractVariableIndices(selectedTemplate.header_content).length > 0);

  const currentValue = templateName
    ? toTemplateOptionValue(templateName, lang)
    : "";
  const hasMatch = templates.some(
    (t) =>
      toTemplateOptionValue(t.name, t.language ?? "en_US") === currentValue,
  );

  // The popup title must stay visible in the loading and empty states too.
  const withHeader = (content: import("react").ReactNode) =>
    headerSlot ? <>{headerSlot}<div className="p-5">{content}</div></> : content;

  if (loading) {
    return withHeader(
      <div className="flex items-center gap-2 py-4 text-xs text-muted-foreground">
        <Loader2 className="h-4 w-4 animate-spin" />
        Loading templates…
      </div>
    );
  }

  const createTemplateLink = isLibrary
    ? <a href="/admin/templates" target="_blank" rel="noopener noreferrer" className="text-xs text-primary underline">Manage template library</a>
    : <a href={`/settings?tab=templates&templatePurpose=${creationPurpose}`} target="_blank" rel="noopener noreferrer" className="text-xs text-primary underline">Create {creationPurpose === "custom" ? "a" : creationPurpose.replace('_', ' ')} template</a>;

  if (templates.length === 0) {
    if (!allowQuickReplies) {
      return withHeader(
        <div className="space-y-2">{createTemplateLink}<p className="text-xs text-muted-foreground">
          {isLibrary ? "No compatible library templates found. Add a payment template without quick-reply buttons to the template library." : "No compatible approved templates found. Create a payment template without quick-reply buttons in Settings → Templates, then sync templates."}
        </p></div>
      );
    }
    return withHeader(
      <div className="space-y-3">
        {createTemplateLink}
        <p className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
          {isLibrary ? "No templates found in the template library." : "No approved templates found. Sync templates from Settings → Templates after approving them in Meta."}
        </p>
        <div>
          <label className="mb-1 block text-xs text-muted-foreground">
            Template name
          </label>
          <Input
            value={templateName}
            onChange={(e) =>
              onChange({ template_name: e.target.value, language: lang, variables })
            }
            placeholder="template_name"
            className="bg-muted"
          />
        </div>
        <div>
          <label className="mb-1 block text-xs text-muted-foreground">Language</label>
          <Input
            value={lang}
            onChange={(e) =>
              onChange({
                template_name: templateName,
                language: e.target.value,
                variables,
              })
            }
            placeholder="en_US"
            className="bg-muted"
          />
        </div>
      </div>
    );
  }

  const setVariable = (field: string, next: string) =>
    onChange({
      template_name: templateName,
      language: lang,
      variables: { ...variables, [field]: next },
    });
  const labels = variableLabels(variableGroups);

  const preview = selectedTemplate ? (
          <div className={flowLayout ? undefined : "rounded-md border border-border bg-muted/30 p-3"}>
            <div className="mb-3 flex flex-wrap items-center gap-2">
              <p className="text-xs font-medium text-foreground">Preview</p>
              <Badge
                variant="outline"
                className="border-primary/30 text-[10px] text-primary"
              >
                {selectedTemplate.category}
              </Badge>
              <span className="text-[10px] text-muted-foreground">
                With sample values
              </span>
            </div>
            <TemplateMobilePreview
              bodyText={sampleTemplateBody(selectedTemplate.body_text, variables, labels)}
              headerType={selectedTemplate.header_type}
              headerContent={
                selectedTemplate.header_type === "text" &&
                selectedTemplate.header_content
                  ? selectedTemplate.header_content.replace(
                      /\{\{(\d+)\}\}/g,
                      (_, n) => variables[`header_${n}`]?.trim() || `{{${n}}}`,
                    )
                  : null
              }
              headerMediaUrl={
                isMediaHeaderType(selectedTemplate.header_type)
                  ? variables.header_media?.match(/^\{\{\s*vars\.[\w.]+\s*\}\}$/)
                    ? selectedTemplate.header_media_url ?? null
                    : variables.header_media?.trim() ||
                      selectedTemplate.header_media_url ||
                      null
                  : null
              }
              footerText={selectedTemplate.footer_text}
              buttons={normalizeTemplateButtons(selectedTemplate.buttons)}
            />
            {!hasQuickReplies && otherButtons.length > 0 && (
              <p className="mt-3 text-[10px] text-muted-foreground">
                Only quick-reply buttons can branch the flow.
                {!isLibrary && " Re-sync templates in Settings → Templates if quick replies are missing."}
              </p>
            )}
            {!hasQuickReplies &&
              otherButtons.length === 0 &&
              selectedTemplate &&
              !normalizeTemplateButtons(selectedTemplate.buttons).length && (
                <div className="mt-3 space-y-2">
                  <p className="text-[10px] text-muted-foreground">
                    {allowQuickReplies
                      ? 'This template has no quick-reply buttons, so the flow continues after sending. Select a template with quick replies if you need reply branches.'
                      : 'Payment confirmation comes from Razorpay. Use a payment URL button or map a body variable to the payment link.'}
                  </p>
                  {!isLibrary && <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="h-7 text-xs"
                    disabled={syncing}
                    onClick={() => void syncTemplatesFromMeta()}
                  >
                    {syncing ? (
                      <Loader2 className="mr-1.5 h-3 w-3 animate-spin" />
                    ) : (
                      <RefreshCw className="mr-1.5 h-3 w-3" />
                    )}
                    Sync templates from Meta
                  </Button>}
                </div>
              )}
          </div>
  ) : null;

  return (
    <OptionalFallbacksContext.Provider value={failOnMissing}>
    <div className={cn("@container min-w-0", flowLayout ? "grid h-full min-h-0 min-w-[720px] grid-cols-[minmax(0,3fr)_minmax(0,2fr)]" : "space-y-3")}>
      <div className={flowLayout ? "flex min-h-0 min-w-0 flex-col" : "contents"}>
      {flowLayout && headerSlot}
      <div className={flowLayout ? "min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain p-5" : "space-y-3"}>
      {createTemplateLink}
      <div>
        <label className="mb-1 block text-xs text-muted-foreground">Template</label>
        <TemplateSelectPicker
          templates={templates}
          value={currentValue}
          orphanLabel={
            currentValue && !hasMatch ? { name: templateName, lang } : undefined
          }
          onValueChange={(v) => {
            if (!v) return;
            const { name, lang: nextLang } = fromTemplateOptionValue(v);
            const tpl = templates.find(
              (t) => t.name === name && (t.language ?? "en_US") === nextLang,
            );
            onChange({
              template_name: name,
              language: nextLang,
              variables: tpl ? seedCtaMappings(normalizeTemplateButtons(tpl.buttons), {}) : {},
              buttons: tpl ? syncTemplateButtonConfig(buttons, tpl) : [],
              next_node_key: nextNodeKey,
            });
          }}
        />
      </div>

      {selectedTemplate && (
        <>
          {paymentProvider && (() => {
            const issue = paymentTemplateError(selectedTemplate.buttons, variables, paymentOrigins(paymentProvider));
            return issue ? <p role="alert" className="text-destructive rounded border border-destructive/30 p-3 text-xs">{issue}</p> : null;
          })()}
          {!flowLayout && preview}

          {showFailIfMissingOption && hasVariableFields && (
            <label className="flex items-start gap-2 rounded-md border border-border bg-muted/30 px-3 py-2">
              <Switch
                checked={failOnMissing}
                onCheckedChange={(checked) =>
                  onChange({
                    template_name: templateName,
                    language: lang,
                    variables,
                    buttons,
                    next_node_key: nextNodeKey,
                    fail_if_missing_variables: checked,
                  })
                }
              />
              <span className="space-y-0.5">
                <span className="block text-xs font-medium text-foreground">
                  Fail message if a variable is missing
                </span>
                <span className="block text-[10px] text-muted-foreground">
                  The template is not sent when a mapped variable is empty
                  and has no fallback. Fallbacks become optional.
                </span>
              </span>
            </label>
          )}
          {normalizeTemplateButtons(selectedTemplate.buttons).map((button, index) =>
            button.type === "COPY_CODE" ? (
              <div key={`copy_code_${index}`} className="space-y-1">
                <label htmlFor={`copy-code-${index}`} className="text-xs font-medium text-foreground">
                  Discount code for “{button.text}”
                </label>
                <Input
                  id={`copy-code-${index}`}
                  value={variables[`button_${index}`] ?? ""}
                  onChange={(event) =>
                    onChange({
                      template_name: templateName,
                      language: lang,
                      variables: { ...variables, [`button_${index}`]: event.target.value },
                    })
                  }
                  placeholder={button.example || "Enter a discount code"}
                />
                <p className="text-[10px] text-muted-foreground">
                  Leave blank to use the code saved in the template.
                </p>
              </div>
            ) : null,
          )}
          {placeholders.map((key) => {
            const context = placeholderContext(selectedTemplate.body_text, key);
            return (
              <FieldCard key={key} title={`Variable ${key}`} aside={context && `“${context}”`}>
                <VariableValueField
                  ariaLabel={`variable ${key}`}
                  value={variables[key] ?? ""}
                  onChange={(next) => setVariable(key, next)}
                  groups={variableGroups}
                />
                {usesLinkSuffix(variables[key] ?? "") && (
                  <p role="alert" className="text-[11px] text-amber-600 dark:text-amber-400">
                    This is a link ending meant for a button. Customers would see a
                    piece of a link in the message text.
                  </p>
                )}
              </FieldCard>
            );
          })}

          {mediaHeaderType && (
            <HeaderMediaField
              mediaHeaderType={mediaHeaderType}
              value={variables.header_media ?? ""}
              groups={variableGroups}
              onChange={(header_media) => setVariable("header_media", header_media)}
            />
          )}

          {selectedTemplate.header_type === "text" &&
            selectedTemplate.header_content &&
            extractVariableIndices(selectedTemplate.header_content).length > 0 && (
              <FieldCard title="Header variable" aside={`“${selectedTemplate.header_content}”`}>
                <VariableValueField
                  ariaLabel="header variable"
                  value={variables.header_1 ?? ""}
                  onChange={(next) => setVariable("header_1", next)}
                  groups={variableGroups}
                />
              </FieldCard>
            )}

          {urlSuffixButtons.map((slot) => {
            const button = normalizeTemplateButtons(selectedTemplate.buttons)[slot.index];
            const purpose = button ? buttonCtaPurpose(button) : "custom";
            return (
              <FieldCard key={`button_${slot.index}`} title={`“${slot.text}” button`} aside="Link ending">
                <VariableValueField
                  ariaLabel={`${slot.text} button link ending`}
                  value={variables[`button_${slot.index}`] ?? ""}
                  onChange={(next) => setVariable(`button_${slot.index}`, next)}
                  groups={variableGroups}
                  placeholder={purpose === "custom" ? "Choose a link variable" : CTA_VARIABLES[purpose]}
                />
              </FieldCard>
            );
          })}

          {hasQuickReplies && allNodes.length > 0 && (
            <div className="space-y-2">
              <p className="text-[11px] text-muted-foreground">
                Wire each quick-reply button to a different next step (drag from
                the canvas handles too).
              </p>
              {buttonBranches.map((b, i) => (
                <NextNodeRow
                  key={b.reply_id}
                  value={b.next_node_key ?? ""}
                  allNodes={allNodes}
                  currentKey={currentNodeKey}
                  onChange={(v) =>
                    onChange({
                      template_name: templateName,
                      language: lang,
                      variables,
                      buttons: buttonBranches.map((btn, j) =>
                        j === i ? { ...btn, next_node_key: v } : btn,
                      ),
                      next_node_key: nextNodeKey,
                    })
                  }
                  label={`“${b.title}” →`}
                />
              ))}
            </div>
          )}

          {hasQuickReplies && allNodes.length > 0 && (
            <NextNodeRow
              value={nextNodeKey}
              allNodes={allNodes}
              currentKey={currentNodeKey}
              onChange={(v) =>
                onChange({
                  template_name: templateName,
                  language: lang,
                  variables,
                  buttons,
                  next_node_key: v,
                })
              }
              label="Next step →"
            />
          )}
          {hasQuickReplies && (
            <p className="text-[10px] text-muted-foreground">
              Next step is optional when this template has quick-reply buttons.
              Connect it only if you need a path when the template sends without
              waiting for a tap.
            </p>
          )}
        </>
      )}
      {additionalFields}
      </div>
      </div>
      {flowLayout && (
        <>
          <aside aria-label="Template preview" className="min-h-0 overflow-y-auto overscroll-contain border-l border-border bg-muted/30 p-3">
            {preview ?? <p className="text-xs text-muted-foreground">Select a template to preview it.</p>}
          </aside>
        </>
      )}
    </div>
    </OptionalFallbacksContext.Provider>
  );
}
