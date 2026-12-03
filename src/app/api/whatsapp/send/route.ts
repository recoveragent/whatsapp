import { sendTemplateMessage } from '@/lib/whatsapp/recoverable-template-send';
import { DIRECT_SEND_UNAVAILABLE_MESSAGE } from '@/lib/whatsapp/direct-send';
import { recordDirectSendRejection } from '@/lib/whatsapp/direct-send-store';
import { NextResponse, after } from 'next/server';
import { supabaseAdmin } from '@/lib/automations/admin-client';
import { recordApiAcceptance, type ApiDeliveryTiming } from '@/lib/whatsapp/delivery-diagnostics';
import { withMetaAcceptance } from '@/lib/inbox/delivery-hold';
import { createClient } from '@/lib/supabase/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import {
  sendTextMessage,
  sendMediaMessage,
  type MediaKind,
} from '@/lib/whatsapp/meta-api';
import { decrypt, encrypt, isLegacyFormat } from '@/lib/whatsapp/encryption';
import {
  sanitizePhoneForMeta,
  isValidE164,
  phoneVariants,
  isRecipientNotAllowedError,
  contactPhoneAfterSuccessfulSend,
} from '@/lib/whatsapp/phone-utils';
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit';
import type { MessageTemplate } from '@/types';
import { resolveTemplateRow } from '@/lib/whatsapp/template-body';
import {
  assertWalletCanSend,
  debitWalletForTemplateSend,
  InsufficientWalletBalanceError,
} from '@/lib/wallet/billing';
import {
  buildTemplateMessageSnapshot,
  templateDisplayPayload,
} from '@/lib/inbox/template-message-display';
import { reopenClosedConversationOnAgentReply } from '@/lib/conversations/reopen';
import { isServiceWindowOpen } from '@/lib/inbox/service-window';
import {
  sendMessageToConversation,
  validateSendMessageParams,
  SendMessageError,
} from '@/lib/whatsapp/send-message';

const MEDIA_KINDS = ['image', 'video', 'document', 'audio'] as const;

// The dashboard's outbound-send endpoint. It owns auth, per-user rate
// limiting, and the two ways the UI targets a thread — an existing
// `conversation_id` (inbox) or a `contact_id` (Contact detail →
// find-or-create the conversation). The actual Meta plumbing (validate
// → send → persist → pause flows) lives in the shared
// `sendMessageToConversation` core, which the public `/api/v1/messages`
// endpoint reuses. This route is a thin adapter: resolve the
// conversation, delegate, then map `SendMessageError` back onto the
// dashboard's internal `{ error }` shape.
export async function POST(request: Request) {
  try {
    // Requires the 'agent' role, matching both `canSendMessages` and the
    // `messages_modify` RLS policy (migration 017).
    //
    // Resolving `account_id` off the profile — which any 'viewer' has —
    // was previously the only gate. RLS did block the message INSERT, but
    // the send core calls Meta BEFORE it persists, so a viewer's request
    // still delivered a real WhatsApp message to the customer and merely
    // failed to record it (surfacing as "sent to Meta but failed to save
    // to DB"). RLS can't un-send that, so the role check belongs here.
    const { supabase, accountId, userId } = await requireRole('agent');

    // Per-user rate limit. Bucket key is scoped to this route so
    // `/broadcast` has an independent budget.
    const limit = checkRateLimit(`send:${userId}`, RATE_LIMITS.send);
    if (!limit.success) {
      return rateLimitResponse(limit);
    }

    const body = await request.json();
    const {
      // `conversation_id` targets an existing thread (inbox). `contact_id`
      // lets a caller initiate from a contact that may have no conversation
      // yet (Contact detail → Send template) — we find-or-create one below.
      conversation_id: conversationIdInput,
      contact_id,
      whatsapp_config_id,
      category,
      message_type,
      content_text,
      media_url,
      filename,
      template_name,
      template_language,
      template_params,
      template_message_params,
      interactive_payload,
      reply_to_message_id,
    } = body;

    if ((!conversationIdInput && !contact_id) || !message_type) {
      return NextResponse.json(
        {
          error:
            'Either conversation_id or contact_id, plus message_type, are required',
        },
        { status: 400 }
      );
    }

    // Validate the message shape up front — before the contact_id path
    // finds-or-creates a conversation — so an invalid payload 400s
    // without leaving an orphan empty conversation behind.
    try {
      validateSendMessageParams({
        category,
        messageType: message_type,
        contentText: content_text,
        mediaUrl: media_url,
        templateName: template_name,
        interactivePayload: interactive_payload,
      });
    } catch (err) {
      if (err instanceof SendMessageError) {
        return NextResponse.json(
          { error: err.message },
          { status: err.status }
        );
      }
      throw err;
    }

    // Resolve the target conversation. With `conversation_id` we load the
    // existing thread; with `contact_id` we find-or-create one for the
    // contact so a business-initiated template send (Contact detail view)
    // reuses the shared send core below.
    let conversationId: string | null = null;

    if (conversationIdInput) {
      const { data, error: convError } = await supabase
        .from('conversations')
        .select('id')
        .eq('id', conversationIdInput)
        .eq('account_id', accountId)
        .single();

      if (convError || !data) {
        return NextResponse.json(
          { error: 'Conversation not found' },
          { status: 404 }
        );
      }
      conversationId = data.id;
    } else {
      // contact_id path: verify the contact is in this account first so a
      // caller can't open a conversation against someone else's contact.
      const { data: contactRow, error: contactErr } = await supabase
        .from('contacts')
        .select('id')
        .eq('id', contact_id)
        .eq('account_id', accountId)
        .maybeSingle();

      if (contactErr || !contactRow) {
        return NextResponse.json(
          { error: 'Contact not found' },
          { status: 404 }
        );
      }

      const resolved = await findOrCreateConversation(
        supabase,
        accountId,
        userId,
        contact_id,
        typeof whatsapp_config_id === 'string' ? whatsapp_config_id : null
      );
      if (!resolved) {
        return NextResponse.json(
          { error: 'Failed to open a conversation for this contact' },
          { status: 500 }
        );
      }
      conversationId = resolved;
    }

    if (!conversationId) {
      return NextResponse.json(
        { error: 'Conversation not found' },
        { status: 404 }
      );
    }

    const { data: conversation, error: convLoadError } = await supabase
      .from('conversations')
      .select(
        `
        id,
        status,
        whatsapp_config_id,
        assigned_agent_id,
        last_customer_message_at,
        contact:contacts(id, phone)
      `
      )
      .eq('id', conversationId)
      .eq('account_id', accountId)
      .single();

    if (convLoadError || !conversation) {
      return NextResponse.json(
        { error: 'Conversation not found' },
        { status: 404 }
      );
    }

    const assigneeId =
      (conversation.assigned_agent_id as string | null) ?? null;
    if (!assigneeId || assigneeId !== userId) {
      return NextResponse.json(
        {
          error: assigneeId
            ? 'This chat is assigned to someone else — reassign it to yourself before replying'
            : 'Self-assign this chat before replying',
        },
        { status: 403 }
      );
    }

    if (
      message_type !== 'template' &&
      category !== 'utility' &&
      !isServiceWindowOpen(
        conversation.last_customer_message_at as string | null | undefined
      )
    ) {
      return NextResponse.json(
        {
          error:
            'The 24-hour messaging window has closed. Send an approved template to re-engage.',
          code: 'SERVICE_WINDOW_EXPIRED',
        },
        { status: 422 }
      );
    }

    if (message_type === 'interactive') {
      try {
        const result = await sendMessageToConversation(supabase, accountId, {
          conversationId,
          messageType: message_type,
          contentText: content_text,
          interactivePayload: interactive_payload,
          replyToMessageId: reply_to_message_id,
        });
        await reopenClosedConversationOnAgentReply(supabase, conversation, userId);
        return NextResponse.json({
          success: true,
          message_id: result.messageId,
          whatsapp_message_id: result.whatsappMessageId,
        });
      } catch (err) {
        if (err instanceof SendMessageError) {
          return NextResponse.json(
            { error: err.message },
            { status: err.status }
          );
        }
        throw err;
      }
    }

    const contact = Array.isArray(conversation.contact)
      ? conversation.contact[0]
      : conversation.contact;
    if (!contact?.phone) {
      return NextResponse.json(
        { error: 'Contact phone number not found' },
        { status: 400 }
      );
    }

    // Sanitize and validate phone
    const sanitizedPhone = sanitizePhoneForMeta(contact.phone);
    if (!isValidE164(sanitizedPhone)) {
      return NextResponse.json(
        { error: 'Invalid phone number format' },
        { status: 400 }
      );
    }

    // Fetch and decrypt WhatsApp config. Conversations created before
    // multi-number support (or by paths that don't stamp a number) have
    // a NULL whatsapp_config_id; `.eq('id', null)` matches nothing, so
    // fall back to the account's config when there is exactly one, and
    // backfill the link so later sends take the scoped path.
    const linkedConfigId = conversation.whatsapp_config_id as string | null;
    let configQuery = supabase
      .from('whatsapp_config')
      .select('*')
      .eq('account_id', accountId);
    if (linkedConfigId) configQuery = configQuery.eq('id', linkedConfigId);
    const { data: config, error: configError } = await configQuery.single();

    if (!linkedConfigId && config) {
      void supabase
        .from('conversations')
        .update({ whatsapp_config_id: config.id })
        .eq('id', conversation.id)
        .is('whatsapp_config_id', null)
        .then(({ error }) => {
          if (error) {
            console.warn(
              '[whatsapp/send] whatsapp_config_id backfill failed:',
              error.message
            );
          }
        });
    }

    if (configError || !config) {
      return NextResponse.json(
        {
          error:
            'WhatsApp not configured. Please set up your WhatsApp integration first.',
        },
        { status: 400 }
      );
    }

    if (category === 'utility' && config.direct_send_status !== 'enabled') {
      return NextResponse.json({ error: DIRECT_SEND_UNAVAILABLE_MESSAGE, code: 'DIRECT_SEND_UNAVAILABLE' }, { status: 422 });
    }

    const accessToken = decrypt(config.access_token);

    // Self-heal legacy CBC-encrypted tokens. Fire-and-forget: we
    // return from the send without waiting, so a failed upgrade just
    // means the next send tries again. The upgrade is idempotent —
    // concurrent sends both produce valid GCM ciphertexts of the same
    // plaintext, last write wins.
    if (isLegacyFormat(config.access_token)) {
      void supabase
        .from('whatsapp_config')
        .update({ access_token: encrypt(accessToken) })
        .eq('id', config.id)
        .then(({ error }) => {
          if (error) {
            console.warn(
              '[whatsapp/send] access_token GCM upgrade failed:',
              error.message
            );
          }
        });
    }

    // Resolve the reply target (if any) to its Meta message_id, which is
    // what `context.message_id` on the outgoing Meta payload needs. The
    // parent must belong to this same conversation — otherwise a caller
    // could quote messages they can't see by guessing UUIDs.
    let contextMessageId: string | undefined;
    if (reply_to_message_id) {
      const { data: parent, error: parentError } = await supabase
        .from('messages')
        .select('message_id, conversation_id')
        .eq('id', reply_to_message_id)
        .eq('conversation_id', conversationId)
        .maybeSingle();

      if (parentError || !parent) {
        return NextResponse.json(
          { error: 'reply_to_message_id not found in this conversation' },
          { status: 400 }
        );
      }
      if (!parent.message_id) {
        // Parent never reached Meta (still in 'sending' or 'failed') — we
        // can't quote it on WhatsApp. Send without context rather than
        // dropping the message entirely.
        console.warn(
          '[whatsapp/send] reply target has no Meta message_id; sending without context'
        );
      } else {
        contextMessageId = parent.message_id;
      }
    }

    // Send via Meta API — retry with phone-number variants if Meta rejects
    // with "recipient not in allowed list" (common in sandbox / when a
    // number was registered with/without a trunk 0). If an alternate
    // format succeeds, we persist it back to the contact row so the
    // next send goes through on the first attempt.
    let waMessageId = '';
    let deliveryTiming: ApiDeliveryTiming | undefined;
    let workingPhone = sanitizedPhone;

    // Load the template row from the conversation's WhatsApp number.
    // Template names/languages can be duplicated across numbers; an
    // unscoped `.maybeSingle()` treats that valid state as no row and
    // falls back to a body-only payload, dropping a required media header.
    let templateRow: MessageTemplate | null = null;
    let sendTemplateLanguage = template_language || 'en_US';
    const isMediaKind = MEDIA_KINDS.includes(
      message_type as (typeof MEDIA_KINDS)[number]
    );
    if (message_type === 'template' && template_name) {
      const resolved = await resolveTemplateRow(
        supabase,
        accountId,
        template_name,
        template_language,
        config.id
      );
      if (resolved.malformed) {
        return NextResponse.json(
          {
            error:
              'Template row is malformed locally — run "Sync from Meta" in Settings to repair it.',
          },
          { status: 500 }
        );
      }
      if (!resolved.row) {
        return NextResponse.json(
          {
            error:
              'Template was not found for this WhatsApp number — run "Sync from Meta" and select the template again.',
          },
          { status: 422 }
        );
      }
      templateRow = resolved.row;
      sendTemplateLanguage = resolved.language;
    }

    if (message_type === 'template' && templateRow) {
      try {
        await assertWalletCanSend(accountId, templateRow.category);
      } catch (err) {
        if (err instanceof InsufficientWalletBalanceError) {
          return NextResponse.json(
            { error: err.message, code: 'insufficient_balance' },
            { status: 402 }
          );
        }
        throw err;
      }
    }

    const attempt = async (phone: string): Promise<string> => {
      if (message_type === 'template') {
        const result = await sendTemplateMessage({
          phoneNumberId: config.phone_number_id,
          accessToken,
          to: phone,
          templateName: template_name,
          language: sendTemplateLanguage,
          template: templateRow ?? undefined,
          messageParams: template_message_params ?? undefined,
          // Legacy body-only fallback — only consulted when
          // messageParams.body isn't set.
          params: template_params || [],
          contextMessageId,
        });
        deliveryTiming = result.deliveryTiming;
        return result.messageId;
      }
      if (isMediaKind) {
        // content_text doubles as the caption (ignored for audio inside
        // sendMediaMessage). filename surfaces in the recipient's chat
        // for documents only.
        const result = await sendMediaMessage({
          phoneNumberId: config.phone_number_id,
          accessToken,
          to: phone,
          kind: message_type as MediaKind,
          link: media_url,
          caption: content_text || undefined,
          filename: filename || undefined,
          contextMessageId,
        });
        return result.messageId;
      }
      const result = await sendTextMessage({
        phoneNumberId: config.phone_number_id,
        accessToken,
        to: phone,
        text: content_text,
        category: category === 'utility' ? 'utility' : undefined,
        contextMessageId,
      });
      return result.messageId;
    };

    try {
      const variants = phoneVariants(sanitizedPhone);
      let lastError: unknown = null;

      for (const variant of variants) {
        try {
          waMessageId = await attempt(variant);
          workingPhone = variant;
          lastError = null;
          break;
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          // Only retry when the failure is specifically that the
          // recipient isn't in Meta's allowed list. Any other error
          // (bad token, invalid template, etc.) bubbles up immediately.
          if (!isRecipientNotAllowedError(message)) {
            throw err;
          }
          lastError = err;
          console.warn(
            `[whatsapp/send] variant "${variant}" rejected by Meta, trying next…`
          );
        }
      }

      if (lastError) throw lastError;
    } catch (err) {
      const message =
        err instanceof Error ? err.message : 'Unknown Meta API error';
      if (category === 'utility' && await recordDirectSendRejection(supabaseAdmin(), accountId, config.id, message)) {
        return NextResponse.json({ error: DIRECT_SEND_UNAVAILABLE_MESSAGE, code: 'DIRECT_SEND_UNAVAILABLE' }, { status: 422 });
      }
      console.error('Meta API send failed for all variants:', message);
      return NextResponse.json(
        { error: `Meta API error: ${message}` },
        { status: 502 }
      );
    }

    // Diagnostics use the server role and must not delay inbox persistence
    // or the response after Meta already accepted the message.
    if (deliveryTiming) {
      const acceptedTiming = deliveryTiming;
      const acceptedMessageId = waMessageId;
      after(() => recordApiAcceptance(
        supabaseAdmin(), accountId, config.phone_number_id, acceptedMessageId, acceptedTiming,
      ));
    }

    // If a non-original variant succeeded, update the contact so future
    // sends go straight through. sanitizePhoneForMeta on workingPhone
    // will yield workingPhone itself, so re-storing preserves it.
    if (workingPhone !== sanitizedPhone) {
      const storedPhone = contactPhoneAfterSuccessfulSend(
        sanitizedPhone,
        workingPhone
      );
      console.log(
        `[whatsapp/send] Auto-corrected contact phone: ${sanitizedPhone} → ${storedPhone}`
      );
      await supabase
        .from('contacts')
        .update({ phone: storedPhone })
        .eq('id', contact.id);
    }

    // Insert message into DB — field names MUST match the messages schema
    // (see supabase/migrations/001_initial_schema.sql):
    //   conversation_id, sender_type, content_type, content_text,
    //   media_url, template_name, message_id, status, created_at
    const templateContentPayload =
      message_type === 'template' && templateRow
        ? templateDisplayPayload(
            buildTemplateMessageSnapshot(templateRow, {
              headerMediaUrl: template_message_params?.headerMediaUrl,
              headerText: template_message_params?.headerText,
              buttonParams: template_message_params?.buttonParams,
            })
          )
        : null;

    const { data: messageRecord, error: msgError } = await supabase
      .from('messages')
      .insert({
        conversation_id: conversationId,
        sender_type: 'agent',
        sender_id: userId,
        content_type: message_type,
        content_text: content_text || null,
        media_url: media_url || null,
        template_name: template_name || null,
        content_payload:
          category === 'utility'
            ? { direct_send: true, category: 'utility' }
            : withMetaAcceptance(templateContentPayload, deliveryTiming?.message_status),
        message_id: waMessageId,
        status: 'sent',
        reply_to_message_id: reply_to_message_id || null,
      })
      .select('id')
      .single();

    if (msgError) {
      console.error('Error inserting sent message:', msgError);
      return NextResponse.json(
        {
          error: `Message sent to Meta but failed to save to DB: ${msgError.message}`,
        },
        { status: 500 }
      );
    }

    if (message_type === 'template' && templateRow) {
      await debitWalletForTemplateSend({
        accountId,
        templateCategory: templateRow.category,
        messageId: messageRecord.id,
        templateName: template_name,
      });
    }

    // Update conversation
    await supabase
      .from('conversations')
      .update({
        last_message_text: content_text || `[${message_type}]`,
        last_message_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      })
      .eq('id', conversationId);

    await reopenClosedConversationOnAgentReply(supabase, conversation, userId);

    return NextResponse.json({
      success: true,
      message_id: messageRecord.id,
      whatsapp_message_id: waMessageId,
      meta_message_status: deliveryTiming?.message_status ?? null,
    });
  } catch (error) {
    // requireRole throws Unauthorized/Forbidden; toErrorResponse maps
    // those to 401/403 and collapses anything else to a generic 500.
    console.error('Error in WhatsApp send POST:', error);
    return toErrorResponse(error);
  }
}

type SendSupabase = Awaited<ReturnType<typeof createClient>>;

/**
 * Return the contact's conversation id in this account, creating one if
 * it doesn't exist yet. Mirrors the webhook's find-or-create so an
 * inbound-then-outbound (or outbound-first) sequence converges on a single
 * thread per contact. Runs under the caller's RLS — the conversations_insert
 * policy requires account agent membership, which the caller already is.
 */
async function findOrCreateConversation(
  supabase: SendSupabase,
  accountId: string,
  userId: string,
  contactId: string,
  whatsappConfigId?: string | null
): Promise<string | null> {
  let existingQuery = supabase
    .from('conversations')
    .select('id')
    .eq('account_id', accountId)
    .eq('contact_id', contactId);
  if (whatsappConfigId)
    existingQuery = existingQuery.eq('whatsapp_config_id', whatsappConfigId);
  const { data: existing } = await existingQuery.maybeSingle();

  if (existing) return existing.id;

  const { data: created, error } = await supabase
    .from('conversations')
    .insert({
      account_id: accountId,
      user_id: userId,
      contact_id: contactId,
      whatsapp_config_id: whatsappConfigId ?? null,
    })
    .select('id')
    .single();

  if (error) {
    console.error(
      'Error creating conversation for contact send:',
      error.message
    );
    return null;
  }

  return created.id;
}
