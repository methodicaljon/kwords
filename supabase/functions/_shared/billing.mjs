/* Pure billing rules shared by the Edge Functions.
   The same entitlement and currency rules are copied into index.html
   (billingIsEntitled, billingNormalizeCurrency). Keep the two in step. */

export const TRIAL_DAYS = 30;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isUuid(value) {
  return typeof value === 'string' && UUID.test(value);
}

export function billingIsEntitled(row, now) {
  if (!row || (row.status !== 'active' && row.status !== 'trialing')) return false;
  const endRaw = row.current_period_end || row.trial_end || null;
  if (!endRaw) return true;
  const end = Date.parse(endRaw);
  if (Number.isNaN(end)) return true;
  return end > (now == null ? Date.now() : now);
}

export function billingNormalizeCurrency(currency, country) {
  const cur = String(currency || '').trim().toLowerCase();
  if (cur === 'usd' || cur === 'cad') return cur;
  if (cur) throw new Error('Currency must be usd or cad.');
  const c = String(country || '').trim().toUpperCase();
  if (c === 'CA' || c === 'CAN' || c === 'CANADA') return 'cad';
  return 'usd';
}

export function shouldGrantTrial(row) {
  return !(row && row.stripe_subscription_id);
}

/* past_due / unpaid / paused still have an open Stripe subscription.
   A second Checkout would stack another subscription, so send them to the portal. */
export function checkoutBlockReason(row, now) {
  if (!row) return null;
  if (billingIsEntitled(row, now)) return 'This account already has a subscription.';
  if (row.status === 'past_due' || row.status === 'unpaid' || row.status === 'paused') {
    return 'Update the card in Manage billing. A new trial can’t start while that subscription is still open.';
  }
  return null;
}

export function safePageUrl(returnUrl) {
  let url;
  try { url = new URL(String(returnUrl || '')); }
  catch (e) { throw new Error('Return URL is invalid.'); }
  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) {
    throw new Error('Return URL must be https.');
  }
  if (url.username || url.password) throw new Error('Return URL is invalid.');
  if (url.toString().length > 500) throw new Error('Return URL is too long.');
  url.hash = '';
  url.search = '';
  return url.toString();
}

export function checkoutReturnUrls(returnUrl) {
  const base = safePageUrl(returnUrl);
  const success = new URL(base);
  success.searchParams.set('checkout', 'success');
  const cancel = new URL(base);
  cancel.searchParams.set('checkout', 'cancel');
  return { success: success.toString(), cancel: cancel.toString() };
}

export function buildCheckoutFields({ priceId, customerId, userId, currency, successUrl, cancelUrl, trial }) {
  const fields = {
    mode: 'subscription',
    customer: customerId,
    client_reference_id: userId,
    'line_items[0][price]': priceId,
    'line_items[0][quantity]': '1',
    currency,
    payment_method_collection: 'always',
    success_url: successUrl,
    cancel_url: cancelUrl,
    'metadata[supabase_user_id]': userId,
    'subscription_data[metadata][supabase_user_id]': userId,
    'adaptive_pricing[enabled]': 'false',
  };
  if (trial) {
    fields['subscription_data[trial_period_days]'] = String(TRIAL_DAYS);
    fields['subscription_data[trial_settings][end_behavior][missing_payment_method]'] = 'cancel';
  }
  return fields;
}

export function idOf(value) {
  if (!value) return null;
  if (typeof value === 'string') return value;
  if (typeof value === 'object' && typeof value.id === 'string') return value.id;
  return null;
}

export function userIdFromStripe(obj) {
  if (!obj || typeof obj !== 'object') return null;
  const meta = obj.metadata && typeof obj.metadata === 'object' ? obj.metadata : {};
  const raw = meta.supabase_user_id || obj.client_reference_id || null;
  return isUuid(raw) ? raw : null;
}

export function periodEndUnix(sub) {
  if (!sub || typeof sub !== 'object') return null;
  if (typeof sub.current_period_end === 'number') return sub.current_period_end;
  const item = sub.items && sub.items.data && sub.items.data[0];
  if (item && typeof item.current_period_end === 'number') return item.current_period_end;
  return null;
}

function isoFromUnix(sec) {
  if (typeof sec !== 'number' || !Number.isFinite(sec)) return null;
  return new Date(sec * 1000).toISOString();
}

/* Turn a verified Stripe event into a row patch. Does not talk to the network. */
export function applySubscriptionEvent({ existing, event }) {
  if (!event || typeof event !== 'object' || !event.type || !event.data || !event.data.object) {
    return { action: 'ignore', reason: 'malformed' };
  }
  const created = Number(event.created) || 0;
  const prev = Number(existing && existing.last_event_created) || 0;
  if (prev && created && created < prev) return { action: 'ignore', reason: 'stale' };

  const obj = event.data.object;
  if (event.type === 'checkout.session.completed') {
    if (obj.mode && obj.mode !== 'subscription') return { action: 'ignore', reason: 'not_subscription' };
    const userId = userIdFromStripe(obj) || (existing && isUuid(existing.user_id) ? existing.user_id : null);
    const customerId = idOf(obj.customer);
    if (!userId || !customerId) return { action: 'ignore', reason: 'missing_ids' };
    // Do not stamp last_event_created from the Checkout event. That timestamp can
    // be newer than customer.subscription.created, and a failed subscription
    // fetch would then drop the event that actually carries trialing/active.
    const patch = {
      stripe_customer_id: customerId,
    };
    const subscriptionId = idOf(obj.subscription);
    if (subscriptionId) patch.stripe_subscription_id = subscriptionId;
    if (obj.currency) patch.currency = String(obj.currency).toLowerCase();
    if (!existing) patch.status = 'incomplete';
    return { action: 'upsert', userId, patch, preserveStatus: !!existing };
  }

  if (event.type === 'customer.subscription.created'
    || event.type === 'customer.subscription.updated'
    || event.type === 'customer.subscription.deleted') {
    const customerId = idOf(obj.customer);
    const userId = userIdFromStripe(obj) || (existing && isUuid(existing.user_id) ? existing.user_id : null);
    if (!userId) return { action: 'defer', reason: 'missing_user', customerId };
    const item = obj.items && obj.items.data && obj.items.data[0];
    const price = item && item.price;
    const status = event.type === 'customer.subscription.deleted'
      ? (obj.status || 'canceled')
      : (obj.status || 'incomplete');
    return {
      action: 'upsert',
      userId,
      preserveStatus: false,
      patch: {
        stripe_customer_id: customerId,
        stripe_subscription_id: typeof obj.id === 'string' ? obj.id : null,
        status,
        price_id: idOf(price),
        currency: obj.currency ? String(obj.currency).toLowerCase() : null,
        current_period_end: isoFromUnix(periodEndUnix(obj)),
        trial_end: isoFromUnix(obj.trial_end),
        cancel_at_period_end: !!obj.cancel_at_period_end,
        last_event_created: created,
      },
    };
  }

  return { action: 'ignore', reason: 'unhandled' };
}

function timingSafeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length || a.length === 0) return false;
  let out = 0;
  for (let i = 0; i < a.length; i++) out |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return out === 0;
}

function hexFromBuffer(buf) {
  const bytes = new Uint8Array(buf);
  let hex = '';
  for (let i = 0; i < bytes.length; i++) hex += bytes[i].toString(16).padStart(2, '0');
  return hex;
}

/* Stripe-Signature: t=unix,v1=hex,...  The whsec_ string is the HMAC key as UTF-8, prefix included.
   Ignore v0 and the unsigned debug entries (secret, destination, payload). */
export async function verifyStripeSignature({ payload, header, secret, nowSec, toleranceSec = 300 }) {
  if (!payload || !header || !secret) return { ok: false, reason: 'missing' };
  const parts = String(header).split(',').map((p) => p.trim()).filter(Boolean);
  let timestamp = null;
  const signatures = [];
  for (const part of parts) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (key === 't') timestamp = value;
    else if (key === 'v1' && value) signatures.push(value);
  }
  if (!timestamp || !/^\d+$/.test(timestamp) || !signatures.length) return { ok: false, reason: 'header' };
  const ts = Number(timestamp);
  const now = Number(nowSec);
  if (!Number.isFinite(now) || Math.abs(now - ts) > toleranceSec) return { ok: false, reason: 'timestamp' };
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(timestamp + '.' + payload));
  const expected = hexFromBuffer(mac);
  const match = signatures.some((sig) => timingSafeEqualHex(sig, expected));
  return match ? { ok: true } : { ok: false, reason: 'mismatch' };
}
