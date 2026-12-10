export const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

export function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

export function optionsResponse() {
  return new Response(null, { status: 204, headers: corsHeaders });
}

export async function readJson(req) {
  let data;
  try { data = await req.json(); }
  catch (e) { throw Object.assign(new Error('Expected JSON.'), { status: 400 }); }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw Object.assign(new Error('Expected JSON.'), { status: 400 });
  }
  return data;
}

export function requireEnv(name) {
  const value = Deno.env.get(name);
  if (!value || !String(value).trim()) throw Object.assign(new Error('Missing ' + name), { status: 500 });
  return String(value).trim();
}

export function supabaseEnv() {
  const url = requireEnv('SUPABASE_URL').replace(/\/+$/, '');
  const service = requireEnv('SUPABASE_SERVICE_ROLE_KEY');
  const anon = (Deno.env.get('SUPABASE_ANON_KEY') || Deno.env.get('SUPABASE_PUBLISHABLE_KEY') || '').trim();
  if (!anon) throw Object.assign(new Error('Missing SUPABASE_ANON_KEY'), { status: 500 });
  return { url, service, anon };
}

export function stripeSecret() {
  const secret = requireEnv('STRIPE_SECRET_KEY');
  if (!/^(sk|rk)_(test|live)_/.test(secret)) {
    throw Object.assign(new Error('STRIPE_SECRET_KEY should be a Stripe secret key (sk_...).'), { status: 500 });
  }
  return secret;
}

export function stripePriceId() {
  const priceId = requireEnv('STRIPE_PRICE_ID');
  if (!/^price_[A-Za-z0-9]+$/.test(priceId)) {
    throw Object.assign(new Error('STRIPE_PRICE_ID should look like price_...'), { status: 500 });
  }
  return priceId;
}

export async function requireUser(req, supa) {
  const header = req.headers.get('Authorization') || '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!token || token === supa.anon || token === supa.service) return null;
  const res = await fetch(supa.url + '/auth/v1/user', {
    headers: { Authorization: 'Bearer ' + token, apikey: supa.anon },
  });
  if (!res.ok) return null;
  const user = await res.json().catch(() => null);
  if (!user || typeof user.id !== 'string') return null;
  return { id: user.id, email: typeof user.email === 'string' ? user.email : '' };
}

export async function rest(supa, path, { method = 'GET', body, prefer } = {}) {
  const res = await fetch(supa.url + '/rest/v1/' + path, {
    method,
    headers: {
      apikey: supa.service,
      Authorization: 'Bearer ' + supa.service,
      'Content-Type': 'application/json',
      Accept: 'application/json',
      Prefer: prefer || 'return=representation',
    },
    body: body == null ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data = null;
  if (text) {
    try { data = JSON.parse(text); } catch (e) { data = { message: text.slice(0, 300) }; }
  }
  if (!res.ok) {
    const msg = (data && (data.message || data.hint || data.error)) || ('Database error ' + res.status);
    throw Object.assign(new Error(typeof msg === 'string' ? msg : 'Database error'), { status: 500 });
  }
  return data;
}

export async function loadSubscription(supa, { userId, customerId } = {}) {
  let filter = '';
  if (userId && customerId) filter = `or=(user_id.eq.${userId},stripe_customer_id.eq.${encodeURIComponent(customerId)})`;
  else if (userId) filter = `user_id=eq.${userId}`;
  else if (customerId) filter = `stripe_customer_id=eq.${encodeURIComponent(customerId)}`;
  else return null;
  const rows = await rest(supa, `subscriptions?${filter}&select=*`);
  return Array.isArray(rows) && rows.length ? rows[0] : null;
}

export async function saveSubscription(supa, userId, patch) {
  const row = { ...patch, user_id: userId, updated_at: new Date().toISOString() };
  for (const key of Object.keys(row)) if (row[key] === undefined) delete row[key];
  const rows = await rest(supa, 'subscriptions?on_conflict=user_id', {
    method: 'POST',
    body: row,
    prefer: 'resolution=merge-duplicates,return=representation',
  });
  return Array.isArray(rows) ? rows[0] : rows;
}

export async function stripeRequest(secret, method, path, fields) {
  let body;
  if (fields) {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(fields)) {
      if (value == null || value === '') continue;
      params.append(key, String(value));
    }
    body = params;
  }
  const res = await fetch('https://api.stripe.com/v1' + path, {
    method,
    headers: {
      Authorization: 'Bearer ' + secret,
      ...(body ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
    },
    body,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = (data.error && data.error.message) || 'Stripe rejected the request.';
    throw Object.assign(new Error(msg), { status: res.status >= 500 ? 502 : 400 });
  }
  return data;
}

export function errorResponse(err) {
  const status = err && err.status >= 400 && err.status < 600 ? err.status : 500;
  const message = (err && err.message) || 'Something went wrong.';
  return json({ error: message }, status);
}
