import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { FlowRunRow } from '@/lib/flows/types';
import { cashfreeRequest } from './cashfree';
import { cashfreeCredentials, paymentCredentials } from './collect-payment';
import { razorpayRequest } from './razorpay';

/**
 * Detaches a checkout's earlier payment link so the customer can retry or pay
 * another way. A live link is cancelled at the gateway first. 'kept' means the
 * link could not be safely retired (paid, or being created), so nothing changed.
 */
export async function releaseCheckoutPayment(
  db: SupabaseClient,
  run: FlowRunRow
): Promise<'none' | 'released' | 'kept'> {
  const checkoutId = String(run.vars.checkout_id ?? '').trim();
  if (!checkoutId) return 'none';
  const { data: recovery, error } = await db
    .from('shopify_checkout_recoveries')
    .select('id,contact_id,payment_request_id,shopify_order_id')
    .eq('account_id', run.account_id)
    .eq('checkout_id', checkoutId)
    .maybeSingle();
  if (error) throw error;
  if (!recovery?.payment_request_id || recovery.contact_id !== run.contact_id)
    return 'none';
  if (recovery.shopify_order_id) return 'kept';
  const { data: payment, error: paymentError } = await db
    .from('flow_payment_requests')
    .select('id,node_key,status,provider_link_id,config')
    .eq('id', recovery.payment_request_id)
    .eq('account_id', run.account_id)
    .single();
  if (paymentError) throw paymentError;
  if (payment.status === 'paid' || payment.status === 'creating') return 'kept';
  if (payment.status === 'pending') {
    const path = encodeURIComponent(payment.provider_link_id);
    try {
      // Gateways refuse to cancel a link that has been paid.
      if (payment.config?.provider === 'cashfree')
        await cashfreeRequest(
          await cashfreeCredentials(db, run.account_id),
          `links/${path}/cancel`,
          {}
        );
      else
        await razorpayRequest(
          await paymentCredentials(db, run.account_id),
          `payment_links/${path}/cancel`,
          {}
        );
    } catch {
      return 'kept';
    }
  }
  // One request per run and node: rename the old row so a new one can be made.
  const { data: retired, error: retireError } = await db
    .from('flow_payment_requests')
    .update({
      status: payment.status === 'expired' ? 'expired' : 'failed',
      node_key: `${payment.node_key}:replaced:${payment.id}`,
      checkout_recovery_id: null,
      shopify_sync_status: null,
      shopify_sync_next_at: null,
      resolved_at: new Date().toISOString(),
      last_error: 'Replaced: the customer retried or changed payment method.',
    })
    .eq('id', payment.id)
    .eq('status', payment.status)
    .select('id')
    .maybeSingle();
  if (retireError) throw retireError;
  if (!retired) return 'kept';
  const { error: detachError } = await db
    .from('shopify_checkout_recoveries')
    .update({ payment_request_id: null })
    .eq('id', recovery.id)
    .eq('payment_request_id', payment.id);
  if (detachError) throw detachError;
  return 'released';
}
