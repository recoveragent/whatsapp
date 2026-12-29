import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';

import { buildCatalogInteractive, catalogRetailerId } from './catalog-message';
import { decrypt } from './encryption';
import { sendInteractivePayload } from './meta-api';
import { persistOutboundAfterMetaSend } from './persist-outbound-message';
import {
  contactPhoneAfterSuccessfulSend,
  isRecipientNotAllowedError,
  isValidE164,
  phoneVariants,
  sanitizePhoneForMeta,
} from './phone-utils';

export interface SendCatalogArgs {
  db: SupabaseClient;
  accountId: string;
  conversationId: string;
  /** Shopify variant IDs to show. Empty sends the whole catalog. */
  variantIds?: Array<string | number>;
  bodyText: string;
  headerText?: string;
  footerText?: string;
  /** Set for a person sending from the inbox; flow sends leave it out. */
  agentUserId?: string;
}

export interface SendCatalogResult {
  whatsapp_message_id: string;
  product_count: number;
}

async function loadProducts(
  db: SupabaseClient,
  accountId: string,
  variantIds: string[],
) {
  const { data, error } = await db
    .from('shopify_products')
    .select('shopify_product_id, shopify_variant_id, title, inventory_quantity')
    .eq('account_id', accountId)
    .eq('status', 'active')
    .in('shopify_variant_id', variantIds);
  if (error) throw new Error(`Could not load products: ${error.message}`);
  const byVariant = new Map((data ?? []).map((row) => [String(row.shopify_variant_id), row]));
  // Keep the order the sender chose; leave out anything unavailable.
  return variantIds
    .map((id) => byVariant.get(id))
    .filter(
      (row): row is NonNullable<typeof row> =>
        !!row && (row.inventory_quantity === null || row.inventory_quantity > 0),
    );
}

export async function sendCatalog(args: SendCatalogArgs): Promise<SendCatalogResult> {
  const { db, accountId, conversationId } = args;

  const { data: conversation, error: conversationError } = await db
    .from('conversations')
    .select('id, status, assigned_agent_id, whatsapp_config_id, contact:contacts(id, phone)')
    .eq('id', conversationId)
    .eq('account_id', accountId)
    .single();
  if (conversationError || !conversation) throw new Error('Conversation not found');

  if (args.agentUserId && conversation.assigned_agent_id !== args.agentUserId) {
    throw new Error(
      conversation.assigned_agent_id
        ? 'This chat is assigned to someone else — reassign it to yourself before sending'
        : 'Self-assign this chat before sending',
    );
  }

  const contact = conversation.contact as unknown as { id: string; phone?: string } | null;
  if (!contact?.phone) throw new Error('Contact phone number not found');
  const sanitized = sanitizePhoneForMeta(contact.phone);
  if (!isValidE164(sanitized)) throw new Error('Invalid phone number format');

  const { data: config, error: configError } = await db
    .from('whatsapp_config')
    .select('*')
    .eq('account_id', accountId)
    .eq('id', conversation.whatsapp_config_id)
    .maybeSingle();
  if (configError || !config) throw new Error('WhatsApp is not configured for this chat.');

  const wanted = [...new Set((args.variantIds ?? []).map((id) => String(id).trim()).filter(Boolean))];
  const products = wanted.length ? await loadProducts(db, accountId, wanted) : [];
  if (wanted.length && products.length === 0) {
    throw new Error('None of the chosen products are available.');
  }

  const interactive = buildCatalogInteractive({
    retailerIds: products.map((p) => catalogRetailerId(p, config.catalog_country)),
    catalogId: config.catalog_id,
    bodyText: args.bodyText,
    headerText: args.headerText,
    footerText: args.footerText,
  });

  const accessToken = decrypt(config.access_token);
  let messageId = '';
  let workingPhone = sanitized;
  let lastError: unknown = null;
  for (const phone of phoneVariants(sanitized)) {
    try {
      ({ messageId } = await sendInteractivePayload({
        phoneNumberId: config.phone_number_id,
        accessToken,
        to: phone,
        interactive,
      }));
      workingPhone = phone;
      lastError = null;
      break;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!isRecipientNotAllowedError(message)) throw error;
      lastError = error;
    }
  }
  if (lastError) throw lastError;

  if (workingPhone !== sanitized) {
    await db
      .from('contacts')
      .update({ phone: contactPhoneAfterSuccessfulSend(sanitized, workingPhone) })
      .eq('id', contact.id);
  }

  const bodyText = args.bodyText.trim();
  await persistOutboundAfterMetaSend(
    db,
    {
      conversation_id: conversationId,
      sender_type: args.agentUserId ? 'agent' : 'bot',
      ...(args.agentUserId ? { sender_id: args.agentUserId } : {}),
      content_type: 'interactive',
      content_text: bodyText,
      message_id: messageId,
      status: 'sent',
      content_payload: {
        type: 'catalog',
        products: products.map((p) => p.title),
      },
    },
    { conversationId, lastMessageText: bodyText },
  );

  return { whatsapp_message_id: messageId, product_count: products.length };
}
