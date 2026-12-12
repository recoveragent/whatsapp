'use client';

import { useState, type ComponentType, type ReactNode } from 'react';
import { ChevronDown, X } from 'lucide-react';

import {
  VariableFallbackFields,
  type FallbackInputProps,
} from '@/components/shared/variable-fallback-fields';
import { TemplateVariablePicker } from '@/components/shared/template-variable-picker';
import { Button } from '@/components/ui/button';
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@/components/ui/popover';
import {
  singleVariableKey,
  variableLabel,
  variableLabels,
} from '@/lib/flows/template-field-display';
import type { TemplateVariableGroup } from '@/lib/flows/template-variables';
import {
  preserveVariableFallbacks,
  withoutVariableFallbacks,
} from '@/lib/flows/variable-fallback';

export function FieldCard({
  title,
  aside,
  children,
}: {
  title: ReactNode;
  aside?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="border-border bg-card min-w-0 space-y-2 rounded-xl border p-3">
      <div className="flex min-w-0 items-baseline justify-between gap-3">
        <h4 className="text-foreground shrink-0 text-xs font-medium">{title}</h4>
        {aside && (
          <span className="text-muted-foreground min-w-0 truncate text-xs">
            {aside}
          </span>
        )}
      </div>
      {children}
    </section>
  );
}

/**
 * One mapped value: a single variable shows as a named chip, anything else as
 * editable text. The fallback sits underneath.
 */
export function VariableValueField({
  ariaLabel,
  value,
  onChange,
  groups,
  placeholder = 'Type text or choose a variable',
  FallbackInput,
  invalidMessage,
  isValidFallback,
  fallbackLabel = 'If empty, use',
}: {
  ariaLabel: string;
  value: string;
  onChange: (value: string) => void;
  groups: TemplateVariableGroup[];
  placeholder?: string;
  FallbackInput?: ComponentType<FallbackInputProps>;
  invalidMessage?: string;
  isValidFallback?: (fallback: string) => boolean;
  fallbackLabel?: string;
}) {
  const [open, setOpen] = useState(false);
  const labels = variableLabels(groups);
  const key = singleVariableKey(value);
  const text = withoutVariableFallbacks(value);

  const picker = groups.length > 0 && (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={<Button type="button" variant="ghost" size="sm" />}
        aria-label={`Choose a variable for ${ariaLabel}`}
      >
        {key ? 'Change' : 'Variables'}
        <ChevronDown className="h-3.5 w-3.5" />
      </PopoverTrigger>
      <PopoverContent align="end" className="w-80 p-0">
        <TemplateVariablePicker
          compact
          groups={groups}
          onInsert={(token) => {
            onChange(token);
            setOpen(false);
          }}
        />
      </PopoverContent>
    </Popover>
  );

  return (
    <div className="min-w-0 space-y-2">
      <div className="border-input bg-muted flex min-h-9 min-w-0 items-center gap-1 rounded-lg border py-0.5 pr-0.5 pl-2">
        {key ? (
          <span className="flex min-w-0 flex-1 items-center">
            <span
              className="bg-primary/10 text-primary flex min-w-0 items-center gap-1 rounded-md py-0.5 pr-1 pl-2 text-xs"
              title={text}
            >
              <span className="truncate">{variableLabel(key, labels)}</span>
              <button
                type="button"
                onClick={() => onChange('')}
                aria-label={`Remove variable from ${ariaLabel}`}
                className="hover:bg-primary/15 rounded p-0.5"
              >
                <X className="h-3 w-3" />
              </button>
            </span>
          </span>
        ) : (
          <textarea
            rows={text.length > 40 ? 2 : 1}
            value={text}
            aria-label={ariaLabel}
            placeholder={placeholder}
            onChange={(event) =>
              onChange(preserveVariableFallbacks(event.target.value, value))
            }
            className="text-foreground placeholder:text-muted-foreground min-w-0 flex-1 resize-none bg-transparent py-1 text-xs break-all outline-none"
          />
        )}
        {picker}
      </div>
      <VariableFallbackFields
        value={value}
        onChange={onChange}
        label={(name, count) =>
          count > 1
            ? `If ${variableLabel(name, labels)} is empty, use`
            : fallbackLabel
        }
        FallbackInput={FallbackInput}
        invalidMessage={invalidMessage}
        isValidFallback={isValidFallback}
      />
    </div>
  );
}
