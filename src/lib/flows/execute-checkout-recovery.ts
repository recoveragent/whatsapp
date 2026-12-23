import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { FlowRunRow, FlowNodeRow } from './types';
import type { CheckoutRecoveryNodeConfig } from './checkout-recovery-config';
import {
  prepareRecoveryOrder,
  completeRecoveryOrder,
  assertNoOrderSinceRecoveryStarted,
  RecoveryAlreadyOrderedError,
} from '@/lib/shopify/recovery-orders';
import { releaseCheckoutPayment } from '@/lib/payments/release-checkout-payment';

export async function executeCheckoutRecovery(
  db: SupabaseClient,
  run: FlowRunRow,
  node: FlowNodeRow
): Promise<string | { alreadyOrdered: true }> {
  const c = node.config as unknown as CheckoutRecoveryNodeConfig;
  try {
    await assertNoOrderSinceRecoveryStarted(db, run);
  } catch (error) {
    if (error instanceof RecoveryAlreadyOrderedError) return { alreadyOrdered: true };
    const detail = error instanceof Error ? error.message : 'Recent order check failed.';
    run.vars = { ...run.vars, checkout_recovery_error: detail };
    await db.from('flow_runs').update({ vars: run.vars }).eq('id', run.id).eq('account_id', run.account_id);
    await db.from('flow_run_events').insert({ flow_run_id: run.id, node_key: node.node_key, event_type: 'error', payload: { reason: 'recent_order_check_failed', detail } });
    return c.failed_next;
  }
  try {
    if (c.action !== 'place_cod') {
      run.vars = {
        ...run.vars,
        checkout_payment_method: c.action === 'prepare_cod' ? 'cod' : 'upi',
      };
      // A retry or a change of method must not leave an old link payable.
      if ((await releaseCheckoutPayment(db, run)) === 'kept')
        throw new Error('A payment for this checkout is already in progress.');
    }
    if (c.action === 'prepare_cod' && c.cod_mode === 'checkout') {
      const url = new URL(String(run.vars.checkout_url ?? ''));
      if (url.protocol !== 'https:')
        throw new Error('A secure checkout URL is required.');
      return c.checkout_next;
    }
    const order =
      c.action === 'prepare_cod'
        ? await prepareRecoveryOrder(db, run, 'cod')
        : c.action === 'prepare_prepaid'
          ? await prepareRecoveryOrder(db, run, 'prepaid')
          : await completeRecoveryOrder(
            db,
            String(run.vars.checkout_recovery_id ?? ''),
            run.account_id,
            { run }
          );
    run.vars = {
      ...run.vars,
      checkout_recovery_id: order.id,
      checkout_order_summary: order.summary,
      checkout_amount: (Number(order.amount_paise) / 100).toFixed(2),
      ...(order.shopify_order_id
        ? {
            shopify_order_id: order.shopify_order_id,
            order_number: order.order_name,
          }
        : {}),
      checkout_recovery_error: null,
    };
    const { error } = await db
      .from('flow_runs')
      .update({ vars: run.vars })
      .eq('id', run.id)
      .eq('account_id', run.account_id);
    if (error) throw error;
    return c.ready_next;
  } catch (error) {
    const detail =
      error instanceof Error ? error.message : 'Checkout recovery failed.';
    run.vars = { ...run.vars, checkout_recovery_error: detail };
    await db
      .from('flow_runs')
      .update({ vars: run.vars })
      .eq('id', run.id)
      .eq('account_id', run.account_id);
    await db
      .from('flow_run_events')
      .insert({
        flow_run_id: run.id,
        node_key: node.node_key,
        event_type: 'error',
        payload: {
          reason: 'checkout_recovery_failed',
          detail,
          // e.g. Shopify's userErrors, kept out of the routing message.
          ...(error instanceof Error && typeof error.cause === 'string' && error.cause
            ? { cause: error.cause }
            : {}),
        },
      });
    if (
      c.address_next &&
      !run.vars.delivery_address &&
      /complete shipping address/i.test(detail)
    )
      return c.address_next;
    // Only preparation failures can fall back to checkout. A completion may have
    // reached Shopify even if its response was lost; never invite another order.
    if (
      (c.action === 'prepare_cod' || c.action === 'prepare_prepaid') &&
      !/already|in progress|another recovery/i.test(detail)
    ) {
      try {
        if (new URL(String(run.vars.checkout_url)).protocol === 'https:')
          return c.checkout_next;
      } catch {
        /* No usable checkout link: ask a human to assist. */
      }
    }
    return c.failed_next;
  }
}
