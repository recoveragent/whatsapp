"use client";

import { useMemo } from "react";
import { Loader2, RefreshCw } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useApprovedTemplates } from "@/components/shared/send-template-fields";
import { quickReplyButtonsFromTemplate } from "@/lib/flows/template-buttons";
import {
  buttonRoutesFromConfig,
  parseTemplateResponseConfig,
} from "@/lib/flows/template-response-trigger";

interface TemplateOption {
  name: string;
  language?: string;
  buttons: string[];
}

/**
 * Trigger fields for `template_response`: pick an approved template that has
 * quick-reply buttons, then which buttons start this flow (none = any).
 */
export function TemplateResponseTriggerPanel({
  config,
  onChange,
}: {
  config: Record<string, unknown>;
  onChange: (config: Record<string, unknown>) => void;
}) {
  const { templates, loading, reload } = useApprovedTemplates();
  const cfg = parseTemplateResponseConfig(config);

  // One option per template name (Meta keeps a row per language); buttons
  // are the union so a label that only exists in one language still shows.
  const options = useMemo<TemplateOption[]>(() => {
    const byName = new Map<string, TemplateOption>();
    for (const t of templates) {
      const buttons = quickReplyButtonsFromTemplate(t).map((b) => b.title);
      if (buttons.length === 0) continue;
      const prev = byName.get(t.name);
      if (prev) {
        for (const b of buttons) if (!prev.buttons.includes(b)) prev.buttons.push(b);
      } else {
        byName.set(t.name, { name: t.name, language: t.language, buttons });
      }
    }
    return [...byName.values()];
  }, [templates]);

  const selected = options.find((o) => o.name === cfg.template_name) ?? null;
  // Keep buttons saved on the flow visible even if the template changed.
  const buttonChoices = [
    ...(selected?.buttons ?? []),
    ...cfg.buttons.filter((b) => !selected?.buttons.includes(b)),
  ];

  function toggleButton(label: string, on: boolean) {
    const buttons = on
      ? [...cfg.buttons, label]
      : cfg.buttons.filter((b) => b !== label);
    // An unticked button loses its branch on the canvas.
    const routes = { ...buttonRoutesFromConfig(config) };
    if (!on) delete routes[label];
    onChange({ ...config, ...cfg, buttons, button_routes: routes });
  }

  return (
    <div className="md:col-span-2 space-y-3">
      <div>
        <div className="mb-1 flex items-center justify-between">
          <label className="block text-xs text-muted-foreground">Template</label>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-6 px-1.5 text-[11px]"
            onClick={reload}
            disabled={loading}
          >
            {loading ? (
              <Loader2 className="size-3 animate-spin" />
            ) : (
              <RefreshCw className="size-3" />
            )}
            Reload
          </Button>
        </div>
        <Select
          value={cfg.template_name || undefined}
          onValueChange={(name) => {
            const opt = options.find((o) => o.name === name);
            onChange({
              ...config,
              template_name: String(name ?? ""),
              template_language: opt?.language,
              buttons: [],
              button_routes: {},
            });
          }}
        >
          <SelectTrigger className="w-full bg-muted" aria-label="Template">
            <SelectValue
              placeholder={
                loading ? "Loading templates…" : "Pick a template with quick replies"
              }
            />
          </SelectTrigger>
          <SelectContent>
            {cfg.template_name && !selected ? (
              <SelectItem value={cfg.template_name}>{cfg.template_name}</SelectItem>
            ) : null}
            {options.map((o) => (
              <SelectItem key={o.name} value={o.name}>
                {o.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        {!loading && options.length === 0 ? (
          <p className="mt-1 text-[11px] text-muted-foreground">
            No approved templates with quick-reply buttons. Create or sync one in
            Settings → Templates.
          </p>
        ) : null}
      </div>

      {cfg.template_name ? (
        <div>
          <label className="mb-1 block text-xs text-muted-foreground">
            Start this flow when they tap
          </label>
          {buttonChoices.length === 0 ? (
            <p className="text-[11px] text-muted-foreground">
              This template has no quick-reply buttons.
            </p>
          ) : (
            <div className="space-y-1.5 rounded-md border border-border bg-muted/40 px-3 py-2">
              {buttonChoices.map((label) => (
                <label
                  key={label}
                  className="flex cursor-pointer items-center gap-2 text-sm"
                >
                  <Checkbox
                    checked={cfg.buttons.includes(label)}
                    onCheckedChange={(v) => toggleButton(label, v === true)}
                  />
                  <span>{label}</span>
                </label>
              ))}
            </div>
          )}
          <p className="mt-1 text-[10px] text-muted-foreground">
            {cfg.buttons.length === 0
              ? "No button selected — any quick-reply button on this template starts the flow."
              : "Only the selected buttons start this flow. Each one gets its own output on the trigger — connect it to that button's reply."}{" "}
            Works wherever the template was sent from: broadcasts, automations,
            flows or the inbox. Takes priority over keyword flows with the same
            text.
          </p>
        </div>
      ) : null}
    </div>
  );
}
