'use client';

import { createContext, useContext, useId, type ComponentType } from 'react';
import { Input } from '@/components/ui/input';
import {
  setVariableFallback,
  variableFallbacks,
} from '@/lib/flows/variable-fallback';

/** True when the surrounding form fails the send on a missing value, so fallbacks are optional. */
export const OptionalFallbacksContext = createContext(false);

export interface FallbackInputProps {
  id: string;
  fallback: string;
  invalid: boolean;
  onChange: (fallback: string) => void;
}

export function VariableFallbackFields({
  value,
  onChange,
  FallbackInput,
  invalidMessage = 'Enter fallback text to use when this variable is empty.',
  isValidFallback,
  label,
}: {
  value: string;
  onChange: (value: string) => void;
  /** Replaces the text box, e.g. with an image upload for media headers.
   *  Rendered as a component (not called) so its hooks stay its own. */
  FallbackInput?: ComponentType<FallbackInputProps>;
  invalidMessage?: string;
  /** Extra check, e.g. an uploaded image's URL for media headers. */
  isValidFallback?: (fallback: string) => boolean;
  /** Replaces the default "Fallback for <key>" wording. */
  label?: (key: string, count: number) => string;
}) {
  const id = useId();
  const optional = useContext(OptionalFallbacksContext);
  const items = variableFallbacks(value);
  return items.map(({ key, fallback }, index) => {
    const empty = !fallback.trim();
    const invalid = empty
      ? !optional
      : fallback.includes('{{') ||
        (isValidFallback ? !isValidFallback(fallback) : false);
    const fieldId = `${id}-${index}`;
    const setFallback = (next: string) =>
      onChange(setVariableFallback(value, key, next));
    return (
      <div key={key} className="min-w-0 space-y-1">
        <label
          htmlFor={fieldId}
          className="text-muted-foreground block text-xs"
        >
          {label ? label(key, items.length) : `Fallback for ${key}`}{' '}
          {optional ? (
            <span className="text-[10px]">(optional)</span>
          ) : (
            <span className="text-destructive">*</span>
          )}
        </label>
        {FallbackInput ? (
          <FallbackInput
            id={fieldId}
            fallback={fallback}
            invalid={invalid}
            onChange={setFallback}
          />
        ) : (
          <Input
            id={fieldId}
            value={fallback}
            required={!optional}
            aria-invalid={invalid}
            aria-describedby={invalid ? `${fieldId}-error` : undefined}
            placeholder={
              optional ? 'Empty: message fails' : 'Value when empty (required)'
            }
            onChange={(event) => setFallback(event.target.value)}
            className="bg-muted text-xs"
          />
        )}
        {invalid && (
          <p id={`${fieldId}-error`} className="text-destructive text-[10px]">
            {invalidMessage}
          </p>
        )}
      </div>
    );
  });
}
