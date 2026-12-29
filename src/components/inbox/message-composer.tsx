'use client';

import { useState, useRef, useCallback, useEffect, KeyboardEvent } from 'react';
import {
  Send,
  CircleHelp,
  LayoutTemplate,
  Workflow,
  ShoppingBag,
  Paperclip,
  Image as ImageIcon,
  Video,
  FileText,
  Mic,
  Square,
  X,
  Loader2,
  Lock,
  StickyNote,
  UserPlus,
  Sparkles,
  MoreVertical,
  MessageSquareDashed,
  Zap,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Popover, PopoverTrigger, PopoverContent } from '@/components/ui/popover';
import { GatedButton } from '@/components/ui/gated-button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { useCan } from '@/hooks/use-can';
import { useAuth } from '@/hooks/use-auth';
import { cn } from '@/lib/utils';
import { toast } from 'sonner';
import {
  uploadAccountMedia,
  deleteAccountMedia,
  MEDIA_MAX_BYTES_BY_KIND,
} from '@/lib/storage/upload-media';
import {
  clearComposerDraft,
  loadComposerDraft,
  saveComposerDraft,
} from '@/lib/inbox/composer-drafts';
import { ReplyQuote } from './reply-quote';
import { useTranslations } from 'next-intl';
import {
  InteractiveBuilder,
  blankButtonsPayload,
} from '@/components/interactive/interactive-builder';
import { validateInteractivePayload } from '@/lib/whatsapp/interactive';
import type {
  ConversationPrivateNote,
  InteractiveMessagePayload,
  QuickReply,
} from '@/types';
import { QuickReplyPicker } from './quick-reply-picker';

/** Media content types an agent can send from the composer. */
export type ComposerMediaKind = 'image' | 'video' | 'document' | 'audio';

/** Supabase Storage bucket holding agent-sent chat attachments (migration 023). */
export const CHAT_MEDIA_BUCKET = 'chat-media';

/** Meta caps media captions at 1024 chars. Enforced here and in the send route. */
export const MEDIA_CAPTION_MAX = 1024;

/** Hard cap on a single voice recording so it can't blow the upload/
 *  transcode limits — auto-stops the recorder when reached. */
const MAX_RECORDING_SECONDS = 5 * 60;

export interface SendMediaPayload {
  kind: ComposerMediaKind;
  /** Public chat-media URL Meta fetches at send time. */
  mediaUrl: string;
  /** Storage object path — lets the caller GC the object if the send fails. */
  path: string;
  /** Optional caption (image/video/document only). */
  caption?: string;
  /** Original file name — surfaced to the recipient for documents. */
  filename?: string;
  replyToId?: string;
}

interface ReplyDraft {
  /** Internal UUID of the message being replied to — sent back through onSend. */
  id: string;
  authorLabel: string;
  preview: string;
}

// Mirrors the chat-media bucket's allowed_mime_types (migration 023) for
// the file picker so unsupported files are rejected before upload rather
// than failing with a confusing Storage error. Audio has no picker — it's
// captured via the recorder.
const PICKER_ACCEPT: Record<'image' | 'video' | 'document', string> = {
  image: 'image/png,image/jpeg,image/webp',
  video: 'video/mp4,video/3gpp',
  document:
    'application/pdf,application/msword,application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/vnd.ms-excel,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/vnd.ms-powerpoint,application/vnd.openxmlformats-officedocument.presentationml.presentation,text/plain',
};

const ACCEPTED_IMAGE_TYPES = new Set(
  PICKER_ACCEPT.image.split(',').map((type) => type.trim())
);

function isFileDrag(e: React.DragEvent): boolean {
  return Array.from(e.dataTransfer.types).includes('Files');
}

function pickAcceptedImageFile(files: Iterable<File>): File | null {
  for (const file of files) {
    if (ACCEPTED_IMAGE_TYPES.has(file.type)) return file;
  }
  return null;
}

function hasUnsupportedImageFile(files: Iterable<File>): boolean {
  for (const file of files) {
    if (
      file.type.startsWith('image/') &&
      !ACCEPTED_IMAGE_TYPES.has(file.type)
    ) {
      return true;
    }
  }
  return false;
}

function normalizePastedImageFile(raw: File, mimeType: string): File {
  const ext =
    mimeType === 'image/png'
      ? 'png'
      : mimeType === 'image/webp'
        ? 'webp'
        : 'jpg';
  if (raw.name && !/^image\.(png|jpe?g|webp)$/i.test(raw.name)) return raw;
  return new File([raw], `pasted-${Date.now()}.${ext}`, { type: mimeType });
}

interface MediaDraft {
  kind: ComposerMediaKind;
  mediaUrl: string;
  /** Storage path — used to GC the object if the draft is discarded. */
  path: string;
  filename: string;
  caption: string;
}

interface MessageComposerProps {
  conversationId: string;
  sessionExpired: boolean;
  directSendStatus?: 'unknown' | 'enabled' | 'unavailable';
  onSend: (
    text: string,
    replyToId?: string,
    category?: 'utility'
  ) => void | Promise<boolean | undefined>;
  onSendMedia: (payload: SendMediaPayload) => void;
  onSendInteractive: (
    payload: InteractiveMessagePayload,
    replyToId?: string
  ) => void;
  onOpenTemplates: () => void;
  onOpenFlows: () => void;
  onOpenProducts?: () => void;
  onSendCatalog?: () => void;
  showProductPicker?: boolean;
  onPrivateNoteSaved?: (note: ConversationPrivateNote) => void;
  replyTo?: ReplyDraft | null;
  onClearReply?: () => void;
  /** Fired when upload, draft, or recording is in progress in the composer. */
  onComposerPendingChange?: (pending: boolean) => void;
  /** Current assignee — null when unclaimed. */
  assignedAgentId?: string | null;
  currentUserId?: string | null;
  /** Display name of the assignee (when not me). */
  assigneeName?: string | null;
  /** Claim the chat for the current user so Reply unlocks. */
  onSelfAssign?: () => void | Promise<void>;
  selfAssigning?: boolean;
}

type ComposerMode = 'message' | 'note';

function formatDuration(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${m}:${s.toString().padStart(2, '0')}`;
}

/** Worker that encodes mic input to Ogg/Opus entirely in the browser
 *  (vendored from opus-recorder into /public). Recording client-side in a
 *  Meta-accepted format means no server ffmpeg / transcode step. */
const OPUS_ENCODER_PATH = '/opus/encoderWorker.min.js';

export function MessageComposer({
  conversationId,
  sessionExpired,
  directSendStatus = 'unknown',
  onSend,
  onSendMedia,
  onSendInteractive,
  onOpenTemplates,
  onOpenFlows,
  onOpenProducts,
  onSendCatalog,
  showProductPicker = false,
  onPrivateNoteSaved,
  replyTo,
  onClearReply,
  onComposerPendingChange,
  assignedAgentId = null,
  currentUserId = null,
  assigneeName = null,
  onSelfAssign,
  selfAssigning = false,
}: MessageComposerProps) {
  const t = useTranslations('Inbox.composer');
  const { isAiAgentsEnabled } = useAuth();

  const [text, setText] = useState('');
  const directSend = sessionExpired && directSendStatus === 'enabled';
  const [composerMode, setComposerMode] = useState<ComposerMode>('message');
  const [noteText, setNoteText] = useState('');
  const [savingNote, setSavingNote] = useState(false);
  const [sending, setSending] = useState(false);
  const [drafting, setDrafting] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const noteTextareaRef = useRef<HTMLTextAreaElement>(null);
  const textRef = useRef(text);
  textRef.current = text;
  const conversationIdRef = useRef(conversationId);
  const isFirstConversationEffect = useRef(true);

  // Interactive-message builder dialog + quick-reply picker.
  const [interactiveOpen, setInteractiveOpen] = useState(false);
  const [interactivePayload, setInteractivePayload] =
    useState<InteractiveMessagePayload>(blankButtonsPayload);
  const [savingQuickReply, setSavingQuickReply] = useState(false);
  const [quickReplyOpen, setQuickReplyOpen] = useState(false);
  const [slashDismissed, setSlashDismissed] = useState(false);
  const [slashItems, setSlashItems] = useState<QuickReply[]>([]);
  const [slashLoading, setSlashLoading] = useState(false);
  const [slashError, setSlashError] = useState(false);
  const [slashIndex, setSlashIndex] = useState(0);

  // Media attachment state. `draft` holds an uploaded-but-not-yet-sent
  // attachment; `busy` covers the upload/transcode window.
  const [draft, setDraft] = useState<MediaDraft | null>(null);
  const [busy, setBusy] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const dragDepthRef = useRef(0);
  const imageInputRef = useRef<HTMLInputElement>(null);
  const videoInputRef = useRef<HTMLInputElement>(null);
  const documentInputRef = useRef<HTMLInputElement>(null);
  // Mirror of `draft` for the unmount cleanup, which can't read render
  // state. Kept in sync below so navigating away with a staged-but-unsent
  // attachment GCs the orphaned object.
  const draftRef = useRef<MediaDraft | null>(null);
  useEffect(() => {
    draftRef.current = draft;
  }, [draft]);

  // Best-effort GC of a staged object the user never sent. Fire-and-forget.
  const removeStaged = useCallback((path: string | undefined) => {
    if (!path) return;
    void deleteAccountMedia(CHAT_MEDIA_BUCKET, path).catch(() => {});
  }, []);

  // Voice recording state. The recorder encodes Ogg/Opus in-browser
  // (opus-recorder) so there's no server-side transcode.
  const [recording, setRecording] = useState(false);
  const [recordSeconds, setRecordSeconds] = useState(0);
  const recorderRef = useRef<import('opus-recorder').default | null>(null);
  const cancelledRef = useRef(false);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  // Viewers (read-only role) can browse the inbox but never send.
  // For solo users this is always true — single-owner accounts pass
  // every capability — so the disabled branch is a no-op there.
  const canSend = useCan('send-messages');
  const readOnly = !canSend;
  const assignedToMe =
    !!currentUserId && !!assignedAgentId && assignedAgentId === currentUserId;
  const unassigned = !assignedAgentId;
  /** Reply (WhatsApp) requires claiming the chat; private notes do not. */
  const replyLocked = canSend && !assignedToMe;
  // Media (like free-form text) is only allowed inside the 24h window.
  const inputsDisabled =
    readOnly || sessionExpired || replyLocked || directSend;
  const canAttachImage = !inputsDisabled && !busy && !recording;
  const slashOpen =
    text.startsWith('/') &&
    !text.includes('\n') &&
    !slashDismissed &&
    !inputsDisabled &&
    !busy &&
    !draft &&
    !recording &&
    composerMode === 'message';
  const slashMatches = slashItems.filter((qr) =>
    qr.title
      .toLocaleLowerCase()
      .includes(text.slice(1).trim().toLocaleLowerCase())
  );

  useEffect(() => {
    if (!slashOpen) return;
    const controller = new AbortController();
    setSlashLoading(true);
    setSlashError(false);
    setSlashItems([]);
    void (async () => {
      try {
        const res = await fetch('/api/quick-replies', {
          cache: 'no-store',
          signal: controller.signal,
        });
        if (!res.ok) throw new Error('Quick replies unavailable');
        const data = await res.json();
        if (!controller.signal.aborted) setSlashItems(data.quick_replies ?? []);
      } catch {
        if (!controller.signal.aborted) setSlashError(true);
      } finally {
        if (!controller.signal.aborted) setSlashLoading(false);
      }
    })();
    return () => controller.abort();
  }, [slashOpen, conversationId]);

  useEffect(() => {
    onComposerPendingChange?.(busy || !!draft || recording);
  }, [busy, draft, recording, onComposerPendingChange]);

  const handleSaveNote = useCallback(async () => {
    const trimmed = noteText.trim();
    if (!trimmed || savingNote || readOnly) return;

    setSavingNote(true);
    try {
      const res = await fetch(
        `/api/inbox/conversations/${conversationId}/private-notes`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ note_text: trimmed }),
        }
      );
      const data = (await res.json()) as ConversationPrivateNote & {
        error?: string;
      };
      if (!res.ok) {
        toast.error(data.error ?? 'Could not save note');
        return;
      }
      onPrivateNoteSaved?.(data);
      setNoteText('');
      setComposerMode('message');
      if (noteTextareaRef.current) {
        noteTextareaRef.current.style.height = 'auto';
      }
      toast.success('Private note saved');
    } catch {
      toast.error('Could not save note');
    } finally {
      setSavingNote(false);
    }
  }, [noteText, savingNote, readOnly, conversationId, onPrivateNoteSaved]);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      clearInterval(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  // Tear down any live recording + timer on unmount so a mid-record
  // navigation doesn't leak the mic, and GC a staged-but-unsent
  // attachment so it doesn't orphan in the bucket.
  useEffect(() => {
    return () => {
      clearTimer();
      cancelledRef.current = true;
      // stop() releases the mic stream + audio context inside opus-recorder.
      void recorderRef.current?.stop().catch(() => {});
      removeStaged(draftRef.current?.path);
    };
  }, [clearTimer, removeStaged]);

  const adjustHeight = useCallback(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    // Max 4 lines (~96px)
    el.style.height = `${Math.min(el.scrollHeight, 96)}px`;
  }, []);

  // Restore the saved draft when opening a chat; save the outgoing draft
  // when switching away so each conversation keeps its own unsent text.
  useEffect(() => {
    if (isFirstConversationEffect.current) {
      isFirstConversationEffect.current = false;
      const stored = loadComposerDraft(conversationId);
      if (stored) setText(stored);
      conversationIdRef.current = conversationId;
      requestAnimationFrame(() => adjustHeight());
      return;
    }

    const prevId = conversationIdRef.current;
    if (prevId === conversationId) return;

    saveComposerDraft(prevId, textRef.current);
    setText(loadComposerDraft(conversationId));
    conversationIdRef.current = conversationId;
    requestAnimationFrame(() => adjustHeight());
  }, [conversationId, adjustHeight]);

  useEffect(() => {
    return () => {
      saveComposerDraft(conversationIdRef.current, textRef.current);
    };
  }, []);

  const handleSend = useCallback(async () => {
    const trimmed = text.trim();
    if (
      !trimmed ||
      sending ||
      readOnly ||
      replyLocked ||
      (sessionExpired && !directSend) ||
      (directSend && trimmed.length > 1024)
    )
      return;

    setSending(true);
    try {
      const sent = await onSend(
        trimmed,
        replyTo?.id,
        directSend ? 'utility' : undefined
      );
      if (sent === false) return;
      setText('');
      clearComposerDraft(conversationId);
      if (textareaRef.current) {
        textareaRef.current.style.height = 'auto';
      }
    } finally {
      setSending(false);
    }
  }, [
    text,
    sending,
    sessionExpired,
    directSend,
    readOnly,
    replyLocked,
    onSend,
    replyTo?.id,
    conversationId,
  ]);

  const handleChange = useCallback(
    (e: React.ChangeEvent<HTMLTextAreaElement>) => {
      const value = e.target.value;
      setText(value);
      setSlashDismissed(false);
      setSlashIndex(0);
      saveComposerDraft(conversationId, value);
      adjustHeight();
    },
    [adjustHeight, conversationId]
  );

  // Ask the AI assistant for a suggested reply and drop it into the
  // composer for the agent to edit + send. Read-only server-side —
  // nothing is sent until the agent hits Send.
  const handleDraft = useCallback(async () => {
    if (drafting) return;
    setDrafting(true);
    try {
      const res = await fetch('/api/ai/draft', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ conversation_id: conversationId }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (data.code === 'ai_not_configured') {
          toast.error(
            "AI isn't set up yet — enable it in Settings → AI Assistant."
          );
        } else {
          toast.error(data.error ?? "Couldn't draft a reply.");
        }
        return;
      }
      const draftText = typeof data.draft === 'string' ? data.draft.trim() : '';
      if (!draftText) {
        toast.error("The assistant didn't return a reply.");
        return;
      }
      setText(draftText);
      // Let the textarea grow to fit and drop the cursor at the end so
      // the agent can tweak immediately.
      requestAnimationFrame(() => {
        adjustHeight();
        const el = textareaRef.current;
        if (el) {
          el.focus();
          el.setSelectionRange(el.value.length, el.value.length);
        }
      });
    } catch {
      toast.error("Couldn't reach the AI assistant.");
    } finally {
      setDrafting(false);
    }
  }, [drafting, conversationId, adjustHeight]);

  // ---- Interactive message + quick replies --------------------------

  const openInteractiveBuilder = useCallback(
    (seed?: InteractiveMessagePayload) => {
      setInteractivePayload(seed ?? blankButtonsPayload());
      setInteractiveOpen(true);
    },
    [],
  );

  const sendInteractive = useCallback(() => {
    const result = validateInteractivePayload(interactivePayload);
    if (!result.ok) {
      toast.error(result.error);
      return;
    }
    onSendInteractive(interactivePayload, replyTo?.id);
    setInteractiveOpen(false);
    onClearReply?.();
  }, [interactivePayload, onSendInteractive, replyTo?.id, onClearReply]);

  // Persist the current builder payload as a reusable interactive snippet.
  const saveAsQuickReply = useCallback(async () => {
    const result = validateInteractivePayload(interactivePayload);
    if (!result.ok) {
      toast.error(result.error);
      return;
    }
    const title = window.prompt(t('quickReplyNamePrompt'))?.trim();
    if (!title) return;
    setSavingQuickReply(true);
    try {
      const res = await fetch('/api/quick-replies', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title,
          kind: 'interactive',
          interactive_payload: interactivePayload,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(data.error ?? t('quickReplySaveError'));
        return;
      }
      toast.success(t('quickReplySaved'));
    } catch {
      toast.error(t('quickReplySaveError'));
    } finally {
      setSavingQuickReply(false);
    }
  }, [interactivePayload, t]);

  // A picked quick reply: text fills the composer; interactive opens the
  // builder pre-filled so the agent can tweak before sending.
  const handlePickQuickReply = useCallback(
    (qr: QuickReply) => {
      setQuickReplyOpen(false);
      if (qr.kind === 'interactive' && qr.interactive_payload) {
        openInteractiveBuilder(qr.interactive_payload);
        return;
      }
      const body = qr.content_text ?? '';
      // Separate the snippet from any existing draft with a newline so the
      // words don't run together ("Thanks" + "we'll…" → "Thankswe'll…").
      setText((prev) =>
        prev && !/\s$/.test(prev) ? `${prev}\n${body}` : `${prev}${body}`,
      );
      requestAnimationFrame(() => {
        adjustHeight();
        const el = textareaRef.current;
        if (el) {
          el.focus();
          el.setSelectionRange(el.value.length, el.value.length);
        }
      });
    },
    [openInteractiveBuilder, adjustHeight],
  );

  const pickSlashReply = (qr: QuickReply) => {
    setSlashDismissed(true);
    setText('');
    handlePickQuickReply(qr);
    requestAnimationFrame(adjustHeight);
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (slashOpen) {
      if (e.key === 'Escape') {
        e.preventDefault();
        setSlashDismissed(true);
        return;
      }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const count = slashMatches.length;
        if (count)
          setSlashIndex(
            (index) =>
              (index + (e.key === 'ArrowDown' ? 1 : -1) + count) % count
        );
        return;
      }
      if ((e.key === 'Enter' && !e.shiftKey) || e.key === 'Tab') {
        e.preventDefault();
        const reply = slashMatches[slashIndex];
        if (!slashLoading && !slashError && reply) pickSlashReply(reply);
        return;
      }
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void handleSend();
    }
  };

  // Upload a captured file to chat-media and stage it as a draft.
  const stageUpload = useCallback(
    async (kind: ComposerMediaKind, file: File) => {
      // Per-kind ceiling mirrors Meta's caps (image 5 MB, etc.) so we
      // reject before upload rather than orphaning an object that Meta
      // would then refuse at send.
      const max = MEDIA_MAX_BYTES_BY_KIND[kind];
      if (file.size > max) {
        toast.error(
          `File is ${(file.size / 1024 / 1024).toFixed(1)} MB — ${kind} limit is ${Math.round(
            max / 1024 / 1024,
          )} MB.`,
        );
        return;
      }
      setBusy(true);
      try {
        const { publicUrl, path } = await uploadAccountMedia(
          CHAT_MEDIA_BUCKET,
          file
        );
        // Replacing an existing draft? GC the previous object first.
        removeStaged(draftRef.current?.path);
        setDraft({
          kind,
          mediaUrl: publicUrl,
          path,
          filename: file.name,
          caption: '',
        });
      } catch (err) {
        toast.error(err instanceof Error ? err.message : 'Upload failed.');
      } finally {
        setBusy(false);
      }
    },
    [removeStaged],
  );

  const handlePicked = useCallback(
    (kind: 'image' | 'video' | 'document', file: File | undefined) => {
      if (file) void stageUpload(kind, file);
    },
    [stageUpload],
  );

  const handlePaste = useCallback(
    (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
      if (!canAttachImage) return;

      const items = e.clipboardData?.items;
      if (!items?.length) return;

      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        if (item.kind !== 'file' || !item.type.startsWith('image/')) continue;

        const raw = item.getAsFile();
        if (!raw) continue;

        e.preventDefault();

        if (!ACCEPTED_IMAGE_TYPES.has(item.type)) {
          toast.error('Only PNG, JPEG, and WebP images can be pasted.');
          return;
        }

        void stageUpload('image', normalizePastedImageFile(raw, item.type));
        return;
      }
    },
    [canAttachImage, stageUpload],
  );

  const handleDragEnter = useCallback(
    (e: React.DragEvent<HTMLDivElement>) => {
      if (!canAttachImage || !isFileDrag(e)) return;
      e.preventDefault();
      dragDepthRef.current += 1;
      setDragActive(true);
    },
    [canAttachImage],
  );

  const handleDragLeave = useCallback((e: React.DragEvent<HTMLDivElement>) => {
    if (!isFileDrag(e)) return;
    e.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setDragActive(false);
  }, []);

  const handleDragOver = useCallback(
    (e: React.DragEvent<HTMLDivElement>) => {
      if (!canAttachImage || !isFileDrag(e)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
    },
    [canAttachImage],
  );

  const handleDrop = useCallback(
    (e: React.DragEvent<HTMLDivElement>) => {
      e.preventDefault();
      dragDepthRef.current = 0;
      setDragActive(false);

      if (!canAttachImage) return;

      const files = Array.from(e.dataTransfer.files);
      if (!files.length) return;

      const image = pickAcceptedImageFile(files);
      if (!image) {
        if (hasUnsupportedImageFile(files)) {
          toast.error('Only PNG, JPEG, and WebP images can be attached.');
        }
        return;
      }

      void stageUpload('image', image);
    },
    [canAttachImage, stageUpload],
  );

  // ---- Voice recording (client-side Ogg/Opus, no server transcode) ---

  // The encoded Ogg/Opus file from opus-recorder → upload as an audio
  // draft. WhatsApp renders Ogg/Opus as a playable voice note.
  const finalizeRecording = useCallback(
    async (bytes: Uint8Array) => {
      // Uint8Array is a valid BlobPart at runtime; the cast sidesteps the
      // lib.dom ArrayBufferLike-vs-ArrayBuffer generic mismatch.
      const file = new File(
        [bytes as unknown as BlobPart],
        `voice-${Date.now()}.ogg`,
        {
          type: 'audio/ogg',
        }
      );
      if (file.size === 0) return; // cancelled / empty take
      if (file.size > MEDIA_MAX_BYTES_BY_KIND.audio) {
        toast.error('Recording is too long (over 16 MB).');
        return;
      }
      setBusy(true);
      try {
        const { publicUrl, path } = await uploadAccountMedia(
          CHAT_MEDIA_BUCKET,
          file
        );
        removeStaged(draftRef.current?.path);
        setDraft({
          kind: 'audio',
          mediaUrl: publicUrl,
          path,
          filename: file.name,
          caption: '',
        });
      } catch (err) {
        toast.error(err instanceof Error ? err.message : 'Upload failed.');
      } finally {
        setBusy(false);
      }
    },
    [removeStaged],
  );

  const startRecording = useCallback(async () => {
    if (inputsDisabled || busy || recording) return;
    if (
      !navigator.mediaDevices?.getUserMedia ||
      typeof AudioContext === 'undefined'
    ) {
      toast.error("Voice recording isn't supported in this browser.");
      return;
    }
    try {
      // Lazy-load the encoder (≈400 KB worker) only when the user records,
      // keeping it out of the main bundle.
      const { default: Recorder } = await import('opus-recorder');
      const recorder = new Recorder({
        encoderPath: OPUS_ENCODER_PATH,
        numberOfChannels: 1,
        encoderApplication: 2048, // VOIP — tuned for speech
        encoderSampleRate: 48000,
        streamPages: false, // one callback with the complete file on stop
      });
      cancelledRef.current = false;
      recorder.ondataavailable = (bytes) => {
        if (cancelledRef.current) return;
        void finalizeRecording(bytes);
      };
      recorderRef.current = recorder;
      await recorder.start();
      setRecording(true);
      setRecordSeconds(0);
      timerRef.current = setInterval(
        () => setRecordSeconds((s) => s + 1),
        1000
      );
    } catch {
      void recorderRef.current?.stop().catch(() => {});
      recorderRef.current = null;
      toast.error('Microphone access denied or unavailable.');
    }
  }, [inputsDisabled, busy, recording, finalizeRecording]);

  const stopRecording = useCallback(() => {
    clearTimer();
    setRecording(false);
    void recorderRef.current?.stop().catch(() => {});
  }, [clearTimer]);

  const cancelRecording = useCallback(() => {
    cancelledRef.current = true;
    clearTimer();
    setRecording(false);
    void recorderRef.current?.stop().catch(() => {});
  }, [clearTimer]);

  // Auto-stop at the cap so a forgotten recording can't blow the
  // upload size limit.
  useEffect(() => {
    if (recording && recordSeconds >= MAX_RECORDING_SECONDS) {
      stopRecording();
    }
  }, [recording, recordSeconds, stopRecording]);

  // ---- Draft send / discard -----------------------------------------

  const sendDraft = useCallback(() => {
    if (!draft || busy) return;
    onSendMedia({
      kind: draft.kind,
      mediaUrl: draft.mediaUrl,
      path: draft.path,
      // Audio takes no caption (Meta rejects it). Everything else: the
      // trimmed caption, or undefined when blank.
      caption:
        draft.kind === 'audio' ? undefined : draft.caption.trim() || undefined,
      filename: draft.kind === 'document' ? draft.filename : undefined,
      replyToId: replyTo?.id,
    });
    // The object is now owned by the sent message — clear without GC.
    setDraft(null);
    onClearReply?.();
  }, [draft, busy, onSendMedia, replyTo?.id, onClearReply]);

  // Discard GCs the staged object — it was uploaded but never sent.
  const discardDraft = useCallback(() => {
    removeStaged(draft?.path);
    setDraft(null);
  }, [draft?.path, removeStaged]);

  const setCaption = useCallback((caption: string) => {
    setDraft((d) => (d ? { ...d, caption } : d));
  }, []);

  // ---- Render --------------------------------------------------------

  return (
    <div className="border-border bg-card border-t p-3">
      <div className="bg-muted mb-2 flex gap-1 rounded-lg p-0.5">
        <button
          type="button"
          onClick={() => setComposerMode('message')}
          className={cn(
            'flex-1 rounded-md px-2 py-1 text-xs font-medium transition-colors',
            composerMode === 'message'
              ? 'bg-card text-foreground shadow-sm'
              : 'text-muted-foreground hover:text-foreground'
          )}
        >
          Reply
        </button>
        <button
          type="button"
          onClick={() => setComposerMode('note')}
          className={cn(
            'flex flex-1 items-center justify-center gap-1 rounded-md px-2 py-1 text-xs font-medium transition-colors',
            composerMode === 'note'
              ? 'bg-amber-500/15 text-amber-700 shadow-sm dark:text-amber-300'
              : 'text-muted-foreground hover:text-foreground'
          )}
        >
          <Lock className="h-3 w-3" />
          Private note
        </button>
      </div>

      {composerMode === 'note' ? (
        <div className="space-y-2">
          <p className="text-[10px] text-amber-600 dark:text-amber-400">
            Visible to your team only — appears in the chat timeline, not sent
            to the customer.
          </p>
          <div className="flex items-end gap-2">
            <textarea
              ref={noteTextareaRef}
              value={noteText}
              onChange={(e) => setNoteText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  void handleSaveNote();
                }
              }}
              placeholder="Add an internal note for your team…"
              disabled={readOnly}
              rows={2}
              className={cn(
                'text-foreground placeholder-muted-foreground flex-1 resize-none rounded-xl border border-amber-500/30 bg-amber-500/5 px-4 py-2.5 text-sm transition-colors outline-none focus:border-amber-500/50',
                readOnly && 'cursor-not-allowed opacity-50'
              )}
            />
            <GatedButton
              size="sm"
              canAct={!readOnly}
              gateReason="add private notes"
              disabled={!noteText.trim() || savingNote}
              onClick={() => void handleSaveNote()}
              className="h-9 w-9 shrink-0 bg-amber-600 p-0 hover:bg-amber-600/90 disabled:opacity-40"
            >
              {savingNote ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <StickyNote className="h-4 w-4" />
              )}
            </GatedButton>
          </div>
        </div>
      ) : replyLocked ? (
        <div className="border-border bg-muted/40 flex flex-col items-stretch gap-2 rounded-xl border px-4 py-4">
          {unassigned ? (
            <>
              <p className="text-muted-foreground text-center text-xs">
                Self-assign this chat to reply. Private notes are still
                available above.
              </p>
              <Button
                type="button"
                className="w-full"
                disabled={!onSelfAssign || selfAssigning || readOnly}
                onClick={() => void onSelfAssign?.()}
              >
                {selfAssigning ? (
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                ) : (
                  <UserPlus className="mr-2 h-4 w-4" />
                )}
                Self-assign to reply
              </Button>
            </>
          ) : (
            <p className="text-muted-foreground text-center text-xs">
              Assigned to {assigneeName?.trim() || 'another agent'} — use Assign
              in the header to take over.
            </p>
          )}
        </div>
      ) : (
        <div
          className={cn(
            'relative rounded-xl transition-colors',
            dragActive &&
              'bg-primary/5 ring-primary/40 ring-offset-card ring-2 ring-offset-2'
          )}
          onDragEnter={handleDragEnter}
          onDragLeave={handleDragLeave}
          onDragOver={handleDragOver}
          onDrop={handleDrop}
        >
          {dragActive && (
            <div className="border-primary/60 bg-primary/5 pointer-events-none absolute inset-0 z-10 flex items-center justify-center rounded-xl border-2 border-dashed">
              <p className="text-primary text-sm font-medium">
                Drop image to attach
              </p>
            </div>
          )}
      {replyTo && (
        <div className="mb-2">
          <ReplyQuote
            authorLabel={replyTo.authorLabel}
            preview={replyTo.preview}
            onDismiss={onClearReply}
          />
        </div>
      )}
      {sessionExpired && !directSend && (
        <div className="mb-2 flex items-center justify-between gap-2 rounded-md border border-border bg-muted/30 px-2 py-1 text-xs text-muted-foreground">
          <span>{directSendStatus === 'unavailable' ? 'Direct Send unavailable. Use a template.' : 'Reply window closed. Use a template.'}</span>
          <Button variant="ghost" size="sm" className="h-7 shrink-0 text-xs" onClick={onOpenTemplates}>
            <LayoutTemplate className="mr-1 h-3 w-3" />{t('templates')}
          </Button>
        </div>
      )}
      {directSend && (
        <div className="mb-2 flex h-7 items-center justify-between rounded-md border border-primary/25 bg-primary/5 px-2 text-xs text-primary">
          <span className="flex items-center gap-1.5"><Send className="h-3 w-3" />Direct Send</span>
          <Popover>
            <PopoverTrigger aria-label="About Direct Send" title="About Direct Send" className="inline-flex h-6 w-6 items-center justify-center rounded-sm hover:bg-primary/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
              <CircleHelp className="h-3.5 w-3.5" />
            </PopoverTrigger>
            <PopoverContent side="top" align="end" className="text-xs">
              <p>For order updates, receipts and appointment reminders. No promotions or authentication codes. Meta eligibility and utility charges apply. Text only; links have no preview.</p>
            </PopoverContent>
          </Popover>
        </div>
      )}
      {/* Hidden file inputs driven by the attach menu. */}
      <input
        ref={imageInputRef}
        type="file"
        accept={PICKER_ACCEPT.image}
        className="hidden"
        onChange={(e) => {
              handlePicked('image', e.target.files?.[0]);
              e.target.value = '';
        }}
      />
      <input
        ref={videoInputRef}
        type="file"
        accept={PICKER_ACCEPT.video}
        className="hidden"
        onChange={(e) => {
              handlePicked('video', e.target.files?.[0]);
              e.target.value = '';
        }}
      />
      <input
        ref={documentInputRef}
        type="file"
        accept={PICKER_ACCEPT.document}
        className="hidden"
        onChange={(e) => {
              handlePicked('document', e.target.files?.[0]);
              e.target.value = '';
        }}
      />

      {slashOpen && (
            <div className="border-border bg-popover mb-2 rounded-xl border p-2 shadow-lg">
              <p className="text-muted-foreground px-2 py-1 text-xs font-medium">
                {t('quickReplies')}
              </p>
          {slashLoading ? (
                <div role="status" className="flex justify-center p-4">
                  <Loader2 className="h-4 w-4 animate-spin" />
                </div>
          ) : slashError ? (
                <p role="alert" className="text-muted-foreground p-2 text-sm">
                  {t('quickReplyLoadError')}
                </p>
          ) : slashMatches.length === 0 ? (
                <p role="status" className="text-muted-foreground p-2 text-sm">
                  {t(
                    slashItems.length
                      ? 'quickRepliesNoMatch'
                      : 'quickRepliesEmpty'
                  )}
                </p>
          ) : (
                <div
                  id="slash-quick-replies"
                  role="listbox"
                  aria-label={t('quickReplies')}
                  className="max-h-60 overflow-y-auto"
                >
              {slashMatches.map((qr, index) => (
                <button
                  key={qr.id}
                  id={`slash-reply-${index}`}
                  type="button"
                  role="option"
                  aria-selected={index === slashIndex}
                      ref={(node) => {
                        if (index === slashIndex)
                          node?.scrollIntoView({ block: 'nearest' });
                      }}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => pickSlashReply(qr)}
                      className={cn(
                        'hover:bg-muted block w-full rounded-md px-3 py-2 text-left',
                        index === slashIndex && 'bg-muted'
                      )}
                >
                      <span className="block truncate text-sm font-medium">
                        {qr.title}
                      </span>
                      <span className="text-muted-foreground block truncate text-xs">
                        {qr.content_text ?? t('interactiveMessage')}
                      </span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {draft ? (
        <MediaDraftPreview
          draft={draft}
          busy={busy}
          readOnly={readOnly}
          onCaptionChange={setCaption}
          onDiscard={discardDraft}
          onSend={sendDraft}
          t={t}
        />
      ) : recording ? (
        // Recording bar — replaces the composer while the mic is live.
            <div className="border-border bg-muted flex items-center gap-3 rounded-xl border px-4 py-2.5">
          <span className="flex h-2.5 w-2.5 shrink-0 animate-pulse rounded-full bg-red-500" />
              <span className="text-foreground flex-1 text-sm">
                {t('recording', {
                  current: formatDuration(recordSeconds),
                  max: formatDuration(MAX_RECORDING_SECONDS),
                })}
          </span>
          <button
            type="button"
            onClick={cancelRecording}
                className="text-muted-foreground hover:bg-card hover:text-foreground rounded-md px-2 py-1 text-xs"
          >
                {t('cancel')}
          </button>
          <Button
            size="sm"
            onClick={stopRecording}
                className="bg-primary hover:bg-primary/90 h-9 w-9 shrink-0 p-0"
                title={t('stopAndAttach')}
          >
            <Square className="h-4 w-4" />
          </Button>
        </div>
      ) : (
        <div className="flex items-end gap-2">
          {/* Attach menu — photo / video / document / voice. */}
          <DropdownMenu>
            <DropdownMenuTrigger
              disabled={inputsDisabled || busy}
              title={
                readOnly
                      ? t('readOnlyTitle')
                  : inputsDisabled
                    ? undefined
                        : t('attachMedia')
              }
                  className="text-muted-foreground hover:text-foreground inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-md p-0 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {busy ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Paperclip className="h-4 w-4" />
              )}
            </DropdownMenuTrigger>
                <DropdownMenuContent
                  align="start"
                  className="border-border bg-popover"
                >
                  <DropdownMenuItem
                    onClick={() => imageInputRef.current?.click()}
                  >
                <ImageIcon className="mr-2 h-4 w-4" />
                    {t('photo')}
              </DropdownMenuItem>
                  <DropdownMenuItem
                    onClick={() => videoInputRef.current?.click()}
                  >
                <Video className="mr-2 h-4 w-4" />
                    {t('video')}
              </DropdownMenuItem>
                  <DropdownMenuItem
                    onClick={() => documentInputRef.current?.click()}
                  >
                <FileText className="mr-2 h-4 w-4" />
                    {t('document')}
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => void startRecording()}>
                <Mic className="mr-2 h-4 w-4" />
                    {t('voiceNote')}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>

          <GatedButton
            variant="ghost"
            size="sm"
            canAct={!readOnly}
            gateReason="send messages"
                title={readOnly ? undefined : t('sendTemplate')}
                className="text-muted-foreground hover:text-foreground h-9 w-9 shrink-0 p-0"
            onClick={onOpenTemplates}
          >
            <LayoutTemplate className="h-4 w-4" />
          </GatedButton>

          {/* More menu — products, interactive, quick replies, flows. */}
          <DropdownMenu>
            <DropdownMenuTrigger
              disabled={readOnly}
                  title={readOnly ? t('readOnlyTitle') : t('moreActions')}
                  className="text-muted-foreground hover:text-foreground inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-md p-0 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <MoreVertical className="h-4 w-4" />
            </DropdownMenuTrigger>
                <DropdownMenuContent
                  align="start"
                  className="border-border bg-popover"
                >
              {showProductPicker && onOpenProducts ? (
                <DropdownMenuItem
                      disabled={readOnly || sessionExpired || directSend}
                  onClick={onOpenProducts}
                >
                  <ShoppingBag className="mr-2 h-4 w-4" />
                      {t('sendProduct')}
                </DropdownMenuItem>
              ) : null}
              {showProductPicker && onSendCatalog ? (
                <DropdownMenuItem
                  disabled={readOnly || sessionExpired || directSend}
                  onClick={onSendCatalog}
                >
                  <ShoppingBag className="mr-2 h-4 w-4" />
                  {t('sendCatalog')}
                </DropdownMenuItem>
              ) : null}
              <DropdownMenuItem
                    disabled={readOnly || sessionExpired || directSend}
                onClick={() => openInteractiveBuilder()}
              >
                <MessageSquareDashed className="mr-2 h-4 w-4" />
                    {t('interactiveMessage')}
              </DropdownMenuItem>
              <DropdownMenuItem
                    disabled={readOnly || sessionExpired || directSend}
                onClick={() => setQuickReplyOpen(true)}
              >
                <Zap className="mr-2 h-4 w-4" />
                    {t('quickReplies')}
              </DropdownMenuItem>
              <DropdownMenuItem
                    disabled={readOnly || sessionExpired || directSend}
                onClick={onOpenFlows}
              >
                <Workflow className="mr-2 h-4 w-4" />
                    {t('startFlow')}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>

          {isAiAgentsEnabled ? (
            <GatedButton
              variant="ghost"
              size="sm"
              canAct={!readOnly}
              gateReason="send messages"
              disabled={drafting}
                  title={readOnly ? undefined : t('draftWithAI')}
                  className="text-muted-foreground hover:text-primary h-9 w-9 shrink-0 p-0"
              onClick={handleDraft}
            >
              {drafting ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Sparkles className="h-4 w-4" />
              )}
            </GatedButton>
          ) : null}

          <textarea
            ref={textareaRef}
            aria-autocomplete="list"
                aria-controls={
                  slashOpen && slashMatches.length
                    ? 'slash-quick-replies'
                    : undefined
                }
                aria-activedescendant={
                  slashOpen && slashMatches[slashIndex]
                    ? `slash-reply-${slashIndex}`
                    : undefined
                }
            value={text}
            onChange={handleChange}
            onKeyDown={handleKeyDown}
            onPaste={handlePaste}
            placeholder={
              readOnly
                    ? t('readOnlyPlaceholder')
                    : directSend
                      ? 'Type a message — sent via Direct Send'
                      : sessionExpired
                        ? t('sessionExpiredPlaceholder')
                        : t('typeMessagePlaceholder')
            }
                disabled={(sessionExpired && !directSend) || readOnly}
            rows={1}
            // Textarea keeps its own inline title — the GatedButton
            // wrapping pattern doesn't apply to non-button inputs.
            // The placeholder text also surfaces the read-only state.
                title={readOnly ? t('readOnlyTitle') : undefined}
            className={cn(
                  'border-border bg-muted text-foreground placeholder-muted-foreground focus:border-primary/50 flex-1 resize-none rounded-xl border px-4 py-2.5 text-sm transition-colors outline-none',
                  ((sessionExpired && !directSend) || readOnly) &&
                    'cursor-not-allowed opacity-50'
            )}
          />

          <GatedButton
            size="sm"
            canAct={!readOnly}
            gateReason="send messages"
                disabled={
                  !text.trim() ||
                  (sessionExpired && !directSend) ||
                  sending ||
                  (directSend && text.trim().length > 1024)
                }
            onClick={handleSend}
                className="bg-primary hover:bg-primary/90 h-9 w-9 shrink-0 p-0 disabled:opacity-40"
          >
            <Send className="h-4 w-4" />
          </GatedButton>
        </div>
      )}

      {directSend && text.trim().length > 0 && (
        <p className={cn('mt-1 text-right text-[10px] text-muted-foreground', text.trim().length > 1024 && 'text-destructive')} aria-live="polite">
          {text.trim().length}/1024
        </p>
      )}

      {/* Hint sits outside the flex row so its height doesn't push
          `items-end` buttons below the textarea. Indented to line up
          under the textarea left edge. */}
      {isAiAgentsEnabled && !draft && !recording && (
            <p className="text-muted-foreground mt-1 pl-[5.5rem] text-[10px]">
              {t('draftHint')}
        </p>
      )}
        </div>
      )}

      {/* Interactive-message builder dialog. */}
      <Dialog open={interactiveOpen} onOpenChange={setInteractiveOpen}>
        <DialogContent className="sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>{t('interactiveMessage')}</DialogTitle>
          </DialogHeader>
          <div className="max-h-[70vh] overflow-y-auto">
            <InteractiveBuilder
              value={interactivePayload}
              onChange={setInteractivePayload}
            />
          </div>
          <DialogFooter>
            <Button
              variant="outline"
              disabled={savingQuickReply}
              onClick={saveAsQuickReply}
            >
              {savingQuickReply ? (
                <Loader2 className="mr-1 h-4 w-4 animate-spin" />
              ) : (
                <Zap className="mr-1 h-4 w-4" />
              )}
              {t('saveAsQuickReply')}
            </Button>
            <Button onClick={sendInteractive}>
              <Send className="mr-1 h-4 w-4" />
              {t('send')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Quick-reply picker. */}
      <QuickReplyPicker
        open={quickReplyOpen}
        onOpenChange={setQuickReplyOpen}
        onPick={handlePickQuickReply}
      />
    </div>
  );
}

/**
 * Staged-attachment preview with caption + send/discard. Declared at
 * module scope (not nested in MessageComposer) so React keeps it mounted
 * across the parent's re-renders — a nested component would remount the
 * caption input on every keystroke and drop focus.
 */
function MediaDraftPreview({
  draft,
  busy,
  readOnly,
  onCaptionChange,
  onDiscard,
  onSend,
  t,
}: {
  draft: MediaDraft;
  busy: boolean;
  readOnly: boolean;
  onCaptionChange: (caption: string) => void;
  onDiscard: () => void;
  onSend: () => void;
  t: ReturnType<typeof useTranslations>;
}) {
  return (
    <div className="border-border bg-muted/40 rounded-xl border p-3">
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1">
          {draft.kind === 'image' && (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={draft.mediaUrl}
              alt={draft.filename}
              className="max-h-40 rounded-lg object-cover"
            />
          )}
          {draft.kind === 'video' && (
            <video
              src={draft.mediaUrl}
              controls
              className="max-h-40 rounded-lg"
            />
          )}
          {draft.kind === 'audio' && (
            <audio src={draft.mediaUrl} controls className="w-full" />
          )}
          {draft.kind === 'document' && (
            <div className="text-foreground flex items-center gap-2 text-sm">
              <FileText className="text-muted-foreground h-5 w-5 shrink-0" />
              <span className="truncate">{draft.filename}</span>
            </div>
          )}
        </div>
        <button
          type="button"
          onClick={onDiscard}
          aria-label={t('removeAttachment')}
          className="text-muted-foreground hover:bg-muted hover:text-foreground rounded p-1"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="mt-2 flex items-end gap-2">
        {draft.kind !== 'audio' && (
          <input
            value={draft.caption}
            maxLength={MEDIA_CAPTION_MAX}
            onChange={(e) => onCaptionChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                onSend();
              }
            }}
            placeholder={t('addCaption')}
            className="border-border bg-muted text-foreground placeholder-muted-foreground focus:border-primary/50 flex-1 rounded-xl border px-4 py-2.5 text-sm transition-colors outline-none"
          />
        )}
        <GatedButton
          size="sm"
          canAct={!readOnly}
          gateReason="send messages"
          disabled={busy}
          onClick={onSend}
          className={cn(
            'bg-primary hover:bg-primary/90 h-9 w-9 shrink-0 p-0 disabled:opacity-40',
            draft.kind === 'audio' && 'ml-auto'
          )}
        >
          <Send className="h-4 w-4" />
        </GatedButton>
      </div>
    </div>
  );
}
