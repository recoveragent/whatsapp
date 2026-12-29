import { NextResponse } from 'next/server';

import {
  ForbiddenError,
  getCurrentAccount,
  toErrorResponse,
  UnauthorizedError,
} from '@/lib/auth/account';
import { canSendMessages } from '@/lib/auth/roles';
import { reopenClosedConversationOnAgentReply } from '@/lib/conversations/reopen';
import { supabaseAdmin } from '@/lib/automations/admin-client';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { DEFAULT_CATALOG_BODY } from '@/lib/whatsapp/catalog-message';
import { sendCatalog } from '@/lib/whatsapp/send-catalog';

/** POST — sends the brand's whole WhatsApp catalog to this chat. */
export async function POST(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const ctx = await getCurrentAccount();
    if (!canSendMessages(ctx.role)) {
      throw new ForbiddenError('Your role cannot send messages');
    }
    const limit = checkRateLimit(`send:${ctx.userId}`, RATE_LIMITS.send);
    if (!limit.success) return rateLimitResponse(limit);

    const { id: conversationId } = await params;
    const result = await sendCatalog({
      db: ctx.supabase,
      accountId: ctx.accountId,
      conversationId,
      bodyText: DEFAULT_CATALOG_BODY,
      agentUserId: ctx.userId,
    });

    // Same side effects as any other agent reply.
    const { data: conversation } = await ctx.supabase
      .from('conversations')
      .select('id, status, contact_id, assigned_agent_id')
      .eq('id', conversationId)
      .eq('account_id', ctx.accountId)
      .single();
    if (conversation) {
      await reopenClosedConversationOnAgentReply(ctx.supabase, conversation, ctx.userId);
      const { error } = await supabaseAdmin()
        .from('flow_runs')
        .update({
          status: 'paused_by_agent',
          ended_at: new Date().toISOString(),
          end_reason: 'agent_replied',
        })
        .eq('account_id', ctx.accountId)
        .eq('contact_id', conversation.contact_id)
        .eq('status', 'active');
      if (error) console.error('[send-catalog] pause-on-agent-send failed:', error);
    }

    return NextResponse.json({ success: true, ...result });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Failed to send catalog';
    if (message.includes('Self-assign') || message.includes('assigned to someone else')) {
      return NextResponse.json({ error: message }, { status: 403 });
    }
    // Meta's reason (no catalog linked, outside the 24-hour window) is what the agent needs.
    if (
      err instanceof Error &&
      !(err instanceof ForbiddenError) &&
      !(err instanceof UnauthorizedError)
    ) {
      console.error('[send-catalog]', err);
      return NextResponse.json({ error: message }, { status: 400 });
    }
    return toErrorResponse(err);
  }
}
