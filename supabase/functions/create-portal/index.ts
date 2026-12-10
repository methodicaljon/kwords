import { isUuid, safePageUrl } from '../_shared/billing.mjs';
import {
  errorResponse,
  json,
  loadSubscription,
  optionsResponse,
  readJson,
  requireUser,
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
    const returnUrl = safePageUrl(body.returnUrl);
    const existing = await loadSubscription(supa, { userId: user.id });
    if (!existing || !existing.stripe_customer_id) {
      return json({ error: 'Start a subscription before managing billing.' }, 400);
    }
    const portal = await stripeRequest(stripeSecret(), 'POST', '/billing_portal/sessions', {
      customer: existing.stripe_customer_id,
      return_url: returnUrl,
    });
    if (!portal.url) throw new Error('Stripe did not return a billing link.');
    return json({ url: portal.url });
  } catch (err) {
    console.error('[kwords] create-portal', err && err.message);
    return errorResponse(err);
  }
});
