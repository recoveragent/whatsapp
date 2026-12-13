"use client";

import { useEffect, useState } from "react";
import { useParams, useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { FlowCanvas } from "@/components/flows/flow-canvas";
import { FlowEditorProvider, useFlowEditor } from "@/components/flows/flow-editor-state";
import type { FlowSnapshot } from "@/lib/flows/clone-flow-snapshot";
import type { FlowRow, FlowNodeRow } from "@/lib/flows/types";
import { LibraryTemplatesContext } from "@/components/shared/send-template-fields";
import type { AdminTemplatePreset } from "@/lib/whatsapp/admin-template-presets";
import type { MessageTemplate } from "@/types";

function Toolbar() {
  const router = useRouter();
  const { state, setState, save, saving, dirty } = useFlowEditor();
  return <div className="flex flex-wrap items-center gap-3 p-4">
    <Button variant="ghost" onClick={() => router.push("/admin/flows")}>Back</Button>
    <input aria-label="Global flow name" className="rounded border bg-background px-3 py-2 text-foreground" value={state.name} onChange={e => setState(s => ({ ...s, name: e.target.value }))} />
    <input aria-label="Global flow description" placeholder="Description" className="min-w-48 flex-1 rounded border bg-background px-3 py-2 text-foreground" value={state.description} onChange={e => setState(s => ({ ...s, description: e.target.value }))} />
    {dirty && <span className="text-sm text-muted-foreground">Unsaved changes</span>}
    <Button disabled={saving} onClick={() => void save()}>Save</Button>
  </div>;
}

export default function GlobalFlowEditor() {
  const { slug } = useParams<{ slug: string }>();
  const [snapshot, setSnapshot] = useState<FlowSnapshot | null>(null);
  const [templates, setTemplates] = useState<MessageTemplate[] | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let cancelled = false;
    fetch(`/api/admin/flows/presets/${encodeURIComponent(slug)}`)
      .then(async res => { if (!res.ok) throw new Error("Could not load global flow"); return res.json(); })
      .then(data => { if (!cancelled) setSnapshot(data.snapshot); })
      .catch(err => { if (!cancelled) setError(err.message); });
    return () => { cancelled = true; };
  }, [slug]);
  useEffect(() => {
    let cancelled = false;
    fetch("/api/admin/templates")
      .then(async res => { if (!res.ok) throw new Error("Could not load template library"); return res.json(); })
      .then((data: { presets: AdminTemplatePreset[] }) => {
        if (!cancelled) setTemplates(data.presets.map(preset => ({
          id: preset.slug,
          user_id: "",
          created_at: "",
          name: preset.name,
          category: preset.category,
          language: preset.language,
          header_type: preset.header_format === "none" ? undefined : preset.header_format,
          header_content: preset.header_content,
          header_media_url: preset.header_media_url,
          body_text: preset.body_text,
          footer_text: preset.footer_text,
          buttons: preset.buttons,
          sample_values: { body: preset.body_samples, header: preset.header_sample ? [preset.header_sample] : [] },
        })));
      })
      .catch(err => { if (!cancelled) setError(err.message); });
    return () => { cancelled = true; };
  }, []);
  if (error) return <p className="p-6">{error}</p>;
  if (!snapshot || !templates) return <p className="p-6">Loading global flow…</p>;
  const flow = { ...snapshot, id: slug, status: "draft", execution_count: 0 } as unknown as FlowRow;
  const nodes = snapshot.nodes as FlowNodeRow[];
  return <LibraryTemplatesContext.Provider value={templates}><FlowEditorProvider initialFlow={flow} initialNodes={nodes} saveUrl={`/api/admin/flows/presets/${encodeURIComponent(slug)}`}>
    <div className="flex h-full min-h-0 flex-1 flex-col">
      <Toolbar />
      <div className="relative mx-4 min-h-[500px] flex-1 overflow-hidden rounded-xl border bg-card-2"><FlowCanvas /></div>
    </div>
  </FlowEditorProvider></LibraryTemplatesContext.Provider>;
}
