import {
  billingNormalizeCurrency,
  buildCheckoutFields,
  checkoutBlockReason,
  checkoutReturnUrls,
  isUuid,
  priceForPlan,
  shouldGrantTrial,
} from '../_shared/billing.mjs';
import {
  errorResponse,
  json,
  loadSubscription,
  optionsResponse,
  readJson,
  requireUser,
  saveSubscription,
  stripeRequest,
  stripeSecret,
  supabaseEnv,
} from '../_shared/http.mjs';

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return optionsResponse();
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405);
  try {
    const supa = supabaseEnv();
    const user = await requireUser(req, supa);
    if (!user || !isUuid(user.id)) return json({ error: 'Sign in first.' }, 401);
    const body = await readJson(req);
    if (body.plan === 'lifetime') {
      return json({ error: 'Lifetime is no longer available. Choose monthly or yearly.' }, 400);
    }
    const currency = billingNormalizeCurrency(body.currency, body.country);
    const urls = checkoutReturnUrls(body.returnUrl);
    const existing = await loadSubscription(supa, { userId: user.id });
    const blocked = checkoutBlockReason(existing);
    if (blocked) return json({ error: blocked }, 409);

    const plan = body.plan === 'month' ? 'month' : 'year';
    const secret = stripeSecret();
    const priceId = priceForPlan(plan);
    let customerId = existing && existing.stripe_customer_id;
    if (customerId && !/^cus_[A-Za-z0-9]+$/.test(customerId)) customerId = null;
    if (!customerId) {
      const customerFields = { 'metadata[supabase_user_id]': user.id };
      if (user.email) customerFields.email = user.email;
      const customer = await stripeRequest(secret, 'POST', '/customers', customerFields);
      customerId = customer.id;
      await saveSubscription(supa, user.id, {
        stripe_customer_id: customerId,
        status: existing && existing.status ? existing.status : 'incomplete',
      });
    }

    const session = await stripeRequest(secret, 'POST', '/checkout/sessions', buildCheckoutFields({
      priceId,
      customerId,
      userId: user.id,
      currency,
      successUrl: urls.success,
      cancelUrl: urls.cancel,
      trial: shouldGrantTrial(existing),
    }));
    if (!session.url) throw new Error('Stripe did not return a checkout link.');
    return json({ url: session.url });
  } catch (err) {
    console.error('[kwords] create-checkout', err && err.message);
    return errorResponse(err);
  }
});
