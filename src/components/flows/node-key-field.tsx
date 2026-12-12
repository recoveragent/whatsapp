"use client";

import { useEffect, useState } from "react";

import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { slugify } from "./shared";

interface NodeKeyFieldProps {
  nodeKey: string;
  /** Returns the committed key on success, or null when rename is rejected. */
  onRename: (newKey: string) => string | null;
  className?: string;
  /** Label beside a shorter input, for tight headers. */
  inline?: boolean;
}

export function NodeKeyField({
  nodeKey,
  onRename,
  className,
  inline = false,
}: NodeKeyFieldProps) {
  const [draft, setDraft] = useState(nodeKey);

  useEffect(() => {
    setDraft(nodeKey);
  }, [nodeKey]);

  const commit = () => {
    const cleaned = slugify(draft, nodeKey);
    if (cleaned === nodeKey) {
      setDraft(nodeKey);
      return;
    }
    const result = onRename(cleaned);
    setDraft(result ?? nodeKey);
  };

  return (
    <div className={cn(inline && "flex items-center gap-2", className)}>
      <label
        className={cn(
          "text-muted-foreground text-xs",
          inline ? "shrink-0" : "mb-1 block",
        )}
      >
        Node name
      </label>
      <Input
        aria-label="Node name"
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            (e.target as HTMLInputElement).blur();
          }
          if (e.key === "Escape") {
            setDraft(nodeKey);
            (e.target as HTMLInputElement).blur();
          }
        }}
        className={cn("bg-muted font-mono text-xs", inline && "h-8")}
      />
    </div>
  );
}
