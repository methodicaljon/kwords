import { applySubscriptionEvent, idOf, userIdFromStripe, verifyStripeSignature } from '../_shared/billing.mjs';
import {
  errorResponse,
  json,
  loadSubscription,
  requireEnv,
  saveSubscription,
  stripeRequest,
  stripeSecret,
  supabaseEnv,
} from '../_shared/http.mjs';

Deno.serve(async (req) => {
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405);
  try {
    const payload = await req.text();
    if (!payload || payload.length > 1_000_000) return json({ error: 'Invalid payload' }, 400);
    const header = req.headers.get('stripe-signature') || '';
    const verified = await verifyStripeSignature({
      payload,
      header,
      secret: requireEnv('STRIPE_WEBHOOK_SECRET'),
      nowSec: Math.floor(Date.now() / 1000),
    });
    if (!verified.ok) return json({ error: 'Invalid signature' }, 400);

    let event;
    try { event = JSON.parse(payload); }
    catch (e) { return json({ error: 'Invalid payload' }, 400); }

    const supa = supabaseEnv();
    const result = await applyEvent(supa, event);
    if (event.type === 'checkout.session.completed' && result !== 'failed') {
      const subscriptionId = idOf(event.data && event.data.object && event.data.object.subscription);
      if (subscriptionId) {
        try {
          const subscription = await stripeRequest(stripeSecret(), 'GET', '/subscriptions/' + encodeURIComponent(subscriptionId));
          await applyEvent(supa, {
            id: event.id + ':sub',
            type: 'customer.subscription.updated',
            created: event.created,
            data: { object: subscription },
          });
        } catch (err) {
          console.error('[kwords] webhook subscription fetch', err && err.message);
        }
      }
    }
    return json({ received: true });
  } catch (err) {
    console.error('[kwords] stripe-webhook', err && err.message);
    return errorResponse(err);
  }
});

async function applyEvent(supa, event) {
  const obj = event && event.data && event.data.object;
  const hintedUser = userIdFromStripe(obj);
  const customerId = idOf(obj && obj.customer);
  let existing = null;
  if (hintedUser || customerId) {
    existing = await loadSubscription(supa, {
      userId: hintedUser || undefined,
      customerId: customerId || undefined,
    });
  }
  let decision = applySubscriptionEvent({ existing, event });
  if (decision.action === 'defer' && decision.customerId) {
    existing = await loadSubscription(supa, { customerId: decision.customerId });
    decision = applySubscriptionEvent({ existing, event });
  }
  if (decision.action === 'defer') {
    console.error('[kwords] webhook event had no user', event && event.type, event && event.id);
    return 'ignored';
  }
  if (decision.action === 'ignore') return 'ignored';
  const patch = { ...decision.patch };
  if (decision.preserveStatus) delete patch.status;
  await saveSubscription(supa, decision.userId, patch);
  return 'saved';
}
