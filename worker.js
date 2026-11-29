import { handleAiProxy, isMessagesRequest } from './ai-translate.js';

const SUPABASE_URL = 'https://hjwkycknjiyvrxbcejet.supabase.co';
// Public anon key, same value the dashboard already ships. Not a secret.
const SUPABASE_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Imhqd2t5Y2tuaml5dnJ4YmNlamV0Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzQ4Njc3MjUsImV4cCI6MjA5MDQ0MzcyNX0.qmdp--Zw24bBlHqsXrQfFiIEv_ux0k9-1NE4RH_Ldb8';
const ORDER_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function jsonResponse(data, status) {
  return new Response(JSON.stringify(data), {
    status: status || 200,
    headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' },
  });
}

export function moneyToCents(value) {
  const n = typeof value === 'number' ? value : parseFloat(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.round(n * 100);
}

export function recordedRefundedCents(order) {
  if (!order) return 0;
  const raw = order.refunded_cents;
  if (raw !== null && raw !== undefined && raw !== '') {
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 0) return Math.round(n);
  }
  return moneyToCents(order.refunded_amount);
}

// stripeUnrefundedCents is null when Stripe's charge could not be read.
// The cap is the lower of the order balance and what Stripe can still refund.
export function remainingRefundableCents(orderTotalCents, recordedCents, stripeUnrefundedCents) {
  const fromOrder = Math.max(0, (orderTotalCents || 0) - Math.max(0, recordedCents || 0));
  if (stripeUnrefundedCents === null || stripeUnrefundedCents === undefined || !Number.isFinite(Number(stripeUnrefundedCents))) {
    return fromOrder;
  }
  return Math.min(fromOrder, Math.max(0, Math.round(Number(stripeUnrefundedCents))));
}

// null refunds the remaining balance. Anything else must be a positive integer of cents.
export function parseRefundAmountCents(amountCents, remaining) {
  if (amountCents === null) {
    if (remaining <= 0) return { error: 'This order is already fully refunded.' };
    return { cents: remaining };
  }
  if (typeof amountCents !== 'number' || !Number.isInteger(amountCents) || amountCents <= 0) {
    return { error: 'amountCents must be a positive whole number of cents, or null to refund the remaining balance.' };
  }
  if (remaining <= 0) return { error: 'This order is already fully refunded.' };
  if (amountCents > remaining) {
    return { error: 'Amount exceeds the remaining refundable balance of $' + (remaining / 100).toFixed(2) + '.' };
  }
  return { cents: amountCents };
}

export function refundOrderStatus(refundedCents, orderTotalCents, chargeFullyRefunded) {
  if (chargeFullyRefunded || (orderTotalCents > 0 && refundedCents >= orderTotalCents)) return 'refunded';
  if (refundedCents > 0) return 'partially_refunded';
  return 'paid';
}

export function refundIdempotencyKey(orderId, recordedCents, amountCents) {
  return 'hh-refund-' + orderId + '-' + recordedCents + '-' + amountCents;
}

function stripeErrorMessage(data) {
  if (data && typeof data.error === 'string' && data.error) return data.error;
  if (data && data.error && typeof data.error.message === 'string' && data.error.message) return data.error.message;
  return 'Stripe request failed.';
}

function restErrorMessage(data) {
  if (!data) return 'Request failed.';
  if (typeof data.message === 'string' && data.message) return data.message;
  if (typeof data.error === 'string' && data.error) return data.error;
  if (data.error && typeof data.error.message === 'string') return data.error.message;
  return 'Request failed.';
}

function serviceHeaders(env, extra) {
  return Object.assign({
    apikey: env.SUPABASE_SERVICE_KEY,
    authorization: 'Bearer ' + env.SUPABASE_SERVICE_KEY,
  }, extra || {});
}

async function readJson(res) {
  const text = await res.text();
  if (!text) return null;
  try { return JSON.parse(text); } catch (e) { return { message: text }; }
}

async function stripeRequest(env, accountId, path, options) {
  const opts = options || {};
  const headers = { Authorization: 'Bearer ' + env.STRIPE_SECRET_KEY };
  if (accountId) headers['Stripe-Account'] = accountId;
  if (opts.params) headers['Content-Type'] = 'application/x-www-form-urlencoded';
  if (opts.idempotencyKey) headers['Idempotency-Key'] = opts.idempotencyKey;
  const res = await fetch('https://api.stripe.com' + path, {
    method: opts.method || 'GET',
    headers,
    body: opts.params ? opts.params.toString() : undefined,
  });
  const data = await readJson(res);
  return { ok: res.ok, status: res.status, data };
}

function chargeFromPaymentIntent(pi) {
  if (!pi || typeof pi !== 'object') return { id: null, charge: null };
  const latest = pi.latest_charge;
  if (latest && typeof latest === 'object') return { id: latest.id || null, charge: latest };
  if (typeof latest === 'string') return { id: latest, charge: null };
  const list = pi.charges && Array.isArray(pi.charges.data) ? pi.charges.data : [];
  if (list[0] && typeof list[0] === 'object') return { id: list[0].id || null, charge: list[0] };
  return { id: null, charge: null };
}

function unrefundedCentsOf(charge) {
  if (!charge || typeof charge !== 'object' || !Number.isFinite(Number(charge.amount))) return null;
  const amount = Number(charge.amount);
  const refunded = Number(charge.amount_refunded || 0);
  return Math.max(0, amount - (Number.isFinite(refunded) ? refunded : 0));
}

function chargeFullyRefunded(charge) {
  if (!charge || typeof charge !== 'object') return false;
  if (charge.refunded === true) return true;
  const amount = Number(charge.amount);
  const refunded = Number(charge.amount_refunded || 0);
  return Number.isFinite(amount) && amount > 0 && refunded >= amount;
}

async function loadRefundablePayment(env, accountId, order) {
  let paymentIntentId = typeof order.stripe_payment_intent_id === 'string' && order.stripe_payment_intent_id.indexOf('pi_') === 0
    ? order.stripe_payment_intent_id
    : null;

  if (!paymentIntentId) {
    const sessionId = order.stripe_session_id;
    if (typeof sessionId !== 'string' || sessionId.indexOf('cs_') !== 0) {
      return { error: 'This order has no card payment to refund.', status: 400 };
    }
    const sessionRes = await stripeRequest(
      env,
      accountId,
      '/v1/checkout/sessions/' + encodeURIComponent(sessionId) + '?expand[0]=payment_intent'
    );
    if (!sessionRes.ok) return { error: stripeErrorMessage(sessionRes.data), status: sessionRes.status || 400 };
    const pi = sessionRes.data && sessionRes.data.payment_intent;
    if (!pi) return { error: 'This checkout has no payment to refund.', status: 400 };
    paymentIntentId = typeof pi === 'string' ? pi : pi.id;
    if (!paymentIntentId) return { error: 'This checkout has no payment to refund.', status: 400 };
  }

  let piRes = await stripeRequest(
    env,
    accountId,
    '/v1/payment_intents/' + encodeURIComponent(paymentIntentId) + '?expand[0]=latest_charge'
  );
  if (!piRes.ok) {
    const plain = await stripeRequest(env, accountId, '/v1/payment_intents/' + encodeURIComponent(paymentIntentId));
    if (!plain.ok) return { error: stripeErrorMessage(piRes.data), status: piRes.status || 400 };
    piRes = plain;
  }
  const found = chargeFromPaymentIntent(piRes.data);
  let charge = found.charge;
  if (!charge && found.id) {
    const chargeRes = await stripeRequest(env, accountId, '/v1/charges/' + encodeURIComponent(found.id));
    if (!chargeRes.ok) return { error: stripeErrorMessage(chargeRes.data), status: chargeRes.status || 400 };
    charge = chargeRes.data;
  }
  return { paymentIntentId, charge };
}

async function saveOrderRefund(env, orderId, patch) {
  const res = await fetch(SUPABASE_URL + '/rest/v1/orders?id=eq.' + encodeURIComponent(orderId), {
    method: 'PATCH',
    headers: serviceHeaders(env, { 'Content-Type': 'application/json', Prefer: 'return=representation' }),
    body: JSON.stringify(patch),
  });
  const data = await readJson(res);
  if (!res.ok) return { ok: false, error: restErrorMessage(data) };
  if (!Array.isArray(data) || !data.length) return { ok: false, error: 'The refund was not saved on the order.' };
  return { ok: true, order: data[0] };
}

async function callerMayRefund(env, userId, hostId) {
  if (String(userId).toLowerCase() === String(hostId).toLowerCase()) return true;
  const url = SUPABASE_URL + '/rest/v1/host_links?owner_host_id=eq.' + encodeURIComponent(hostId)
    + '&linked_host_id=eq.' + encodeURIComponent(userId)
    + '&role=eq.admin&accepted=eq.true&select=id&limit=1';
  const res = await fetch(url, { headers: serviceHeaders(env) });
  if (!res.ok) return false;
  const rows = await readJson(res);
  return Array.isArray(rows) && rows.length > 0;
}

// Direct charge on the host's Connect account. The browser sends only orderId
// and amountCents. Session and account ids are read here, never from the client.
async function handleProcessRefund(request, env, body) {
  const token = String(request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '').trim();
  if (!token) return jsonResponse({ ok: false, error: 'Sign in required.' }, 401);

  const userRes = await fetch(SUPABASE_URL + '/auth/v1/user', {
    headers: { apikey: SUPABASE_ANON_KEY, authorization: 'Bearer ' + token },
  });
  const user = await readJson(userRes);
  if (!userRes.ok || !user || !user.id) return jsonResponse({ ok: false, error: 'Sign in required.' }, 401);

  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return jsonResponse({ ok: false, error: 'Expected a JSON object with orderId and amountCents.' }, 400);
  }
  if (!Object.prototype.hasOwnProperty.call(body, 'orderId') || !Object.prototype.hasOwnProperty.call(body, 'amountCents')) {
    return jsonResponse({ ok: false, error: 'orderId and amountCents are required. amountCents may be null to refund the remaining balance.' }, 400);
  }
  const orderId = String(body.orderId || '');
  if (!ORDER_ID_RE.test(orderId)) return jsonResponse({ ok: false, error: 'orderId must be the order id.' }, 400);

  if (!env.SUPABASE_SERVICE_KEY || !env.STRIPE_SECRET_KEY) {
    return jsonResponse({ ok: false, error: 'Refunds are not configured on the server.' }, 500);
  }

  const orderRes = await fetch(
    SUPABASE_URL + '/rest/v1/orders?id=eq.' + encodeURIComponent(orderId)
      + '&select=id,host_id,total,status,stripe_session_id,stripe_payment_intent_id,stripe_refund_id,refunded_cents,refunded_amount,refunded_at&limit=1',
    { headers: serviceHeaders(env) }
  );
  const orderRows = await readJson(orderRes);
  if (!orderRes.ok) return jsonResponse({ ok: false, error: restErrorMessage(orderRows) }, 500);
  const order = Array.isArray(orderRows) ? orderRows[0] : null;
  if (!order) return jsonResponse({ ok: false, error: 'Order not found.' }, 404);
  if (!order.host_id) return jsonResponse({ ok: false, error: 'This order has no host.' }, 400);

  const allowed = await callerMayRefund(env, user.id, order.host_id);
  if (!allowed) return jsonResponse({ ok: false, error: 'You do not have permission to refund this order.' }, 403);

  const hostRes = await fetch(
    SUPABASE_URL + '/rest/v1/hosts?id=eq.' + encodeURIComponent(order.host_id) + '&select=id,stripe_account_id&limit=1',
    { headers: serviceHeaders(env) }
  );
  const hostRows = await readJson(hostRes);
  if (!hostRes.ok) return jsonResponse({ ok: false, error: restErrorMessage(hostRows) }, 500);
  const host = Array.isArray(hostRows) ? hostRows[0] : null;
  const accountId = host && typeof host.stripe_account_id === 'string' ? host.stripe_account_id : '';
  if (accountId.indexOf('acct_') !== 0) {
    return jsonResponse({ ok: false, error: 'This store has no Stripe account connected.' }, 400);
  }

  const payment = await loadRefundablePayment(env, accountId, order);
  if (payment.error) return jsonResponse({ ok: false, error: payment.error }, payment.status || 400);

  const charge = payment.charge;
  if (charge && charge.currency && charge.currency !== 'aud') {
    return jsonResponse({ ok: false, error: 'This payment is in ' + charge.currency + ', not AUD, so it was not refunded.' }, 400);
  }

  const orderTotalCents = moneyToCents(order.total);
  const recordedCents = recordedRefundedCents(order);
  const stripeUnrefunded = unrefundedCentsOf(charge);
  const remaining = remainingRefundableCents(orderTotalCents, recordedCents, stripeUnrefunded);

  if (remaining <= 0) {
    if (charge && chargeFullyRefunded(charge)) {
      const refundedCents = Number.isFinite(Number(charge.amount_refunded)) && Number(charge.amount_refunded) > 0
        ? Number(charge.amount_refunded)
        : Number(charge.amount) || orderTotalCents;
      const saved = await saveOrderRefund(env, order.id, {
        stripe_payment_intent_id: payment.paymentIntentId,
        refunded_cents: refundedCents,
        refunded_amount: (refundedCents / 100).toFixed(2),
        refunded_at: order.refunded_at || new Date().toISOString(),
        status: 'refunded',
      });
      if (!saved.ok) {
        return jsonResponse({ ok: false, error: 'This payment has already been fully refunded, but the order could not be updated: ' + saved.error, status: 'refunded' }, 500);
      }
    }
    return jsonResponse({
      ok: false,
      error: 'This payment has already been fully refunded.',
      refund_id: order.stripe_refund_id || null,
      status: 'refunded',
    }, 400);
  }

  const parsed = parseRefundAmountCents(body.amountCents, remaining);
  if (parsed.error) return jsonResponse({ ok: false, error: parsed.error }, 400);

  const params = new URLSearchParams();
  params.set('payment_intent', payment.paymentIntentId);
  params.set('amount', String(parsed.cents));
  params.set('reason', 'requested_by_customer');
  params.set('metadata[order_id]', order.id);
  params.set('metadata[host_id]', String(order.host_id));

  const refundRes = await stripeRequest(env, accountId, '/v1/refunds', {
    method: 'POST',
    params,
    idempotencyKey: refundIdempotencyKey(order.id, recordedCents, parsed.cents),
  });
  if (!refundRes.ok) {
    return jsonResponse({ ok: false, error: stripeErrorMessage(refundRes.data) }, refundRes.status || 400);
  }

  const refund = refundRes.data || {};
  if (refund.status === 'failed' || refund.status === 'canceled') {
    const reason = refund.failure_reason || refund.status || 'failed';
    return jsonResponse({ ok: false, error: String(reason) }, 400);
  }

  // Prefer the charge's amount_refunded after the refund. If that read is stale
  // or missing, add this refund once. A retry of the same Stripe refund
  // (same id already stored, or the same idempotency key) must not add it twice.
  let settled = null;
  const chargeId = typeof refund.charge === 'string' ? refund.charge : (refund.charge && refund.charge.id);
  if (chargeId) {
    const again = await stripeRequest(env, accountId, '/v1/charges/' + encodeURIComponent(chargeId));
    if (again.ok) settled = again.data;
  }
  const thisAmount = Number(refund.amount) || parsed.cents;
  const alreadyRecorded = order.stripe_refund_id === refund.id;
  const fromBooks = alreadyRecorded ? recordedCents : recordedCents + thisAmount;
  const fromCharge = settled && Number.isFinite(Number(settled.amount_refunded)) ? Number(settled.amount_refunded) : null;
  const refundedCents = fromCharge === null ? fromBooks : Math.max(fromCharge, fromBooks);

  const status = refundOrderStatus(refundedCents, orderTotalCents || (settled ? Number(settled.amount) : 0), chargeFullyRefunded(settled));
  const saved = await saveOrderRefund(env, order.id, {
    stripe_payment_intent_id: payment.paymentIntentId,
    stripe_refund_id: refund.id,
    refunded_cents: refundedCents,
    refunded_amount: (refundedCents / 100).toFixed(2),
    refunded_at: new Date().toISOString(),
    status,
  });
  if (!saved.ok) {
    return jsonResponse({
      ok: false,
      error: 'Stripe refund ' + refund.id + ' succeeded, but saving it on the order failed: ' + saved.error + '. Retrying the same refund will not refund the card again.',
      refund_id: refund.id,
      status: refund.status || null,
    }, 500);
  }

  console.log('process-refund', order.id, refund.id, status);
  return jsonResponse({
    ok: true,
    refund_id: refund.id,
    status,
    amount_cents: Number(refund.amount) || parsed.cents,
  });
}

// ── DAILY STORE RECONCILIATION ──
// Compares paid Stripe Checkout Sessions on every connected host account with
// saved orders (orders.stripe_session_id). Any paid session with no order, or
// any account that can't be checked, is emailed to hello@stayable.co.
// Read-only on Stripe and Supabase. Runs from the existing daily cron.
export async function reconcileStoreOrders(env, options = {}) {
  const supabaseUrl = 'https://hjwkycknjiyvrxbcejet.supabase.co';
  const nowSec = Math.floor((options.now || Date.now()) / 1000);
  const since = nowSec - (options.lookbackHours || 48) * 3600;
  const until = nowSec - 30 * 60; // give the webhook 30 minutes
  const sh = { 'apikey': env.SUPABASE_SERVICE_KEY, 'Authorization': `Bearer ${env.SUPABASE_SERVICE_KEY}` };
  const hr = await fetch(`${supabaseUrl}/rest/v1/hosts?stripe_connected=eq.true&stripe_account_id=like.acct_*&select=id,username,stripe_account_id`, { headers: sh });
  const hosts = await hr.json();
  if (!hr.ok || !Array.isArray(hosts)) throw new Error('reconcile: hosts read failed ' + hr.status);
  const missing = [];
  const errors = [];
  let checked = 0;
  for (const h of hosts) {
    let after = '';
    for (let page = 0; page < 5; page++) {
      const q = new URLSearchParams({ limit: '100', 'created[gte]': String(since), 'created[lte]': String(until), status: 'complete' });
      if (after) q.set('starting_after', after);
      let j = {};
      const r = await fetch('https://api.stripe.com/v1/checkout/sessions?' + q.toString(), {
        headers: { 'Authorization': `Bearer ${env.STRIPE_SECRET_KEY}`, 'Stripe-Account': h.stripe_account_id }
      });
      try { j = await r.json(); } catch (e) {}
      if (!r.ok) { errors.push(`${h.username} (${h.stripe_account_id}): Stripe ${r.status} ${(j.error && j.error.message) || ''}`); break; }
      const data = Array.isArray(j.data) ? j.data : [];
      const paid = data.filter(s => s.mode === 'payment' && s.payment_status === 'paid');
      if (paid.length) {
        const ids = paid.map(s => s.id);
        const or = await fetch(`${supabaseUrl}/rest/v1/orders?select=stripe_session_id&stripe_session_id=in.(${ids.map(encodeURIComponent).join(',')})`, { headers: sh });
        let rows = null;
        try { rows = await or.json(); } catch (e) {}
        if (!or.ok || !Array.isArray(rows)) { errors.push(`${h.username}: orders read failed ${or.status}`); break; }
        const have = new Set(rows.map(x => x.stripe_session_id));
        for (const s of paid) {
          checked++;
          if (!have.has(s.id)) {
            missing.push({ host: h.username, account: h.stripe_account_id, id: s.id,
              amount: ((s.amount_total || 0) / 100).toFixed(2) + ' ' + String(s.currency || '').toUpperCase(),
              email: (s.customer_details && s.customer_details.email) || s.customer_email || '',
              name: (s.customer_details && s.customer_details.name) || '',
              paid: new Date((s.created || 0) * 1000).toISOString() });
          }
        }
      }
      if (!j.has_more || !data.length) break;
      after = data[data.length - 1].id;
    }
  }
  console.log('Store reconcile:', hosts.length, 'hosts,', checked, 'paid sessions,', missing.length, 'missing,', errors.length, 'errors');
  if ((missing.length || errors.length) && !options.dryRun) {
    const esc = v => String(v == null ? '' : v).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    const rowsHtml = missing.map(m => `<li>${esc(m.host)}: ${esc(m.amount)} — ${esc(m.name)} ${esc(m.email)} — paid ${esc(m.paid)} — session ${esc(m.id)} (account ${esc(m.account)})</li>`).join('');
    const errHtml = errors.map(e => `<li>${esc(e)}</li>`).join('');
    await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${env.RESEND_API_KEY}` },
      body: JSON.stringify({
        from: 'Hostie Hub <hello@hostiehub.com.au>',
        to: 'hello@stayable.co',
        subject: missing.length
          ? `⚠️ Hostie Hub: ${missing.length} paid order${missing.length === 1 ? '' : 's'} missing from the store`
          : '⚠️ Hostie Hub: daily order check could not complete',
        html: '<p>Daily check of paid Stripe Checkout Sessions (last 48 hours) against saved Hostie Hub orders.</p>' +
          (missing.length ? '<p><strong>Paid in Stripe but no order saved:</strong></p><ul>' + rowsHtml + '</ul><p>Add each one as an order and look after the guest.</p>' : '') +
          (errors.length ? '<p><strong>Could not check:</strong></p><ul>' + errHtml + '</ul>' : ''),
      }),
    });
  }
  return { hosts: hosts.length, checked, missing, errors };
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'POST', 'Access-Control-Allow-Headers': 'Content-Type, X-Service, Authorization, stripe-signature, X-Proxy-Token' } });
    }

    const service = request.headers.get('X-Service');

    // ── STRIPE WEBHOOK ──
    if (service === 'stripe-webhook' || request.headers.get('stripe-signature')) {
      const body = await request.text();
      const sig = request.headers.get('stripe-signature');

      const encoder = new TextEncoder();
      const parts = sig.split(',');
      const timestamp = parts.find(p => p.startsWith('t=')).split('=')[1];
      const v1 = parts.find(p => p.startsWith('v1=')).split('=')[1];

      const signedPayload = `${timestamp}.${body}`;
      const key = await crypto.subtle.importKey('raw', encoder.encode(env.STRIPE_WEBHOOK_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
      const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(signedPayload));
      const expectedSig = Array.from(new Uint8Array(signature)).map(b => b.toString(16).padStart(2, '0')).join('');

      if (expectedSig !== v1) {
        return new Response('Invalid signature', { status: 400 });
      }

      const event = JSON.parse(body);
      console.log('Stripe webhook event:', event.type);
      const supabaseUrl = 'https://hjwkycknjiyvrxbcejet.supabase.co';

      // ── HOST SUBSCRIPTION — monthly Stripe Billing, reuses hosts.plan / trial_ends_at ──
      // Checkout is created by /api/host-subscription and only when HOSTIE_STRIPE_PRICE_ID
      // is set. Quantity is the host's property count on that tiered volume price.
      // This webhook records the result.
      // Guest checkout (mode=payment) is unchanged and still uses application_fee_amount 0.
      if (event.type === 'customer.subscription.updated' || event.type === 'customer.subscription.deleted' ||
          event.type === 'customer.subscription.created' ||
          (event.type === 'checkout.session.completed' && event.data.object.mode === 'subscription')) {
        const object = event.data.object;
        const kind = object.metadata?.kind || '';
        const hostId = object.metadata?.host_id || object.client_reference_id || '';
        const customerEmail = object.customer_email || object.customer_details?.email || '';
        const subscriptionId = object.subscription || (String(object.object) === 'subscription' ? object.id : null);
        const customerId = object.customer || null;
        const status = object.status || (event.type === 'customer.subscription.deleted' ? 'canceled' : 'active');
        const patch = { plan: 'host', subscription_status: status };
        if (customerId) patch.stripe_customer_id = customerId;
        if (subscriptionId) patch.stripe_subscription_id = subscriptionId;
        if (object.trial_end) patch.trial_ends_at = new Date(object.trial_end * 1000).toISOString();
        if (status === 'canceled' || status === 'unpaid' || event.type === 'customer.subscription.deleted') {
          patch.is_active = false;
        } else if (status === 'active' || status === 'trialing') {
          patch.is_active = true;
        }
        const headers = { 'Content-Type': 'application/json', 'apikey': env.SUPABASE_SERVICE_KEY, 'Authorization': `Bearer ${env.SUPABASE_SERVICE_KEY}`, 'Prefer': 'return=minimal' };
        let filter = '';
        if (hostId) filter = `id=eq.${encodeURIComponent(hostId)}`;
        else if (customerId) filter = `stripe_customer_id=eq.${encodeURIComponent(customerId)}`;
        else if (customerEmail) filter = `email=eq.${encodeURIComponent(customerEmail)}`;
        if (filter && (kind === 'host_monthly' || hostId || event.type.startsWith('customer.subscription'))) {
          const r = await fetch(`${supabaseUrl}/rest/v1/hosts?${filter}`, { method: 'PATCH', headers, body: JSON.stringify(patch) });
          console.log('Host subscription update:', r.status, filter, status);
        }
        return new Response('OK', { status: 200 });
      }

      // ── GUEST ORDER PAYMENT — save order + send emails ──
      if (event.type === 'checkout.session.completed' && event.data.object.mode === 'payment') {
        const session = event.data.object;
        const meta = session.metadata || {};
        const hostId = meta.host_id;
        const guestName = meta.guest_name || 'Guest';
        const guestEmail = meta.guest_email || session.customer_details?.email || '';
        const guestPhone = meta.guest_phone || '';
        const checkin = meta.checkin_date || '';
        const checkout_date = meta.checkout_date || '';
        const propId = meta.property_id || null;
        const propName = meta.property_name || '';
        const notes = meta.notes || '';
        const total = parseFloat(meta.total) || (session.amount_total / 100);
        let items = [];
        let productNotes = {};
        try { items = JSON.parse(meta.items || '[]'); } catch(e) {}
        try { productNotes = JSON.parse(meta.product_notes || '{}'); } catch(e) {}

        if (!hostId) {
          console.warn('No host_id in metadata — order NOT saved. session:', session.id, 'account:', event.account || '', 'amount:', session.amount_total);
          try {
            const amt = ((session.amount_total || 0) / 100).toFixed(2) + ' ' + String(session.currency || '').toUpperCase();
            const who = session.customer_details?.email || session.customer_email || '(no email)';
            await fetch('https://api.resend.com/emails', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${env.RESEND_API_KEY}` },
              body: JSON.stringify({
                from: 'Hostie Hub <hello@hostiehub.com.au>',
                to: 'hello@stayable.co',
                subject: '⚠️ Hostie Hub payment NOT saved as an order — ' + amt,
                html: '<p>A guest paid through a Hostie Hub store, but the payment had no order details (no host_id in the Stripe metadata), so no order was saved and no confirmation emails were sent.</p>' +
                  '<ul><li>Checkout Session: ' + session.id + '</li><li>Connected account: ' + (event.account || '(platform)') + '</li>' +
                  '<li>Amount: ' + amt + '</li><li>Guest email: ' + who + '</li>' +
                  '<li>Paid at: ' + new Date((session.created || 0) * 1000).toISOString() + '</li></ul>' +
                  '<p>Find it in Stripe (Connect → that account → Payments) and add the order by hand.</p>',
              }),
            });
          } catch (e) { console.error('Missing-metadata alert email failed:', e && e.message); }
          return new Response('OK', { status: 200 });
        }

        // Fetch host details for emails
        const hostRes = await fetch(`${supabaseUrl}/rest/v1/hosts?id=eq.${encodeURIComponent(hostId)}&select=email,full_name,store_name,username,notif_emails&limit=1`, {
          headers: { 'apikey': env.SUPABASE_SERVICE_KEY, 'Authorization': `Bearer ${env.SUPABASE_SERVICE_KEY}` }
        });
        const hosts = await hostRes.json();
        const host = hosts?.[0];
        if (!host) {
          console.log('Host not found for id:', hostId);
          return new Response('OK', { status: 200 });
        }

        // Save order to Supabase (unique stripe_session_id: a Stripe retry gets 409 and is skipped)
        const saveRes = await fetch(`${supabaseUrl}/rest/v1/orders`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'apikey': env.SUPABASE_SERVICE_KEY, 'Authorization': `Bearer ${env.SUPABASE_SERVICE_KEY}`, 'Prefer': 'return=minimal' },
          body: JSON.stringify({
            host_id: hostId,
            guest_name: guestName,
            guest_email: guestEmail,
            checkin_date: checkin || null,
            checkout_date: checkout_date || null,
            notes,
            property_id: propId,
            property_name: propName,
            items,
            product_notes: productNotes,
            total,
            status: 'paid',
            stripe_session_id: session.id
          })
        });
        if (saveRes.status === 409) {
          console.log('Order already saved for session', session.id, '— skipping duplicate emails');
          return new Response('OK', { status: 200 });
        }
        if (!saveRes.ok) {
          console.error('Order save FAILED', saveRes.status, (await saveRes.text()).slice(0, 300), 'session:', session.id);
        } else {
          console.log('Order saved for host:', hostId, 'guest:', guestName);
        }

        // Build items HTML rows (used in both emails)
        const itemsHtml = items.map(i => `<tr><td style="padding:10px 0;border-bottom:1px solid #e8e4df;font-size:15px">&#128722; ${i.name}${productNotes[i.name] ? '<div style="font-size:12px;color:#6b7280;margin-top:3px;font-style:italic">&#128203; ' + productNotes[i.name] + '</div>' : ''}</td><td style="padding:10px 0;border-bottom:1px solid #e8e4df;font-size:15px;text-align:right;font-weight:600">$${i.price}</td></tr>`).join('');
        const hostName = host.full_name || host.store_name || 'Host';
        const storeName = host.store_name || host.username || 'your store';

        // ── HOST NOTIFICATION EMAIL ──
        const hostEmailHtml = '<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>' +
          '<body style="margin:0;padding:0;background:#f4f6f5;font-family:Arial,sans-serif;">' +
          '<table width="100%" cellpadding="0" cellspacing="0" style="background:#f4f6f5;padding:40px 20px"><tr><td align="center">' +
          '<table width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%">' +
          '<tr><td style="background:#2C6E6A;border-radius:16px 16px 0 0;padding:32px 40px;text-align:center">' +
          '<div style="font-size:24px;font-weight:700;color:white;font-family:Georgia,serif">Hostie Hub</div></td></tr>' +
          '<tr><td style="background:white;padding:40px;border-radius:0 0 16px 16px;box-shadow:0 4px 20px rgba(0,0,0,0.06)">' +
          '<div style="font-size:28px;margin-bottom:8px">&#128718;</div>' +
          '<h1 style="font-family:Georgia,serif;font-size:24px;font-weight:700;color:#1a1a1a;margin:0 0 8px">New order received!</h1>' +
          '<p style="font-size:15px;color:#6b7280;margin:0 0 32px;line-height:1.6">Hi ' + hostName + ', a guest has just placed an order through your <strong>' + storeName + '</strong> store.</p>' +
          '<div style="background:#f4f6f5;border-radius:12px;padding:20px;margin-bottom:24px">' +
          '<div style="font-size:11px;font-weight:600;letter-spacing:1.5px;text-transform:uppercase;color:#6b7280;margin-bottom:14px">Guest Details</div>' +
          '<table width="100%" cellpadding="0" cellspacing="0">' +
          '<tr><td style="padding:6px 0;font-size:14px;color:#6b7280;width:40%">&#128100; Guest name</td><td style="padding:6px 0;font-size:14px;font-weight:600;color:#1a1a1a">' + guestName + '</td></tr>' +
          (guestEmail ? '<tr><td style="padding:6px 0;font-size:14px;color:#6b7280">&#128231; Email</td><td style="padding:6px 0;font-size:14px;color:#1a1a1a">' + guestEmail + '</td></tr>' : '') +
          '<tr><td style="padding:6px 0;font-size:14px;color:#6b7280">&#128197; Check-in</td><td style="padding:6px 0;font-size:14px;font-weight:600;color:#1a1a1a">' + checkin + '</td></tr>' +
          '<tr><td style="padding:6px 0;font-size:14px;color:#6b7280">&#128197; Check-out</td><td style="padding:6px 0;font-size:14px;font-weight:600;color:#1a1a1a">' + checkout_date + '</td></tr>' +
          (propName ? '<tr><td style="padding:6px 0;font-size:14px;color:#6b7280">&#127968; Property</td><td style="padding:6px 0;font-size:14px;font-weight:600;color:#1a1a1a">' + propName + '</td></tr>' : '') +
          (notes ? '<tr><td style="padding:6px 0;font-size:14px;color:#6b7280;vertical-align:top">&#128172; Notes</td><td style="padding:6px 0;font-size:14px;color:#1a1a1a;font-style:italic">"' + notes + '"</td></tr>' : '') +
          '</table></div>' +
          '<div style="margin-bottom:24px"><div style="font-size:11px;font-weight:600;letter-spacing:1.5px;text-transform:uppercase;color:#6b7280;margin-bottom:14px">Order Items</div>' +
          '<table width="100%" cellpadding="0" cellspacing="0">' + itemsHtml +
          '<tr><td style="padding:14px 0 0;font-size:16px;font-weight:700;color:#1a1a1a">Total</td><td style="padding:14px 0 0;font-size:20px;font-weight:700;color:#2C6E6A;text-align:right;font-family:Georgia,serif">$' + total + '</td></tr>' +
          '</table></div>' +
          '<div style="text-align:center;margin:32px 0 24px"><a href="https://hostiehub.com.au/dashboard.html" style="background:#2C6E6A;color:white;padding:14px 32px;border-radius:50px;text-decoration:none;font-size:15px;font-weight:600;display:inline-block">View in dashboard &#8594;</a></div>' +
          '<p style="font-size:13px;color:#6b7280;text-align:center;margin:0;line-height:1.6">This email was sent by Hostie Hub on behalf of your store.</p>' +
          '</td></tr><tr><td style="padding:24px 0;text-align:center"><div style="font-size:12px;color:#9ca3af">&#169; 2025 Hostie Hub &#183; Made with &#10084;&#65039; in Newcastle, Australia</div></td></tr>' +
          '</table></td></tr></table></body></html>';

        // Send to host
        await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${env.RESEND_API_KEY}` },
          body: JSON.stringify({ from: 'Hostie Hub <hello@hostiehub.com.au>', to: host.email, subject: '&#128718; New order from ' + guestName + ' \u2014 ' + storeName, html: hostEmailHtml })
        });

        // Send to additional notif_emails if any
        let notifEmails = [];
        try { notifEmails = Array.isArray(host.notif_emails) ? host.notif_emails : JSON.parse(host.notif_emails || '[]'); } catch(e) {}
        for (const u of notifEmails) {
          const email = typeof u === 'string' ? u : u.email;
          if (!email || email === host.email) continue;
          await fetch('https://api.resend.com/emails', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${env.RESEND_API_KEY}` },
            body: JSON.stringify({ from: 'Hostie Hub <hello@hostiehub.com.au>', to: email, subject: '&#128718; New order from ' + guestName + ' \u2014 ' + storeName, html: hostEmailHtml })
          });
        }
        console.log('Host notification sent to:', host.email);

        // ── PARTNER REQUEST EMAILS ──
        let partnerRequests = [];
        try { partnerRequests = JSON.parse(meta.partner_requests || '[]'); } catch(e) {}
        for (const req of partnerRequests) {
          if (!req.partnerId) continue;
          const partnerRes = await fetch(`${supabaseUrl}/rest/v1/partners?id=eq.${encodeURIComponent(req.partnerId)}&select=email,business_name,contact_name,full_name&limit=1`, {
            headers: { 'apikey': env.SUPABASE_SERVICE_KEY, 'Authorization': `Bearer ${env.SUPABASE_SERVICE_KEY}` }
          });
          const partners = await partnerRes.json();
          const partner = partners?.[0];
          if (!partner || !partner.email) continue;
          const bizName = partner.business_name || req.businessName || 'Partner';
          const partnerEmailHtml = '<div style="font-family:sans-serif;max-width:520px;margin:0 auto;padding:32px;background:#f4f6f5;border-radius:16px">' +
            '<div style="background:linear-gradient(135deg,#E8A838,#d4952e);border-radius:12px;padding:24px;text-align:center;margin-bottom:24px">' +
            '<div style="font-size:36px;margin-bottom:8px">&#129309;</div>' +
            '<div style="font-size:18px;font-weight:700;color:white;font-family:Georgia,serif">New service request!</div>' +
            '<div style="font-size:13px;color:rgba(255,255,255,0.85);margin-top:4px">via ' + storeName + ' on Hostie Hub</div></div>' +
            '<div style="background:white;border-radius:12px;padding:24px;margin-bottom:16px">' +
            '<div style="font-size:11px;font-weight:600;letter-spacing:1.5px;text-transform:uppercase;color:#6b7280;margin-bottom:14px">Request Details</div>' +
            '<table cellpadding="8" style="width:100%;border-collapse:collapse">' +
            '<tr style="border-bottom:1px solid #f0ece8"><td style="color:#6b7280;font-size:13px;width:35%">Service</td><td style="font-weight:600;font-size:14px">' + req.productName + '</td></tr>' +
            '<tr style="border-bottom:1px solid #f0ece8"><td style="color:#6b7280;font-size:13px">Guest name</td><td style="font-size:14px">' + guestName + '</td></tr>' +
            (guestEmail ? '<tr style="border-bottom:1px solid #f0ece8"><td style="color:#6b7280;font-size:13px">Guest email</td><td style="font-size:14px"><a href="mailto:' + guestEmail + '" style="color:#2C6E6A">' + guestEmail + '</a></td></tr>' : '') +
            (guestPhone ? '<tr style="border-bottom:1px solid #f0ece8"><td style="color:#6b7280;font-size:13px">Guest phone</td><td style="font-size:14px;font-weight:600"><a href="tel:' + guestPhone + '" style="color:#2C6E6A">' + guestPhone + '</a></td></tr>' : '') +
            (propName ? '<tr style="border-bottom:1px solid #f0ece8"><td style="color:#6b7280;font-size:13px">Property</td><td style="font-size:14px">' + propName + '</td></tr>' : '') +
            '<tr style="border-bottom:1px solid #f0ece8"><td style="color:#6b7280;font-size:13px">Check-in</td><td style="font-size:14px">' + checkin + '</td></tr>' +
            '<tr style="border-bottom:1px solid #f0ece8"><td style="color:#6b7280;font-size:13px">Check-out</td><td style="font-size:14px">' + checkout_date + '</td></tr>' +
            (req.preferredDate ? '<tr style="border-bottom:1px solid #f0ece8"><td style="color:#6b7280;font-size:13px">Preferred date</td><td style="font-weight:600;font-size:14px;color:#2C6E6A">' + req.preferredDate + '</td></tr>' : '') +
            (req.notes ? '<tr><td style="color:#6b7280;font-size:13px;vertical-align:top">Notes</td><td style="font-size:14px;font-style:italic">"' + req.notes + '"</td></tr>' : '') +
            '</table></div>' +
            '<div style="background:#f0fdf4;border-radius:10px;padding:14px 16px;font-size:13px;color:#15803d;line-height:1.5">&#10003; Please contact the guest directly to confirm the booking and arrange payment.</div>' +
            '</div>';
          // Store enriched partner details for guest email
          req._partnerEmail = partner.email;
          req._ownerName = partner.contact_name || partner.full_name || null;
          req._partnerPhone = partner.phone || null;
          req._businessName = bizName;
          await fetch('https://api.resend.com/emails', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${env.RESEND_API_KEY}` },
            body: JSON.stringify({ from: 'Hostie Hub <hello@hostiehub.com.au>', to: partner.email, subject: '🤝 New service request — ' + req.productName, html: partnerEmailHtml })
          });
          console.log('Partner request email sent to:', partner.email, 'for:', req.productName);
        }

        // ── GUEST CONFIRMATION EMAIL ──
        if (guestEmail) {
          const partnerRequests = [];
          try { partnerRequests.push(...JSON.parse(meta.partner_requests || '[]')); } catch(e) {}
          const guestEmailHtml = '<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>' +
            '<body style="margin:0;padding:0;background:#f4f6f5;font-family:Arial,sans-serif;">' +
            '<table width="100%" cellpadding="0" cellspacing="0" style="background:#f4f6f5;padding:40px 20px"><tr><td align="center">' +
            '<table width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%">' +
            '<tr><td style="background:linear-gradient(135deg,#2C6E6A,#1d4d4a);border-radius:16px 16px 0 0;padding:36px 40px;text-align:center">' +
            '<div style="font-size:28px;font-weight:700;color:white;font-family:Georgia,serif;margin-bottom:4px">Hostie Hub</div>' +
            '<div style="font-size:13px;color:rgba(255,255,255,0.7);letter-spacing:1px;text-transform:uppercase">Order Confirmed</div></td></tr>' +
            '<tr><td style="background:white;padding:40px;border-radius:0 0 16px 16px;box-shadow:0 4px 20px rgba(0,0,0,0.08)">' +
            '<div style="text-align:center;margin-bottom:32px">' +
            '<div style="font-size:48px;margin-bottom:12px">&#127881;</div>' +
            '<h1 style="font-size:26px;font-weight:700;color:#1a1a1a;font-family:Georgia,serif;margin:0 0 8px">You\'re all set, ' + guestName + '!</h1>' +
            '<p style="font-size:15px;color:#6b7280;margin:0;line-height:1.6">Your extras have been ordered from <strong style="color:#2C6E6A">' + storeName + '</strong>.<br>Your host will have everything ready for your arrival.</p></div>' +
            '<div style="background:#f4f6f5;border-radius:12px;padding:20px;margin-bottom:28px">' +
            '<div style="font-size:11px;font-weight:600;letter-spacing:1.5px;text-transform:uppercase;color:#6b7280;margin-bottom:14px">Stay Details</div>' +
            '<table width="100%" cellpadding="0" cellspacing="0">' +
            (propName ? '<tr><td style="padding:6px 0;font-size:14px;color:#6b7280;width:40%">&#127968; Property</td><td style="padding:6px 0;font-size:14px;font-weight:600;color:#1a1a1a">' + propName + '</td></tr>' : '') +
            '<tr><td style="padding:6px 0;font-size:14px;color:#6b7280">&#128197; Check-in</td><td style="padding:6px 0;font-size:14px;font-weight:600;color:#1a1a1a">' + checkin + '</td></tr>' +
            '<tr><td style="padding:6px 0;font-size:14px;color:#6b7280">&#128197; Check-out</td><td style="padding:6px 0;font-size:14px;font-weight:600;color:#1a1a1a">' + checkout_date + '</td></tr>' +
            (notes ? '<tr><td style="padding:6px 0;font-size:14px;color:#6b7280;vertical-align:top">&#128203; Notes</td><td style="padding:6px 0;font-size:14px;color:#1a1a1a">' + notes + '</td></tr>' : '') +
            '</table></div>' +
            '<div style="margin-bottom:28px"><div style="font-size:11px;font-weight:600;letter-spacing:1.5px;text-transform:uppercase;color:#6b7280;margin-bottom:14px">Your Order</div>' +
            '<table width="100%" cellpadding="0" cellspacing="0">' + itemsHtml +
            '<tr><td style="padding:16px 0 0;font-size:16px;font-weight:700;color:#1a1a1a">Total</td><td style="padding:16px 0 0;font-size:22px;font-weight:700;color:#2C6E6A;text-align:right;font-family:Georgia,serif">$' + total + '</td></tr>' +
            '</table></div>' +
            '<div style="background:#e6f2f1;border-radius:12px;padding:20px;margin-bottom:28px;border-left:4px solid #2C6E6A">' +
            '<div style="font-size:20px;font-weight:700;color:#1d4d4a;margin-bottom:6px">For Purchased Products</div>' +
            '<div style="font-size:11px;color:#2C6E6A;font-style:italic;margin-bottom:12px">Ignore this section if you haven\'t purchased any host products.</div>' +
            '<div style="font-size:14px;font-weight:700;color:#2C6E6A;margin-bottom:8px">What happens next?</div>' +
            '<p style="font-size:14px;color:#1d4d4a;margin:0;line-height:1.7">Your host <strong>' + hostName + '</strong> has been notified and will have everything ready for your arrival. If you have any questions about your order or stay, please contact your host directly.</p></div>' +
            (partnerRequests.length > 0
              ? '<div style="background:#fff7e6;border-radius:12px;padding:20px;margin-bottom:28px;border-left:4px solid #E8A838">' +
                '<div style="font-size:20px;font-weight:700;color:#92600a;margin-bottom:6px">For Requested Products/Services</div>' +
                '<div style="font-size:11px;color:#E8A838;font-style:italic;margin-bottom:12px">Ignore this section if you haven\'t requested any partner products or services.</div>' +
                '<p style="font-size:13px;color:#92600a;margin:0 0 12px;line-height:1.6">The following businesses will contact you directly to confirm and arrange payment:</p>' +
                partnerRequests.map(r =>
                  '<div style="background:white;border-radius:8px;padding:14px 16px;margin-bottom:8px;border:1px solid #fde68a">' +
                  '<div style="font-size:15px;font-weight:700;color:#1a1a1a;margin-bottom:10px">' + r.productName + '</div>' +
                  '<div style="margin-bottom:6px"><span style="font-size:12px;color:#6b7280;display:block;margin-bottom:2px">Business</span><span style="font-size:13px;font-weight:600;color:#92600a">' + (r._businessName || r.businessName || 'Local Partner') + '</span></div>' +
                  (r._ownerName ? '<div style="margin-bottom:6px"><span style="font-size:12px;color:#6b7280;display:block;margin-bottom:2px">Contact</span><span style="font-size:13px;font-weight:600;color:#1a1a1a">' + r._ownerName + '</span></div>' : '') +
                  (r._partnerEmail ? '<div style="margin-bottom:6px"><span style="font-size:12px;color:#6b7280;display:block;margin-bottom:2px">Email</span><a href="mailto:' + r._partnerEmail + '" style="font-size:13px;color:#2C6E6A;font-weight:600;text-decoration:none">' + r._partnerEmail + '</a></div>' : '') +
                  (r._partnerPhone ? '<div style="margin-bottom:6px"><span style="font-size:12px;color:#6b7280;display:block;margin-bottom:2px">Phone</span><a href="tel:' + r._partnerPhone + '" style="font-size:13px;color:#2C6E6A;font-weight:600;text-decoration:none">' + r._partnerPhone + '</a></div>' : '') +
                  (r.preferredDate ? '<div style="margin-bottom:6px"><span style="font-size:12px;color:#6b7280;display:block;margin-bottom:2px">Preferred date</span><span style="font-size:13px;color:#1a1a1a">' + r.preferredDate + '</span></div>' : '') +
                  (r.notes ? '<div style="font-size:12px;color:#6b7280;font-style:italic;margin-top:8px;border-top:1px solid #f0ece8;padding-top:8px">"' + r.notes + '"</div>' : '') +
                  '</div>'
                ).join('') +
                '</div>'
              : '') +
            '<p style="font-size:13px;color:#6b7280;text-align:center;margin:0;line-height:1.6">&#9888;&#65039; <strong>Please do not reply to this email.</strong><br>This is an automated confirmation from Hostie Hub.</p>' +
            '</td></tr><tr><td style="padding:28px 0;text-align:center">' +
            '<div style="font-size:13px;font-weight:700;color:#2C6E6A;font-family:Georgia,serif;margin-bottom:6px">Hostie Hub</div>' +
            '<div style="font-size:12px;color:#9ca3af">&#169; 2025 Hostie Hub &#183; Made with &#10084;&#65039; in Newcastle, Australia</div>' +
            '</td></tr></table></td></tr></table></body></html>';

          await fetch('https://api.resend.com/emails', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${env.RESEND_API_KEY}` },
            body: JSON.stringify({ from: 'Hostie Hub <noreply@hostiehub.com.au>', to: guestEmail, subject: '\u2705 Your order is confirmed \u2014 ' + storeName, html: guestEmailHtml })
          });
          console.log('Guest confirmation sent to:', guestEmail);
        }

        return new Response('OK', { status: 200 });
      }

      return new Response('OK', { status: 200 });
    }

    // ── PARTNER REQUEST NOTIFICATION ──
    if (service === 'partner-request-notify') {
      const body = await request.json();
      const { partnerId, partnerProductId, productName, businessName, guestName, guestEmail, guestPhone, propName, checkin, checkout, preferredDate, notes, storeName } = body;
      console.log('[partner-request-notify] partnerId:', partnerId, 'partnerProductId:', partnerProductId);

      const supabaseUrl = 'https://hjwkycknjiyvrxbcejet.supabase.co';
      const headers = { 'apikey': env.SUPABASE_SERVICE_KEY, 'Authorization': `Bearer ${env.SUPABASE_SERVICE_KEY}` };

      // Try to find partner — first by partnerId, then via partnerProductId as fallback
      let partner = null;

      if (partnerId) {
        const r = await fetch(`${supabaseUrl}/rest/v1/partners?id=eq.${encodeURIComponent(partnerId)}&select=*&limit=1`, { headers });
        const rawText = await r.text();
        console.log('[partner-request-notify] partnerId lookup status:', r.status, 'body:', rawText);
        try { const data = JSON.parse(rawText); partner = Array.isArray(data) ? (data[0] || null) : null; } catch(e) {}
      }

      if (!partner && partnerProductId) {
        const r = await fetch(`${supabaseUrl}/rest/v1/partner_products?id=eq.${encodeURIComponent(partnerProductId)}&select=partner_id&limit=1`, { headers });
        const rawText = await r.text();
        console.log('[partner-request-notify] partnerProductId lookup status:', r.status, 'body:', rawText);
        try {
          const ppData = JSON.parse(rawText);
          const resolvedPartnerId = Array.isArray(ppData) ? ppData[0]?.partner_id : null;
          if (resolvedPartnerId) {
            const r2 = await fetch(`${supabaseUrl}/rest/v1/partners?id=eq.${encodeURIComponent(resolvedPartnerId)}&select=*&limit=1`, { headers });
            const rawText2 = await r2.text();
            console.log('[partner-request-notify] partner fallback lookup status:', r2.status, 'body:', rawText2);
            try { const data2 = JSON.parse(rawText2); partner = Array.isArray(data2) ? (data2[0] || null) : null; } catch(e) {}
          }
        } catch(e) {}
      }

      if (!partner?.email) {
        const diagnostic = { error: 'partner not found', partnerId, partnerProductId, serviceKeySet: !!env.SUPABASE_SERVICE_KEY };
        console.log('[partner-request-notify] FAILED:', JSON.stringify(diagnostic));
        return new Response(JSON.stringify(diagnostic), { status: 200, headers: { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json' } });
      }

      const bizName = partner.business_name || businessName || 'Local Partner';
      const html = '<div style="font-family:sans-serif;max-width:520px;margin:0 auto;padding:32px;background:#f4f6f5;border-radius:16px">' +
        '<div style="background:linear-gradient(135deg,#E8A838,#d4952e);border-radius:12px;padding:24px;text-align:center;margin-bottom:24px">' +
        '<div style="font-size:36px;margin-bottom:8px">&#129309;</div>' +
        '<div style="font-size:18px;font-weight:700;color:white;font-family:Georgia,serif">New service request!</div>' +
        '<div style="font-size:13px;color:rgba(255,255,255,0.85);margin-top:4px">via ' + (storeName || 'Hostie Hub') + '</div></div>' +
        '<div style="background:white;border-radius:12px;padding:24px;margin-bottom:16px">' +
        '<div style="font-size:11px;font-weight:600;letter-spacing:1.5px;text-transform:uppercase;color:#6b7280;margin-bottom:14px">Request Details</div>' +
        '<table cellpadding="8" style="width:100%;border-collapse:collapse">' +
        '<tr style="border-bottom:1px solid #f0ece8"><td style="color:#6b7280;font-size:13px;width:35%">Service</td><td style="font-weight:600;font-size:14px">' + (productName || '') + '</td></tr>' +
        '<tr style="border-bottom:1px solid #f0ece8"><td style="color:#6b7280;font-size:13px">Guest name</td><td style="font-size:14px">' + (guestName || '') + '</td></tr>' +
        (guestEmail ? '<tr style="border-bottom:1px solid #f0ece8"><td style="color:#6b7280;font-size:13px">Guest email</td><td style="font-size:14px"><a href="mailto:' + guestEmail + '" style="color:#2C6E6A">' + guestEmail + '</a></td></tr>' : '') +
        (guestPhone ? '<tr style="border-bottom:1px solid #f0ece8"><td style="color:#6b7280;font-size:13px">Guest phone</td><td style="font-size:14px;font-weight:600"><a href="tel:' + guestPhone + '" style="color:#2C6E6A">' + guestPhone + '</a></td></tr>' : '') +
        (propName ? '<tr style="border-bottom:1px solid #f0ece8"><td style="color:#6b7280;font-size:13px">Property</td><td style="font-size:14px">' + propName + '</td></tr>' : '') +
        (checkin ? '<tr style="border-bottom:1px solid #f0ece8"><td style="color:#6b7280;font-size:13px">Check-in</td><td style="font-size:14px">' + checkin + '</td></tr>' : '') +
        (checkout ? '<tr style="border-bottom:1px solid #f0ece8"><td style="color:#6b7280;font-size:13px">Check-out</td><td style="font-size:14px">' + checkout + '</td></tr>' : '') +
        (preferredDate ? '<tr style="border-bottom:1px solid #f0ece8"><td style="color:#6b7280;font-size:13px">Preferred date</td><td style="font-weight:600;font-size:14px;color:#2C6E6A">' + preferredDate + '</td></tr>' : '') +
        (notes ? '<tr><td style="color:#6b7280;font-size:13px;vertical-align:top">Notes</td><td style="font-size:14px;font-style:italic">"' + notes + '"</td></tr>' : '') +
        '</table></div>' +
        '<div style="background:#f0fdf4;border-radius:10px;padding:14px 16px;font-size:13px;color:#15803d;line-height:1.5">&#10003; Please contact the guest directly to confirm the booking and arrange payment.</div>' +
        '</div>';

      const emailRes = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${env.RESEND_API_KEY}` },
        body: JSON.stringify({
          from: 'Hostie Hub <hello@hostiehub.com.au>',
          to: partner.email,
          subject: '🤝 New service request — ' + (productName || 'Request'),
          html
        })
      });
      const emailResult = await emailRes.json();
      console.log('[partner-request-notify] Resend result:', JSON.stringify(emailResult));

      return new Response(JSON.stringify({
        email: partner.email,
        businessName: bizName,
        contactName: partner.contact_name || partner.full_name || null,
        phone: partner.phone || null
      }), { status: 200, headers: { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json' } });
    }

    // ── NEW HOST SIGNUP NOTIFICATION ──
    if (service === 'new-host-notify') {
      const body = await request.json();
      const record = body.record || {};
      const signedUp = record.created_at ? new Date(record.created_at).toLocaleString('en-AU', { timeZone: 'Australia/Sydney', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—';

      await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${env.RESEND_API_KEY}` },
        body: JSON.stringify({
          from: 'Hostie Hub <hello@hostiehub.com.au>',
          to: ['newuser@hostiehub.com.au'],
          subject: '🎉 New host signed up — ' + (record.full_name || record.email || 'Unknown'),
          html: `
<div style="font-family:sans-serif;max-width:520px;margin:0 auto;padding:32px;background:#f4f6f5;border-radius:16px">
  <div style="background:linear-gradient(135deg,#2C6E6A,#1d4d4a);border-radius:12px;padding:24px;text-align:center;margin-bottom:24px">
    <div style="font-size:40px;margin-bottom:8px">🎉</div>
    <div style="font-size:20px;font-weight:700;color:white;font-family:Georgia,serif">New host signed up!</div>
  </div>
  <div style="background:white;border-radius:12px;padding:24px;margin-bottom:16px">
    <table cellpadding="10" style="width:100%;border-collapse:collapse">
      <tr style="border-bottom:1px solid #f0ece8"><td style="color:#6b7280;font-size:13px;width:35%">Name</td><td style="font-weight:600;font-size:14px">${record.full_name || '—'}</td></tr>
      <tr style="border-bottom:1px solid #f0ece8"><td style="color:#6b7280;font-size:13px">Email</td><td style="font-size:14px">${record.email || '—'}</td></tr>
      <tr style="border-bottom:1px solid #f0ece8"><td style="color:#6b7280;font-size:13px">Store name</td><td style="font-size:14px">${record.store_name || '—'}</td></tr>
      <tr style="border-bottom:1px solid #f0ece8"><td style="color:#6b7280;font-size:13px">Username</td><td style="font-size:14px">${record.username ? 'hostiehub.com.au/store/' + record.username : '—'}</td></tr>
      <tr><td style="color:#6b7280;font-size:13px">Signed up</td><td style="font-size:14px">${signedUp} AEST</td></tr>
    </table>
  </div>
  <div style="text-align:center">
    <a href="https://hostiehub.com.au/admin.html" style="background:#2C6E6A;color:white;padding:12px 28px;border-radius:50px;text-decoration:none;font-weight:600;font-size:14px">View in Admin →</a>
  </div>
</div>`
        })
      });

      // ── WELCOME EMAIL TO NEW HOST ──
      if (record.email) {
        const hostName = record.full_name || 'there';
        const storeUrl = record.username ? 'https://hostiehub.com.au/store/' + record.username : 'https://hostiehub.com.au/dashboard.html';
        await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + env.RESEND_API_KEY },
          body: JSON.stringify({
            from: 'Hostie Hub <hello@hostiehub.com.au>',
            to: record.email,
            subject: '🎉 Welcome to Hostie Hub — your store is ready!',
            html: `<!DOCTYPE html>
<html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#f4f6f5;font-family:Arial,sans-serif">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#f4f6f5;padding:40px 20px">
<tr><td align="center">
<table width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%">

  <!-- HEADER -->
  <tr><td style="background:linear-gradient(135deg,#2C6E6A,#1d4d4a);border-radius:16px 16px 0 0;padding:48px 40px;text-align:center">
    <div style="font-size:52px;margin-bottom:16px">🎉</div>
    <div style="font-family:Georgia,serif;font-size:32px;font-weight:700;color:white;margin-bottom:10px">You're in, \${hostName}!</div>
    <div style="font-size:16px;color:rgba(255,255,255,0.8);line-height:1.6">Your Hostie Hub store is live and ready to go.<br>Let's get you set up and earning.</div>
  </td></tr>

  <!-- BODY -->
  <tr><td style="background:white;padding:48px 40px">

    <!-- Store URL -->
    <div style="background:#f0fdf4;border:2px solid #2C6E6A;border-radius:14px;padding:20px 24px;margin-bottom:36px;text-align:center">
      <div style="font-size:12px;font-weight:700;letter-spacing:1.5px;text-transform:uppercase;color:#2C6E6A;margin-bottom:6px">Your store link</div>
      <div style="font-size:17px;font-weight:700;color:#1a1a1a;margin-bottom:14px">\${storeUrl}</div>
      <a href="\${storeUrl}" style="background:#2C6E6A;color:white;padding:12px 28px;border-radius:50px;text-decoration:none;font-weight:600;font-size:14px">View my store →</a>
    </div>

    <!-- Intro -->
    <p style="font-size:16px;color:#374151;line-height:1.7;margin:0 0 36px">Hostie Hub lets you offer your guests amazing add-ons and extras — delivered straight to their door or ready on arrival. Here's everything you need to get started:</p>

    <!-- Steps -->
    <div style="margin-bottom:36px">

      <div style="display:flex;align-items:flex-start;gap:16px;margin-bottom:24px;padding:20px;background:#f9fafb;border-radius:12px;border-left:4px solid #2C6E6A">
        <div style="width:36px;height:36px;background:#2C6E6A;border-radius:50%;display:flex;align-items:center;justify-content:center;color:white;font-weight:700;font-size:16px;flex-shrink:0;text-align:center;line-height:36px">1</div>
        <div>
          <div style="font-weight:700;font-size:15px;color:#1a1a1a;margin-bottom:4px">Set up your store branding</div>
          <div style="font-size:14px;color:#6b7280;line-height:1.6">Go to <strong>Store Settings</strong> in your dashboard and add your store name, colours and logo. This is what guests see when they open your link.</div>
        </div>
      </div>

      <div style="display:flex;align-items:flex-start;gap:16px;margin-bottom:24px;padding:20px;background:#f9fafb;border-radius:12px;border-left:4px solid #2C6E6A">
        <div style="width:36px;height:36px;background:#2C6E6A;border-radius:50%;display:flex;align-items:center;justify-content:center;color:white;font-weight:700;font-size:16px;flex-shrink:0;text-align:center;line-height:36px">2</div>
        <div>
          <div style="font-weight:700;font-size:15px;color:#1a1a1a;margin-bottom:4px">Add your properties</div>
          <div style="font-size:14px;color:#6b7280;line-height:1.6">Go to <strong>Properties</strong> and add each property you manage. Guests will select which property they're staying at when they order.</div>
        </div>
      </div>

      <div style="display:flex;align-items:flex-start;gap:16px;margin-bottom:24px;padding:20px;background:#f9fafb;border-radius:12px;border-left:4px solid #2C6E6A">
        <div style="width:36px;height:36px;background:#2C6E6A;border-radius:50%;display:flex;align-items:center;justify-content:center;color:white;font-weight:700;font-size:16px;flex-shrink:0;text-align:center;line-height:36px">3</div>
        <div>
          <div style="font-weight:700;font-size:15px;color:#1a1a1a;margin-bottom:4px">Add products & services</div>
          <div style="font-size:14px;color:#6b7280;line-height:1.6">Go to <strong>Products</strong> and click <strong>Browse presets</strong> to pick from our library of ready-made products — welcome hampers, experiences, grocery packs and more. Or create your own from scratch.</div>
        </div>
      </div>

      <div style="display:flex;align-items:flex-start;gap:16px;margin-bottom:24px;padding:20px;background:#f9fafb;border-radius:12px;border-left:4px solid #2C6E6A">
        <div style="width:36px;height:36px;background:#2C6E6A;border-radius:50%;display:flex;align-items:center;justify-content:center;color:white;font-weight:700;font-size:16px;flex-shrink:0;text-align:center;line-height:36px">4</div>
        <div>
          <div style="font-weight:700;font-size:15px;color:#1a1a1a;margin-bottom:4px">Connect Stripe to get paid</div>
          <div style="font-size:14px;color:#6b7280;line-height:1.6">Go to <strong>Stripe Connect</strong> and link your Stripe account. This is how payments go directly to you — Hostie Hub never touches your money.</div>
        </div>
      </div>

      <div style="display:flex;align-items:flex-start;gap:16px;padding:20px;background:#f9fafb;border-radius:12px;border-left:4px solid #E8A838">
        <div style="width:36px;height:36px;background:#E8A838;border-radius:50%;display:flex;align-items:center;justify-content:center;color:white;font-weight:700;font-size:16px;flex-shrink:0;text-align:center;line-height:36px">5</div>
        <div>
          <div style="font-weight:700;font-size:15px;color:#1a1a1a;margin-bottom:4px">Share your store link with guests</div>
          <div style="font-size:14px;color:#6b7280;line-height:1.6">Copy your store link and paste it into your Airbnb/Booking.com welcome message, or include it in your guest communication. That's it — guests browse and order directly.</div>
        </div>
      </div>

    </div>

    <!-- Local partners callout -->
    <div style="background:#fff7e6;border:1.5px solid #E8A838;border-radius:14px;padding:20px 24px;margin-bottom:36px">
      <div style="font-size:15px;font-weight:700;color:#92600a;margin-bottom:6px">🤝 Discover local partner offers</div>
      <div style="font-size:14px;color:#a16207;line-height:1.6">Check out <strong>Local Products</strong> in your dashboard — local businesses in your area have listed their offers (restaurants, experiences, tours) that you can add to your store for free and earn a commission.</div>
    </div>

    <!-- CTA -->
    <div style="text-align:center;margin-bottom:36px">
      <a href="https://hostiehub.com.au/dashboard.html" style="background:#2C6E6A;color:white;padding:16px 40px;border-radius:50px;text-decoration:none;font-size:16px;font-weight:700;display:inline-block">Go to my dashboard →</a>
    </div>

    <!-- Support -->
    <div style="border-top:1.5px solid #f0ece8;padding-top:28px;text-align:center">
      <div style="font-size:14px;color:#6b7280;line-height:1.7">Got questions? We're real people and we read every email.<br>
      <a href="mailto:hello@hostiehub.com.au" style="color:#2C6E6A;font-weight:600">hello@hostiehub.com.au</a> — we'll get back to you fast.</div>
    </div>

  </td></tr>

  <!-- FOOTER -->
  <tr><td style="padding:28px 0;text-align:center">
    <div style="font-family:Georgia,serif;font-size:14px;font-weight:700;color:#2C6E6A;margin-bottom:6px">Hostie Hub</div>
    <div style="font-size:12px;color:#9ca3af">Australia's first extras store platform built by hosts, for hosts.<br>© 2025 Hostie Hub · Made with ❤️ in Newcastle, Australia</div>
  </td></tr>

</table>
</td></tr>
</table>
</body></html>`
          })
        });
      }

      return new Response('ok', { status: 200, headers: { 'Access-Control-Allow-Origin': '*' } });
    }

    // ── NEW PARTNER SIGNUP NOTIFICATION ──
    if (service === 'new-partner-notify') {
      const body = await request.json();
      const record = body.record || {};
      const signedUp = record.created_at ? new Date(record.created_at).toLocaleString('en-AU', { timeZone: 'Australia/Sydney', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—';

      await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${env.RESEND_API_KEY}` },
        body: JSON.stringify({
          from: 'Hostie Hub <hello@hostiehub.com.au>',
          to: ['newuser@hostiehub.com.au'],
          subject: '🤝 New partner signed up — ' + (record.business_name || record.email || 'Unknown'),
          html: `
<div style="font-family:sans-serif;max-width:520px;margin:0 auto;padding:32px;background:#f4f6f5;border-radius:16px">
  <div style="background:linear-gradient(135deg,#E8A838,#d4952e);border-radius:12px;padding:24px;text-align:center;margin-bottom:24px">
    <div style="font-size:40px;margin-bottom:8px">🤝</div>
    <div style="font-size:20px;font-weight:700;color:white;font-family:Georgia,serif">New partner signed up!</div>
  </div>
  <div style="background:white;border-radius:12px;padding:24px;margin-bottom:16px">
    <table cellpadding="10" style="width:100%;border-collapse:collapse">
      <tr style="border-bottom:1px solid #f0ece8"><td style="color:#6b7280;font-size:13px;width:35%">Business</td><td style="font-weight:600;font-size:14px">${record.business_name || '—'}</td></tr>
      <tr style="border-bottom:1px solid #f0ece8"><td style="color:#6b7280;font-size:13px">Email</td><td style="font-size:14px">${record.email || '—'}</td></tr>
      <tr style="border-bottom:1px solid #f0ece8"><td style="color:#6b7280;font-size:13px">Phone</td><td style="font-size:14px">${record.phone || '—'}</td></tr>
      <tr style="border-bottom:1px solid #f0ece8"><td style="color:#6b7280;font-size:13px">Postcodes</td><td style="font-size:14px">${Array.isArray(record.postcodes) ? record.postcodes.join(', ') : '—'}</td></tr>
      <tr><td style="color:#6b7280;font-size:13px">Signed up</td><td style="font-size:14px">${signedUp} AEST</td></tr>
    </table>
  </div>
  <div style="text-align:center">
    <a href="https://hostiehub.com.au/admin.html" style="background:#E8A838;color:white;padding:12px 28px;border-radius:50px;text-decoration:none;font-weight:600;font-size:14px">View in Admin →</a>
  </div>
</div>`
        })
      });

      // ── WELCOME EMAIL TO NEW PARTNER ──
      if (record.email) {
        const bizName = record.business_name || 'there';
        await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + env.RESEND_API_KEY },
          body: JSON.stringify({
            from: 'Hostie Hub <hello@hostiehub.com.au>',
            to: record.email,
            subject: '🤝 Welcome to Hostie Hub — your partner account is live!',
            html: `<!DOCTYPE html>
<html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#f4f6f5;font-family:Arial,sans-serif">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#f4f6f5;padding:40px 20px">
<tr><td align="center">
<table width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%">

  <!-- HEADER -->
  <tr><td style="background:linear-gradient(135deg,#E8A838,#d4952e);border-radius:16px 16px 0 0;padding:48px 40px;text-align:center">
    <div style="font-size:52px;margin-bottom:16px">🤝</div>
    <div style="font-family:Georgia,serif;font-size:32px;font-weight:700;color:white;margin-bottom:10px">Welcome, \${bizName}!</div>
    <div style="font-size:16px;color:rgba(255,255,255,0.85);line-height:1.6">Your partner account is live.<br>Let's get your first listing in front of local guests.</div>
  </td></tr>

  <!-- BODY -->
  <tr><td style="background:white;padding:48px 40px">

    <!-- Intro -->
    <p style="font-size:16px;color:#374151;line-height:1.7;margin:0 0 36px">Hostie Hub connects your business with guests staying at local short-term rental properties. Hosts in your area can add your listings to their guest stores — meaning guests discover you <strong>before they even arrive</strong>. Here's how to get set up:</p>

    <!-- Steps -->
    <div style="margin-bottom:36px">

      <div style="padding:20px;background:#f9fafb;border-radius:12px;border-left:4px solid #E8A838;margin-bottom:20px">
        <div style="display:flex;align-items:center;gap:12px;margin-bottom:8px">
          <div style="width:30px;height:30px;background:#E8A838;border-radius:50%;color:white;font-weight:700;font-size:14px;text-align:center;line-height:30px;flex-shrink:0">1</div>
          <div style="font-weight:700;font-size:15px;color:#1a1a1a">Create your first listing</div>
        </div>
        <div style="font-size:14px;color:#6b7280;line-height:1.6;padding-left:42px">Go to <strong>My Listings → Add Listing</strong> in your dashboard. Add your product or service name, description, category and wholesale price. Upload a photo — listings with images get significantly more clicks.</div>
      </div>

      <div style="padding:20px;background:#f9fafb;border-radius:12px;border-left:4px solid #E8A838;margin-bottom:20px">
        <div style="display:flex;align-items:center;gap:12px;margin-bottom:8px">
          <div style="width:30px;height:30px;background:#E8A838;border-radius:50%;color:white;font-weight:700;font-size:14px;text-align:center;line-height:30px;flex-shrink:0">2</div>
          <div style="font-weight:700;font-size:15px;color:#1a1a1a">Set your service area</div>
        </div>
        <div style="font-size:14px;color:#6b7280;line-height:1.6;padding-left:42px">Enter your suburb and click Apply — we'll cover all postcodes within 30km automatically. Only hosts in your area will see your listing, so you only reach relevant guests.</div>
      </div>

      <div style="padding:20px;background:#f9fafb;border-radius:12px;border-left:4px solid #E8A838;margin-bottom:20px">
        <div style="display:flex;align-items:center;gap:12px;margin-bottom:8px">
          <div style="width:30px;height:30px;background:#E8A838;border-radius:50%;color:white;font-weight:700;font-size:14px;text-align:center;line-height:30px;flex-shrink:0">3</div>
          <div style="font-weight:700;font-size:15px;color:#1a1a1a">Attach a voucher (optional but powerful)</div>
        </div>
        <div style="font-size:14px;color:#6b7280;line-height:1.6;padding-left:42px">Upload a voucher image or PDF — when a guest books, it's automatically emailed to them. Perfect for restaurants offering a complimentary drink, spas offering a discount, or any business with a special offer.</div>
      </div>

      <div style="padding:20px;background:#f9fafb;border-radius:12px;border-left:4px solid #E8A838;margin-bottom:20px">
        <div style="display:flex;align-items:center;gap:12px;margin-bottom:8px">
          <div style="width:30px;height:30px;background:#E8A838;border-radius:50%;color:white;font-weight:700;font-size:14px;text-align:center;line-height:30px;flex-shrink:0">4</div>
          <div style="font-weight:700;font-size:15px;color:#1a1a1a">Publish and you're live</div>
        </div>
        <div style="font-size:14px;color:#6b7280;line-height:1.6;padding-left:42px">Click <strong>Publish listing</strong> and your offer is immediately available for local hosts to add to their guest stores. You'll see clicks, views and redemptions in your Analytics tab.</div>
      </div>

    </div>

    <!-- Pricing callout -->
    <div style="background:#fff7e6;border:1.5px solid #E8A838;border-radius:14px;padding:20px 24px;margin-bottom:36px">
      <div style="font-size:15px;font-weight:700;color:#92600a;margin-bottom:8px">💛 Your 3-month free trial is active</div>
      <div style="font-size:14px;color:#a16207;line-height:1.6">Everything is completely free for 3 months. After that, billing is simple — <strong>$49/listing/month</strong> and <strong>$10/voucher/month</strong>. Only active listings count, and you can pause or deactivate anytime.</div>
    </div>

    <!-- CTA -->
    <div style="text-align:center;margin-bottom:36px">
      <a href="https://hostiehub.com.au/partner-dashboard.html" style="background:#E8A838;color:white;padding:16px 40px;border-radius:50px;text-decoration:none;font-size:16px;font-weight:700;display:inline-block">Go to my dashboard →</a>
    </div>

    <!-- Support -->
    <div style="border-top:1.5px solid #f0ece8;padding-top:28px;text-align:center">
      <div style="font-size:14px;color:#6b7280;line-height:1.7">Need help setting up? We're here for you.<br>
      <a href="mailto:hello@hostiehub.com.au" style="color:#E8A838;font-weight:600">hello@hostiehub.com.au</a> — we'll get back to you quickly.</div>
    </div>

  </td></tr>

  <!-- FOOTER -->
  <tr><td style="padding:28px 0;text-align:center">
    <div style="font-family:Georgia,serif;font-size:14px;font-weight:700;color:#E8A838;margin-bottom:6px">Hostie Hub</div>
    <div style="font-size:12px;color:#9ca3af">Connecting local businesses with short-stay guests across Australia.<br>© 2025 Hostie Hub · Made with ❤️ in Newcastle, Australia</div>
  </td></tr>

</table>
</td></tr>
</table>
</body></html>`
          })
        });
      }

      return new Response('ok', { status: 200, headers: { 'Access-Control-Allow-Origin': '*' } });
    }

    if (request.method !== 'POST') {
      return new Response('OK', { headers: { 'Access-Control-Allow-Origin': '*' } });
    }

    const body = await request.json();
    let responseData;

    if (service === 'resend') {
      const r = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${env.RESEND_API_KEY}` },
        body: JSON.stringify(body)
      });
      responseData = await r.json();

    } else if (service === 'stripe-create-account') {
      const r = await fetch('https://api.stripe.com/v1/accounts', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${env.STRIPE_SECRET_KEY}`, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ type: 'express', country: 'AU', email: body.email, 'capabilities[card_payments][requested]': 'true', 'capabilities[transfers][requested]': 'true' })
      });
      responseData = await r.json();

    } else if (service === 'stripe-connect-url') {
      const r = await fetch('https://api.stripe.com/v1/account_links', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${env.STRIPE_SECRET_KEY}`, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ account: body.account_id, return_url: body.return_url, refresh_url: body.refresh_url, type: 'account_onboarding' })
      });
      responseData = await r.json();

    } else if (service === 'stripe-host-quantity') {
      // Same quantity update as POST /api/host-subscription { action: "sync-quantity" }.
      // The signed-in host's access token must be in Authorization. Property count
      // is read for that user only. Default price is the live volume price on
      // account acct_1TH1K4FGh2TNwWGY. No-op without STRIPE_SECRET_KEY.
      const priceId = env.HOSTIE_STRIPE_PRICE_ID || 'price_1UbZFJFGh2TNwWGYsQhTzePk';
      const token = String(request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
      const anon = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Imhqd2t5Y2tuaml5dnJ4YmNlamV0Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzQ4Njc3MjUsImV4cCI6MjA5MDQ0MzcyNX0.qmdp--Zw24bBlHqsXrQfFiIEv_ux0k9-1NE4RH_Ldb8';
      const supabaseUrl = 'https://hjwkycknjiyvrxbcejet.supabase.co';
      if (!priceId.startsWith('price_') || !env.STRIPE_SECRET_KEY) {
        responseData = { service: 'stripe-host-quantity', enabled: false, updated: false };
      } else if (!token) {
        responseData = { service: 'stripe-host-quantity', error: 'Sign in required.' };
      } else {
        const userRes = await fetch(`${supabaseUrl}/auth/v1/user`, { headers: { apikey: anon, authorization: `Bearer ${token}` } });
        const user = await userRes.json();
        if (!userRes.ok || !user.id) {
          responseData = { service: 'stripe-host-quantity', error: 'Sign in required.' };
        } else {
          const headers = { apikey: env.SUPABASE_SERVICE_KEY, authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}` };
          const hostRes = await fetch(`${supabaseUrl}/rest/v1/hosts?id=eq.${encodeURIComponent(user.id)}&select=stripe_subscription_id,subscription_status&limit=1`, { headers });
          const hosts = await hostRes.json();
          const host = hosts && hosts[0];
          const propRes = await fetch(`${supabaseUrl}/rest/v1/properties?host_id=eq.${encodeURIComponent(user.id)}&select=id`, { headers });
          const props = await propRes.json();
          const quantity = Math.max(1, Array.isArray(props) ? props.length : 0);
          if (!host || !host.stripe_subscription_id || (host.subscription_status !== 'active' && host.subscription_status !== 'trialing')) {
            responseData = { service: 'stripe-host-quantity', enabled: true, updated: false, quantity };
          } else {
            const subRes = await fetch(`https://api.stripe.com/v1/subscriptions/${encodeURIComponent(host.stripe_subscription_id)}`, {
              headers: { authorization: `Bearer ${env.STRIPE_SECRET_KEY}` }
            });
            const subscription = await subRes.json();
            const items = subscription.items && subscription.items.data ? subscription.items.data : [];
            const item = items.find((row) => row.price && row.price.id === priceId) || items[0];
            if (!item) {
              responseData = { service: 'stripe-host-quantity', error: 'Subscription has no price item.' };
            } else if (Number(item.quantity) === quantity) {
              responseData = { service: 'stripe-host-quantity', enabled: true, updated: false, quantity };
            } else {
              const update = await fetch(`https://api.stripe.com/v1/subscription_items/${encodeURIComponent(item.id)}`, {
                method: 'POST',
                headers: { authorization: `Bearer ${env.STRIPE_SECRET_KEY}`, 'content-type': 'application/x-www-form-urlencoded' },
                body: new URLSearchParams({ quantity: String(quantity), proration_behavior: 'create_prorations' })
              });
              const updated = await update.json();
              responseData = update.ok
                ? { service: 'stripe-host-quantity', enabled: true, updated: true, quantity }
                : { service: 'stripe-host-quantity', error: updated.error && updated.error.message };
            }
          }
        }
      }

    } else if (service === 'process-refund') {
      return handleProcessRefund(request, env, body);

    } else if (service === 'stripe-checkout') {
      const params = new URLSearchParams();
      params.append('mode', 'payment');
      params.append('success_url', body.success_url);
      params.append('cancel_url', body.cancel_url);
      if (body.guest_email) params.append('customer_email', body.guest_email);
      params.append('payment_intent_data[application_fee_amount]', '0');
      // Pass the order details to Stripe. The webhook saves the order from
      // session.metadata (host_id etc.). Without this, paid orders are lost.
      if (body.metadata && typeof body.metadata === 'object') {
        for (const [k, v] of Object.entries(body.metadata).slice(0, 50)) {
          const val = v === undefined || v === null ? '' : String(v);
          if (val === '') continue;
          params.append(`metadata[${String(k).slice(0, 40)}]`, val.slice(0, 500));
        }
      }
      body.items.forEach((item, i) => {
        params.append(`line_items[${i}][price_data][currency]`, 'aud');
        params.append(`line_items[${i}][price_data][product_data][name]`, item.name);
        params.append(`line_items[${i}][price_data][unit_amount]`, Math.round(item.price * 100));
        params.append(`line_items[${i}][quantity]`, '1');
      });
      const r = await fetch('https://api.stripe.com/v1/checkout/sessions', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${env.STRIPE_SECRET_KEY}`, 'Content-Type': 'application/x-www-form-urlencoded', 'Stripe-Account': body.stripe_account_id },
        body: params
      });
      responseData = await r.json();

    } else if (isMessagesRequest(body)) {
      // Anthropic Messages callers (no X-Service, or an unknown one that still
      // sends messages). Translated to Grok when AI_BACKEND=cloudflare.
      return handleAiProxy(request, env, body);
    } else {
      // Not a messages request and not a known X-Service. Previously this
      // fell through to Anthropic. It now stops here so closing that
      // account cannot receive these payloads.
      return new Response(JSON.stringify({
        type: 'error',
        error: { type: 'invalid_request_error', message: 'Send a messages request, or a known X-Service header.' },
      }), {
        status: 400,
        headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' },
      });
    }

    return new Response(JSON.stringify(responseData), {
      headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' }
    });
  },

  // ── SCHEDULED TRIAL REMINDER ──
  async scheduled(event, env, ctx) {
    try { await reconcileStoreOrders(env); } catch (e) { console.error('Store reconcile failed:', e && e.message); }

    const supabaseUrl = 'https://hjwkycknjiyvrxbcejet.supabase.co';

    const now = new Date();
    const in3days = new Date(now.getTime() + 3 * 24 * 60 * 60 * 1000).toISOString();
    const tomorrow = new Date(now.getTime() + 1 * 24 * 60 * 60 * 1000).toISOString();

    const r = await fetch(`${supabaseUrl}/rest/v1/hosts?trial_ends_at=lte.${in3days}&trial_ends_at=gte.${tomorrow}&stripe_subscription_id=is.null&select=email,full_name,username,trial_ends_at`, {
      headers: {
        'apikey': env.SUPABASE_SERVICE_KEY,
        'Authorization': `Bearer ${env.SUPABASE_SERVICE_KEY}`
      }
    });

    const hosts = await r.json();
    console.log('Trial reminder — hosts to notify:', hosts.length);

    for (const host of hosts) {
      const trialEnds = new Date(host.trial_ends_at);
      const daysLeft = Math.ceil((trialEnds - now) / (1000 * 60 * 60 * 24));
      const name = host.full_name || 'there';
      const storeUrl = `https://hostiehub.com.au/store/${host.username}`;

      await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${env.RESEND_API_KEY}` },
        body: JSON.stringify({
          from: 'Hostie Hub <hello@hostiehub.com.au>',
          to: host.email,
          subject: `⏰ Your Hostie Hub trial ends in ${daysLeft} day${daysLeft === 1 ? '' : 's'}`,
          html: `
<!DOCTYPE html>
<html>
<head><meta charset="UTF-8"></head>
<body style="margin:0;padding:0;background:#f4f6f5;font-family:Arial,sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#f4f6f5;padding:40px 20px">
    <tr><td align="center">
      <table width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%">
        <tr><td style="background:linear-gradient(135deg,#2C6E6A,#1d4d4a);border-radius:16px 16px 0 0;padding:32px 40px;text-align:center">
          <div style="font-size:24px;font-weight:700;color:white;font-family:Georgia,serif">Hostie Hub</div>
        </td></tr>
        <tr><td style="background:white;padding:40px;border-radius:0 0 16px 16px">
          <div style="text-align:center;margin-bottom:28px">
            <div style="font-size:48px;margin-bottom:12px">⏰</div>
            <h1 style="font-size:24px;font-weight:700;color:#1a1a1a;font-family:Georgia,serif;margin:0 0 8px">Your free month ends in ${daysLeft} day${daysLeft === 1 ? '' : 's'}</h1>
            <p style="font-size:15px;color:#6b7280;line-height:1.6;margin:0">Hey ${name} — your first free month on Hostie Hub is nearly over. You keep 100% of guest sales. Hostie Hub takes no commission.</p>
          </div>
          <div style="background:#f4f6f5;border-radius:12px;padding:20px;margin-bottom:28px;text-align:center">
            <div style="font-size:13px;color:#6b7280;margin-bottom:4px">Your store</div>
            <div style="font-size:16px;font-weight:600;color:#2C6E6A">${storeUrl}</div>
          </div>
          <div style="background:#fdf3e0;border-left:4px solid #E8A838;border-radius:0 12px 12px 0;padding:16px 20px;margin-bottom:28px">
            <p style="font-size:14px;color:#92600a;margin:0;line-height:1.6">First month free, then a monthly subscription per property. 1–2 properties are $10 each, 3–10 are $8 each, and 11 or more are $6 each. Every property is billed at the rate of the tier you reach. You keep 100% of guest sales. No card was needed to start, and nothing is charged until the Stripe price ID is set.</p>
          </div>
          <div style="text-align:center;margin-bottom:20px">
            <a href="https://hostiehub.com.au/plans.html" style="background:#2C6E6A;color:white;padding:16px 36px;border-radius:50px;text-decoration:none;font-size:16px;font-weight:600;display:inline-block">See pricing →</a>
          </div>
          <p style="font-size:13px;color:#9ca3af;text-align:center;margin-top:24px">Questions? Reply to this email or contact us at hello@hostiehub.com.au</p>
        </td></tr>
        <tr><td style="padding:24px 0;text-align:center">
          <div style="font-size:12px;color:#9ca3af">© 2025 Hostie Hub · Made with ❤️ in Newcastle, Australia</div>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`
        })
      });
      console.log(`Trial reminder sent to ${host.email} — ${daysLeft} days left`);
    }
  }
};
