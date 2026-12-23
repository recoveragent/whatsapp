/**
 * Drives the built-in "COD or UPI" recovery preset through the real engine,
 * order and payment code. Only WhatsApp, Shopify, Razorpay and the database
 * are faked.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FlowRow } from './types';

type Row = Record<string, unknown>;
const h = vi.hoisted(() => ({
  db: null as unknown,
  sent: [] as string[],
  gateway: [] as string[],
  paidAtGateway: false,
}));

vi.mock('server-only', () => ({}));
vi.mock('./admin-client', () => ({ supabaseAdmin: () => h.db }));
vi.mock('./meta-send', () => {
  const send = (label: (a: Row) => string) => async (a: Row) => {
    h.sent.push(label(a));
    return { whatsapp_message_id: `wamid-${h.sent.length}` };
  };
  return {
    engineSendText: send((a) => `text: ${a.text}`),
    engineSendInteractiveButtons: send((a) => `buttons: ${a.bodyText}`),
    engineSendInteractiveList: send(() => 'list'),
    engineSendMedia: send(() => 'media'),
    engineSendAddressMessage: send(() => 'address form'),
    engineSendFlowMessage: send(() => 'form'),
  };
});
vi.mock('./extended-nodes', () => ({
  isExtendedNodeType: (t: string) => t === 'send_template',
  executeExtendedNode: async (_db: unknown, _run: unknown, node: Row) => {
    const config = node.config as { template_name: string; buttons: unknown[] };
    h.sent.push(`template: ${config.template_name}`);
    return config.buttons.length
      ? { kind: 'suspend' }
      : { kind: 'advance', nextKey: '' };
  },
  enqueueFlowWait: vi.fn(),
  resolveFlowInterpolationVars: async () => ({}),
}));
vi.mock('./backfill-outbound-prompt', () => ({
  ensureFlowOutboundPersisted: async () => undefined,
}));
vi.mock('@/lib/whatsapp/encryption', () => ({ decrypt: (v: string) => v }));
vi.mock('@/lib/shopify/admin-api', () => ({
  fetchOrderPaymentState: async () => ({
    cancelled: false,
    currency: 'INR',
    outstanding: '250.00',
    canMarkAsPaid: true,
  }),
  markOrderAsPaid: async () => undefined,
  addOrderTags: async () => undefined,
}));
vi.mock('@/lib/payments/razorpay', async (original) => ({
  ...(await original<typeof import('@/lib/payments/razorpay')>()),
  razorpayRequest: async (_c: unknown, path: string) => {
    h.gateway.push(path);
    if (path.endsWith('/cancel') && h.paidAtGateway) throw new Error('paid');
    return { id: `plink_${h.gateway.length}`, short_url: 'https://rzp.io/rzp/abc' };
  },
}));

import { dispatchInboundToFlows, startFlowForExternalEvent, resumeFlowPendingExecutions } from './engine';
import { CHECKOUT_RECOVERY_SNAPSHOT as preset } from './checkout-recovery-preset';
import { syncShopifyOrderPayment } from '@/lib/payments/shopify-order-sync';

function database(tables: Record<string, Row[]>) {
  let sequence = 0;
  const read = (row: Row, key: string) => {
    const [column, field] = key.split('->>');
    return field ? (row[column!] as Row | undefined)?.[field] : row[column!];
  };
  const from = (table: string) => {
    const filters: Array<(r: Row) => boolean> = [];
    let patch: Row | undefined;
    let inserted: Row | undefined;
    let remove = false;
    let head = false;
    const execute = () => {
      const rows = (tables[table] ??= []);
      let selected: Row[];
      if (inserted) {
        const duplicate =
          (table === 'shopify_checkout_recoveries' &&
            rows.some((r) => r.checkout_id === inserted!.checkout_id)) ||
          (table === 'flow_runs' && rows.some((r) => r.id === inserted!.id));
        if (duplicate)
          return { data: null, error: { code: '23505', message: 'duplicate' }, count: 0 };
        const row: Row = {
          id: `${table}-${++sequence}`,
          status: 'pending',
          vars: {},
          reprompt_count: 0,
          started_at: new Date(Date.now() - 1000).toISOString(),
          last_advanced_at: new Date().toISOString(),
          payment_request_id: null,
          shopify_order_id: null,
          draft_order_id: null,
          shopify_sync_attempts: 0,
          ...inserted,
        };
        rows.push(row);
        inserted = undefined;
        selected = [row];
        filters.length = 0;
      } else {
        selected = rows.filter((r) => filters.every((f) => f(r)));
        if (patch) selected.forEach((r) => Object.assign(r, structuredClone(patch)));
        if (remove) tables[table] = rows.filter((r) => !selected.includes(r));
      }
      return {
        data: head ? null : structuredClone(selected),
        error: null,
        count: selected.length,
      };
    };
    const where = (f: (r: Row) => boolean) => {
      filters.push(f);
      return b;
    };
    const one = async () => {
      const r = execute();
      return { ...r, data: r.data?.[0] ?? null };
    };
    const b: Row & Record<string, unknown> = {
      select: (_c?: string, options?: { head?: boolean }) => {
        head = !!options?.head;
        return b;
      },
      eq: (k: string, v: unknown) => where((r) => read(r, k) === v),
      neq: (k: string, v: unknown) => where((r) => read(r, k) !== v),
      is: (k: string, v: unknown) => where((r) => (read(r, k) ?? null) === v),
      in: (k: string, v: unknown[]) => where((r) => v.includes(read(r, k))),
      lte: (k: string, v: string) => where((r) => String(read(r, k)) <= v),
      not: (k: string) => where((r) => read(r, k) != null),
      filter: (k: string, _o: string, v: unknown) => where((r) => read(r, k) === v),
      order: () => b,
      limit: () => b,
      insert: (v: Row) => ((inserted = v), b),
      update: (v: Row) => ((patch = v), b),
      delete: () => ((remove = true), b),
      single: one,
      maybeSingle: one,
      then: (resolve: (v: unknown) => unknown) => Promise.resolve(resolve(execute())),
    };
    return b;
  };
  const rpc = async (name: string, args: Row) => {
    // Stands in for the SQL function covered by checkout-recovery.integration.test.ts.
    if (name === 'resume_checkout_payment') {
      const payment = tables.flow_payment_requests!.find((p) => p.id === args.p_request_id)!;
      const recovery = tables.shopify_checkout_recoveries![0]!;
      const config = payment.config as Row;
      const run = tables.flow_runs!.find((r) => r.id === payment.flow_run_id)!;
      (tables.flow_pending_executions ??= []).push({
        id: `resume-${++sequence}`,
        status: 'pending',
        execution_kind: 'wait',
        run_at: new Date(0).toISOString(),
        flow_run_id: run.id,
        flow_id: run.flow_id,
        source_node_key: run.current_node_key,
        next_node_key: recovery.status === 'placed' ? config.paid_next : config.failed_next,
        vars: { ...(run.vars as Row), order_number: recovery.order_name },
      });
    }
    return { data: null, error: null };
  };
  return { from, rpc };
}

function world(options: { currency?: string; noAddress?: boolean } = {}) {
  const account = 'brand-1';
  const phone = '+919876543210';
  const flow = {
    id: 'flow-1',
    account_id: account,
    user_id: 'user-1',
    status: 'active',
    created_at: new Date().toISOString(),
    ...preset,
  } as unknown as FlowRow;
  const address = {
    first_name: 'Test',
    address1: '12 Test Road',
    city: 'Bengaluru',
    province: 'Karnataka',
    zip: '560001',
    country_code: 'IN',
  };
  const tables: Record<string, Row[]> = {
    flows: [flow as unknown as Row],
    flow_nodes: preset.nodes.map((n) => ({ ...n, flow_id: 'flow-1' })),
    contacts: [{ id: 'contact-1', account_id: account, phone, name: 'Test' }],
    conversations: [{ id: 'conversation-1', account_id: account, status: 'open' }],
    shopify_config: [
      { account_id: account, status: 'connected', shop_domain: 'test.myshopify.com', access_token: 't' },
    ],
    account_payment_connections: [
      { account_id: account, enabled: true, key_id: 'k', key_secret_encrypted: 's', webhook_secret_encrypted: 'w' },
    ],
    message_templates: [
      {
        account_id: account,
        name: 'recovery_payment_request',
        language: 'en_US',
        status: 'APPROVED',
        buttons: [{ type: 'URL', text: 'Pay now', url: 'https://rzp.io/{{1}}' }],
      },
    ],
    shopify_pending_checkouts: [
      {
        account_id: account,
        checkout_id: 'checkout-1',
        contact_id: 'contact-1',
        status: 'sent',
        created_at: new Date(Date.now() - 3600000).toISOString(),
        payload: {
          currency: options.currency ?? 'INR',
          total_price: '250.00',
          phone,
          line_items: [{ variant_id: 1234, quantity: 2 }],
          shipping_lines: [{ price: '50.00' }],
          shipping_address: options.noAddress ? { country_code: 'IN' } : address,
        },
      },
    ],
  };
  h.db = database(tables);
  const shop = {
    orders: [] as Row[],
    completed: false,
    terms: false,
    address: {
      firstName: 'Test', lastName: '', address1: '12 Test Road', address2: '',
      city: 'Bengaluru', province: 'Karnataka', zip: '560001', countryCodeV2: 'IN', phone,
    } as Row,
  };
  const draft = () => ({
    id: 'gid://shopify/DraftOrder/1',
    totalPriceSet: { shopMoney: { amount: '250.00', currencyCode: 'INR' } },
    order: shop.completed ? { id: 'gid://shopify/Order/99', name: '#1099' } : null,
    lineItems: {
      nodes: [{ title: 'Shirt', quantity: 2, variant: { id: 'gid://shopify/ProductVariant/1234' }, customAttributes: [] }],
    },
    shippingAddress: shop.address,
  });
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    const { query, variables } = JSON.parse(String(init.body));
    if (variables?.input?.paymentTerms) shop.terms = true;
    if (variables?.input?.shippingAddress) shop.address = variables.input.shippingAddress;
    const page = { nodes: shop.orders, pageInfo: { hasNextPage: false } };
    let data: Row;
    if (/RecoveryJourneyOrders|RecoveryRecentOrders/.test(query)) data = { orders: page };
    else if (query.includes('RecoveryDraftSource'))
      data = { draftOrder: { tags: [], customAttributes: [] } };
    else if (query.includes('RecoveryCustomerByPhone'))
      data = { customerByIdentifier: { id: 'gid://shopify/Customer/1' } };
    else if (query.includes('RecoveryPaymentTerms'))
      data = { paymentTermsTemplates: [{ id: 'gid://shopify/PaymentTermsTemplate/9' }] };
    else if (query.includes('RecoveryDraftTerms'))
      data = { draftOrder: { paymentTerms: shop.terms ? { id: 'terms' } : null } };
    else if (query.includes('RecoveryInventory'))
      data = {
        nodes: [{ id: 'gid://shopify/ProductVariant/1234', inventoryQuantity: 9, inventoryPolicy: 'DENY', inventoryItem: { tracked: true }, product: { status: 'ACTIVE' } }],
      };
    else if (query.includes('mutation CompleteRecoveryDraft')) {
      shop.completed = true;
      data = { draftOrderComplete: { draftOrder: draft(), userErrors: [] } };
    } else if (query.includes('mutation ReserveRecoveryDraft'))
      data = { draftOrderUpdate: { draftOrder: draft(), userErrors: [] } };
    else if (query.includes('mutation RecoveryDraft'))
      data = { draftOrderCreate: { draftOrder: draft(), userErrors: [] } };
    else data = { draftOrder: draft() };
    return new Response(JSON.stringify({ data }));
  });
  return { tables, shop, flow };
}

let message = 0;
const inbound = (body: Row) =>
  dispatchInboundToFlows({
    accountId: 'brand-1',
    userId: 'user-1',
    contactId: 'contact-1',
    conversationId: 'conversation-1',
    isFirstInboundMessage: false,
    message: { meta_message_id: `in-${++message}`, ...body },
  } as never);
const tap = (id: string) => inbound({ kind: 'interactive_reply', reply_id: id, reply_title: id });
const say = (text: string) => inbound({ kind: 'text', text });

async function start(flow: FlowRow) {
  await startFlowForExternalEvent({
    flow,
    contactId: 'contact-1',
    conversationId: 'conversation-1',
    initialVars: { checkout_id: 'checkout-1', checkout_url: 'https://shop.example/c/1', order_total: '250.00' },
  });
}
const run = (t: Record<string, Row[]>) => t.flow_runs![0]!;
const last = () => h.sent.at(-1);

async function pay(t: Record<string, Row[]>) {
  const payment = t.flow_payment_requests![0]!;
  payment.status = 'paid';
  payment.shopify_sync_next_at = new Date(0).toISOString();
  await syncShopifyOrderPayment(h.db as never, String(payment.id));
  await resumeFlowPendingExecutions();
}

const newAddress = () =>
  inbound({
    kind: 'address_reply',
    formatted: '44 New Street, Mysuru 570001',
    values: {
      name: 'Asha Rao', phone_number: '9876500000', in_pin_code: '570001',
      address: '44 New Street', city: 'Mysuru', state: 'Karnataka',
    },
  });
const links = () => h.gateway.filter((p) => p === 'payment_links').length;

beforeEach(() => {
  h.sent.length = 0;
  h.gateway.length = 0;
  h.paidAtGateway = false;
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('COD or UPI recovery, end to end', () => {
  it('shows the address after the COD tap and orders only on confirmation', async () => {
    const w = world();
    await start(w.flow);
    expect(last()).toBe('template: recovery_payment_choice_v2');
    await tap('Cash on Delivery');
    expect(last()).toContain('12 Test Road');
    expect(last()).toContain('Payment: Cash on Delivery');
    expect(w.shop.completed).toBe(false);
    await tap('confirm_cod');
    expect(last()).toContain('Your COD order #1099 has been placed. Pay INR 250.00');
    expect(run(w.tables).status).toBe('completed');
  });

  it('changes the address through the form before a COD order', async () => {
    const w = world();
    await start(w.flow);
    await tap('Cash on Delivery');
    await tap('change_address');
    expect(last()).toBe('address form');
    await newAddress();
    expect(last()).toContain('44 New Street');
    expect(last()).toContain('Payment: Cash on Delivery');
    expect(w.shop.address).toMatchObject({ address1: '44 New Street', city: 'Mysuru', zip: '570001' });
    expect(w.shop.completed).toBe(false);
    await tap('confirm_cod');
    expect(last()).toContain('Your COD order #1099 has been placed');
  });

  it('confirms the address, then collects UPI and places the order', async () => {
    const w = world();
    await start(w.flow);
    await tap('Pay by UPI');
    expect(last()).toContain('Payment: UPI');
    expect(links()).toBe(0);
    await tap('confirm_upi');
    expect(last()).toBe('template: recovery_payment_request');
    await pay(w.tables);
    expect(last()).toContain('Payment received. Your order #1099');
    expect(run(w.tables).status).toBe('completed');
  });

  it('changes the address before a UPI payment', async () => {
    const w = world();
    await start(w.flow);
    await tap('Pay by UPI');
    await tap('change_address');
    await newAddress();
    expect(last()).toContain('44 New Street');
    expect(last()).toContain('Payment: UPI');
    await tap('confirm_upi');
    await pay(w.tables);
    expect(w.shop.address).toMatchObject({ city: 'Mysuru' });
    expect(last()).toContain('Payment received');
  });

  it('asks for the address when the checkout has none', async () => {
    const w = world({ noAddress: true });
    await start(w.flow);
    await tap('Cash on Delivery');
    expect(last()).toBe('address form');
    await newAddress();
    expect(last()).toContain('44 New Street');
    await tap('confirm_cod');
    expect(last()).toContain('has been placed');
  });

  it('switches from a live UPI link to COD after cancelling the link', async () => {
    const w = world();
    await start(w.flow);
    await tap('Pay by UPI');
    await tap('confirm_upi');
    await tap('Cash on Delivery');
    expect(h.gateway).toContain('payment_links/plink_1/cancel');
    expect(last()).toContain('Payment: Cash on Delivery');
    await tap('confirm_cod');
    expect(last()).toContain('Your COD order #1099 has been placed');
  });

  it('can go back to UPI after switching to COD', async () => {
    const w = world();
    await start(w.flow);
    await tap('Pay by UPI');
    await tap('confirm_upi');
    await tap('Cash on Delivery');
    await tap('Pay by UPI');
    await tap('confirm_upi');
    expect(links()).toBe(2);
    expect(run(w.tables)).toMatchObject({ status: 'waiting', current_node_key: 'collect_checkout_payment' });
  });

  it('keeps UPI when the link can no longer be cancelled', async () => {
    const w = world();
    await start(w.flow);
    await tap('Pay by UPI');
    await tap('confirm_upi');
    h.paidAtGateway = true;
    await tap('Cash on Delivery');
    expect(last()).toContain('already in progress');
    expect(run(w.tables)).toMatchObject({ status: 'waiting', current_node_key: 'collect_checkout_payment' });
    await pay(w.tables);
    expect(last()).toContain('Payment received');
  });

  it('ignores a repeat UPI tap while the link is open', async () => {
    const w = world();
    await start(w.flow);
    await tap('Pay by UPI');
    await tap('confirm_upi');
    const sent = h.sent.length;
    await tap('Pay by UPI');
    expect(h.sent).toHaveLength(sent);
    expect(links()).toBe(1);
  });

  it('offers a new link when the UPI link expires', async () => {
    const w = world();
    await start(w.flow);
    await tap('Pay by UPI');
    await tap('confirm_upi');
    const r = run(w.tables);
    w.tables.flow_payment_requests![0]!.status = 'expired';
    r.status = 'waiting';
    w.tables.flow_pending_executions = [
      {
        id: 'expiry', status: 'pending', execution_kind: 'wait', run_at: new Date(0).toISOString(),
        flow_run_id: r.id, flow_id: r.flow_id, source_node_key: r.current_node_key,
        next_node_key: 'payment_expired', vars: r.vars,
      },
    ];
    await resumeFlowPendingExecutions();
    expect(last()).toContain('expired. Would you like to try again?');
    await tap('new_link');
    await tap('confirm_upi');
    expect(links()).toBe(2);
    expect(last()).toBe('template: recovery_payment_request');
  });

  it('says where the cart is on "Not now"', async () => {
    const w = world();
    await start(w.flow);
    await tap('Cash on Delivery');
    await tap('cancel_recovery');
    expect(last()).toContain('your cart is saved');
    expect(last()).toContain('https://shop.example/c/1');
    expect(w.shop.completed).toBe(false);
  });

  it('leaves typed questions to the inbox or AI at every step', async () => {
    const w = world();
    await start(w.flow);
    expect((await say('is this cotton?')).consumed).toBe(false);
    await tap('Cash on Delivery');
    const sent = h.sent.length;
    expect((await say('what size?')).consumed).toBe(false);
    expect(h.sent).toHaveLength(sent);
    await tap('confirm_cod');
    expect(last()).toContain('has been placed');
  });

  it('takes a question from the first message and still orders afterwards', async () => {
    const w = world();
    await start(w.flow);
    await tap('I have a question');
    expect(last()).toContain('please type your question');
    const sent = h.sent.length;
    expect((await say('will it shrink?')).consumed).toBe(false);
    expect(h.sent).toHaveLength(sent);
    await tap('ask_cod');
    await tap('confirm_cod');
    expect(last()).toContain('Your COD order #1099 has been placed');
  });

  it('keeps the first message buttons working after a question', async () => {
    const w = world();
    await start(w.flow);
    await tap('I have a question');
    await tap('Pay by UPI');
    expect(last()).toContain('Payment: UPI');
  });

  it('sends an unsupported cart to checkout', async () => {
    const w = world({ currency: 'USD' });
    await start(w.flow);
    await tap('Cash on Delivery');
    expect(last()).toContain('https://shop.example/c/1');
  });

  it('asks again instead of failing when COD is confirmed after the quote aged', async () => {
    const w = world();
    await start(w.flow);
    await tap('Cash on Delivery');
    w.tables.shopify_checkout_recoveries![0]!.quoted_at = new Date(Date.now() - 16 * 60_000).toISOString();
    await tap('confirm_cod');
    expect(w.shop.completed).toBe(false);
    expect(h.sent.at(-2)).toContain('confirm once more');
    await tap('confirm_cod');
    expect(last()).toContain('Your COD order #1099 has been placed');
  });

  it('accepts a UPI confirmation long after the summary', async () => {
    const w = world();
    await start(w.flow);
    await tap('Pay by UPI');
    w.tables.shopify_checkout_recoveries![0]!.quoted_at = new Date(Date.now() - 3600_000).toISOString();
    await tap('confirm_upi');
    expect(last()).toBe('template: recovery_payment_request');
  });

  it('tells a customer who already ordered not to order again', async () => {
    const w = world();
    await start(w.flow);
    w.shop.orders = [
      { createdAt: new Date().toISOString(), phone: '+919876543210', cancelledAt: null, shippingAddress: null },
    ];
    await tap('Cash on Delivery');
    expect(last()).toContain('There is no need to place another order');
  });
});
