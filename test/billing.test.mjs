import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  TRIAL_DAYS,
  applySubscriptionEvent,
  CHECKOUT_PRICES,
  billingIsEntitled,
  isLifetimeRow,
  billingNormalizeCurrency,
  buildCheckoutFields,
  checkoutBlockReason,
  checkoutReturnUrls,
  shouldGrantTrial,
  verifyStripeSignature,
} from '../supabase/functions/_shared/billing.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const sql = fs.readFileSync(path.join(root, 'kwords-setup.sql'), 'utf8');

function extractFunction(source, name) {
  const start = source.indexOf('function ' + name + '(');
  assert.notEqual(start, -1, name + ' missing from index.html');
  let i = source.indexOf('{', start);
  let depth = 0;
  for (; i < source.length; i++) {
    const ch = source[i];
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error('unclosed ' + name);
}

function clientFn(name) {
  return new Function(extractFunction(html, name) + '\nreturn ' + name + ';')();
}

const USER = '11111111-1111-4111-8111-111111111111';
const future = new Date(Date.now() + 86400000).toISOString();
const past = new Date(Date.now() - 86400000).toISOString();

test('entitlement matches the copy in index.html', () => {
  const client = clientFn('billingIsEntitled');
  const rows = [
    null,
    { status: 'active', current_period_end: future },
    { status: 'trialing', trial_end: future },
    { status: 'trialing', current_period_end: future, trial_end: past },
    { status: 'active', current_period_end: past },
    { status: 'active' },
    { status: 'past_due', current_period_end: future },
    { status: 'canceled', current_period_end: future },
    { status: 'unpaid' },
    { status: 'paused' },
    { status: 'incomplete' },
    { status: 'none' },
    { status: 'active', current_period_end: 'not-a-date' },
  ];
  for (const row of rows) {
    assert.equal(client(row, 1_700_000_000_000), billingIsEntitled(row, 1_700_000_000_000), JSON.stringify(row));
    assert.equal(client(row), billingIsEntitled(row), JSON.stringify(row));
  }
  assert.equal(billingIsEntitled({ status: 'active', current_period_end: future }), true);
  assert.equal(billingIsEntitled({ status: 'trialing', current_period_end: future }), true);
  assert.equal(billingIsEntitled({ status: 'past_due', current_period_end: future }), false);
  const now = Date.parse(future);
  assert.equal(billingIsEntitled({ status: 'active', current_period_end: future }, now), false);
});

test('currency is CAD only for Canada and matches the page', () => {
  const client = clientFn('billingNormalizeCurrency');
  const cases = [
    ['cad', 'US', 'cad'],
    ['USD', 'CA', 'usd'],
    ['', 'CA', 'cad'],
    ['', 'Canada', 'cad'],
    ['', 'can', 'cad'],
    ['', 'US', 'usd'],
    ['', 'GB', 'usd'],
    ['', '', 'usd'],
    [null, null, 'usd'],
  ];
  for (const [currency, country, want] of cases) {
    assert.equal(billingNormalizeCurrency(currency, country), want);
    assert.equal(client(currency, country), want);
  }
  assert.throws(() => billingNormalizeCurrency('eur', 'CA'), /usd or cad/);
});

test('checkout session is a 30-day subscription that always collects a card', () => {
  const urls = checkoutReturnUrls('https://words.example.com/app/index.html?x=1#/kid');
  assert.equal(urls.success, 'https://words.example.com/app/index.html?checkout=success');
  assert.equal(urls.cancel, 'https://words.example.com/app/index.html?checkout=cancel');
  assert.throws(() => checkoutReturnUrls('javascript:alert(1)'), /https/);
  assert.throws(() => checkoutReturnUrls('http://words.example.com/'), /https/);
  assert.equal(
    checkoutReturnUrls('http://localhost:8080/index.html').success,
    'http://localhost:8080/index.html?checkout=success',
  );

  const first = buildCheckoutFields({
    priceId: 'price_abc',
    customerId: 'cus_abc',
    userId: USER,
    currency: 'cad',
    successUrl: urls.success,
    cancelUrl: urls.cancel,
    trial: true,
  });
  assert.equal(first.mode, 'subscription');
  assert.equal(first.currency, 'cad');
  assert.equal(first.payment_method_collection, 'always');
  assert.equal(first['adaptive_pricing[enabled]'], 'false');
  assert.equal(first['subscription_data[trial_period_days]'], String(TRIAL_DAYS));
  assert.equal(first['subscription_data[trial_settings][end_behavior][missing_payment_method]'], 'cancel');
  assert.equal(first['line_items[0][price]'], 'price_abc');
  assert.equal(first['metadata[supabase_user_id]'], USER);
  assert.equal(first['subscription_data[metadata][supabase_user_id]'], USER);
  assert.equal(TRIAL_DAYS, 30);

  const again = buildCheckoutFields({
    priceId: 'price_abc', customerId: 'cus_abc', userId: USER, currency: 'usd',
    successUrl: urls.success, cancelUrl: urls.cancel, trial: false,
  });
  assert.equal(again['subscription_data[trial_period_days]'], undefined);
  assert.equal(again.payment_method_collection, 'always');

  const lifetime = buildCheckoutFields({
    priceId: CHECKOUT_PRICES.lifetime, customerId: 'cus_abc', userId: USER, currency: 'usd',
    successUrl: urls.success, cancelUrl: urls.cancel, lifetime: true, trial: false,
  });
  assert.equal(lifetime.mode, 'payment');
  assert.equal(lifetime['subscription_data[trial_period_days]'], undefined);
  assert.equal(lifetime['line_items[0][price]'], CHECKOUT_PRICES.lifetime);
  assert.equal(lifetime['metadata[price_id]'], CHECKOUT_PRICES.lifetime);
  assert.equal(shouldGrantTrial(null), true);
  assert.equal(shouldGrantTrial({ status: 'incomplete' }), true);
  assert.equal(shouldGrantTrial({ stripe_subscription_id: 'sub_123', status: 'canceled' }), false);
  assert.equal(shouldGrantTrial({ status: 'trialing', trial_end: future }), false);
});

test('a second checkout is blocked while a Stripe subscription is open', () => {
  assert.equal(checkoutBlockReason(null), null);
  assert.match(checkoutBlockReason({ status: 'trialing', current_period_end: future, stripe_subscription_id: 'sub_1' }), /already has a subscription/);
  assert.equal(checkoutBlockReason({ status: 'trialing', trial_end: future }), null);
  assert.match(checkoutBlockReason({ status: 'past_due' }), /Manage billing/);
  assert.match(checkoutBlockReason({ status: 'unpaid' }), /Manage billing/);
  assert.equal(checkoutBlockReason({ status: 'canceled', stripe_subscription_id: 'sub_1' }), null);
});

test('a day streak counts once per calendar day and resets after a miss', () => {
  const fn = new Function(
    [extractFunction(html, 'localDate'), extractFunction(html, 'parseDate'), extractFunction(html, 'addDays'), extractFunction(html, 'dayStreakVisible'), extractFunction(html, 'dayStreakAdvance')].join('\n')
    + '\nreturn { dayStreakVisible, dayStreakAdvance };',
  )();
  const today = '2026-12-15';
  const first = fn.dayStreakAdvance(null, today);
  assert.deepEqual(first, { n: 1, last: today });
  assert.equal(fn.dayStreakVisible(first, today), 1);
  assert.deepEqual(fn.dayStreakAdvance(first, today), { n: 1, last: today });
  const next = fn.dayStreakAdvance(first, '2026-12-16');
  assert.deepEqual(next, { n: 2, last: '2026-12-16' });
  assert.equal(fn.dayStreakVisible(first, '2026-12-16'), 1);
  assert.equal(fn.dayStreakVisible(first, '2026-12-17'), 0);
  assert.deepEqual(fn.dayStreakAdvance({ n: 4, last: '2026-12-13' }, today), { n: 1, last: today });
});

test('the page offers a playable first word and a no-card trial', () => {
  assert.match(html, /Help your child learn to read in just 5 minutes a day\./);
  assert.match(html, /Fun, interactive early reading activities for ages 3–6\./);
  assert.match(html, /Let’s Play! →/);
  assert.match(html, /Free to try · No signup · No credit card/);
  assert.match(html, /Save progress & continue free/);
  assert.match(html, /No credit card required/);
  assert.match(html, /hero_tap/);
  assert.match(html, /hero_hear/);
  assert.match(html, /hero_play/);
  assert.match(html, /trial_started_no_card/);
  assert.match(html, /return_visit/);
  assert.match(html, /kw_start_trial/);
  assert.match(sql, /function public\.kw_start_trial/);
  assert.match(sql, /hero_play/);
  assert.match(sql, /trial_started_no_card/);
  assert.match(sql, /return_visit/);
  assert.match(sql, /is_internal/);
  assert.match(html, /\$39/);
  assert.match(html, /\$6\.99/);
  assert.match(html, /parent_feedback/);
  assert.match(html, /What should we add next\?/);
  assert.match(html, /kwords\.daystreak/);
  assert.match(sql, /parent_feedback/);
  assert.match(sql, /detail text/);
  const migration = fs.readFileSync(path.join(root, 'supabase/migrations/20261215170000_parent_feedback_event.sql'), 'utf8');
  assert.match(migration, /parent_feedback/);
  assert.match(migration, /detail text/);
});

test('weekly recap counts only real sessions from this week', () => {
  const fn = new Function(
    [
      extractFunction(html, 'weekRange'),
      extractFunction(html, 'sessionDay'),
      extractFunction(html, 'inWeek'),
      extractFunction(html, 'weekWordList'),
      extractFunction(html, 'wordsPracticedThisWeek'),
      extractFunction(html, 'daysPracticedThisWeek'),
      extractFunction(html, 'wordsMasteredThisWeek'),
    ].join('\n') + '\nreturn { wordsPracticedThisWeek, daysPracticedThisWeek, wordsMasteredThisWeek, weekWordList };',
  )();
  const sessions = [
    { word: 'cat', mastered: true, session_date: '2026-12-28' },
    { word: 'dog', mastered: true, session_date: '2026-12-29' },
    { word: 'cat', mastered: false, session_date: '2026-12-30' },
    { word: 'sun', mastered: true, session_date: '2026-12-21' },
  ];
  assert.equal(fn.wordsPracticedThisWeek(sessions, '2026-12-30'), 2);
  assert.equal(fn.daysPracticedThisWeek(sessions, '2026-12-30'), 3);
  assert.equal(fn.wordsMasteredThisWeek(sessions, '2026-12-30'), 2);
  assert.deepEqual(fn.weekWordList(sessions, '2026-12-30'), ['cat', 'dog']);
  assert.equal(fn.wordsPracticedThisWeek([], '2026-12-30'), 0);
});

test('returning parents can see a weekly recap and a Home Screen prompt', () => {
  assert.match(html, /weekly_recap_shown/);
  assert.match(html, /a2hs_prompt_shown/);
  assert.match(html, /a2hs_prompt_dismissed/);
  assert.match(html, /a2hs_installed/);
  assert.match(html, /See this week’s recap/);
  assert.match(html, /Keep Kwords on the Home Screen/);
  assert.match(html, /Share, then Add to Home Screen/);
  assert.match(html, /rel="manifest"/);
  assert.match(html, /serviceWorker/);
  assert.match(sql, /weekly_recap_shown/);
  assert.match(sql, /a2hs_installed/);
  const migration = fs.readFileSync(path.join(root, 'supabase/migrations/20270101160000_weekly_recap_a2hs_events.sql'), 'utf8');
  assert.match(migration, /weekly_recap_shown/);
  assert.match(migration, /a2hs_prompt_dismissed/);
  const manifest = fs.readFileSync(path.join(root, 'manifest.webmanifest'), 'utf8');
  assert.match(manifest, /"display": "standalone"/);
  assert.equal(fs.existsSync(path.join(root, 'sw.js')), true);
  assert.equal(fs.existsSync(path.join(root, 'icon-192.png')), true);
  assert.equal(fs.existsSync(path.join(root, 'icon-512.png')), true);
});

test('webhook signature accepts v1 and rejects tampering, staleness, and v0', async () => {
  const payload = JSON.stringify({ id: 'evt_1', type: 'customer.subscription.updated' });
  const secret = 'whsec_test_secret_value';
  const now = 1_700_000_000;
  async function header(body, ts, extra = '') {
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(ts + '.' + body));
    const hex = [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, '0')).join('');
    return { hex, header: `t=${ts},v0=deadbeef,${extra}v1=${hex}` };
  }
  const good = await header(payload, now, 'secret=whsec_redacted,destination=we_123,payload=abcd,');
  assert.equal((await verifyStripeSignature({ payload, header: good.header, secret, nowSec: now })).ok, true);
  assert.equal((await verifyStripeSignature({ payload: payload + ' ', header: good.header, secret, nowSec: now })).ok, false);
  assert.equal((await verifyStripeSignature({ payload, header: good.header, secret, nowSec: now + 301 })).reason, 'timestamp');
  assert.equal((await verifyStripeSignature({ payload, header: `t=${now},v0=${good.hex}`, secret, nowSec: now })).ok, false);
  assert.equal((await verifyStripeSignature({ payload, header: good.header, secret: 'whsec_other', nowSec: now })).ok, false);
});

test('subscription events write status and ignore stale or unrelated ones', () => {
  const existing = { user_id: USER, status: 'trialing', last_event_created: 100, stripe_customer_id: 'cus_abc' };
  const stale = applySubscriptionEvent({
    existing,
    event: {
      created: 90,
      type: 'customer.subscription.updated',
      data: { object: { id: 'sub_1', customer: 'cus_abc', status: 'canceled', metadata: { supabase_user_id: USER } } },
    },
  });
  assert.equal(stale.action, 'ignore');
  assert.equal(stale.reason, 'stale');

  const updated = applySubscriptionEvent({
    existing,
    event: {
      created: 110,
      type: 'customer.subscription.updated',
      data: {
        object: {
          id: 'sub_1',
          customer: 'cus_abc',
          status: 'active',
          currency: 'cad',
          cancel_at_period_end: false,
          trial_end: null,
          metadata: { supabase_user_id: USER },
          items: { data: [{ current_period_end: 1_700_086_400, price: { id: 'price_abc' } }] },
        },
      },
    },
  });
  assert.equal(updated.action, 'upsert');
  assert.equal(updated.userId, USER);
  assert.equal(updated.patch.status, 'active');
  assert.equal(updated.patch.currency, 'cad');
  assert.equal(updated.patch.price_id, 'price_abc');
  assert.equal(updated.patch.current_period_end, new Date(1_700_086_400 * 1000).toISOString());

  const removed = applySubscriptionEvent({
    existing,
    event: {
      created: 120,
      type: 'customer.subscription.deleted',
      data: { object: { id: 'sub_1', customer: 'cus_abc', status: 'canceled', metadata: { supabase_user_id: USER } } },
    },
  });
  assert.equal(removed.patch.status, 'canceled');

  const checkout = applySubscriptionEvent({
    existing: { user_id: USER, status: 'active', last_event_created: 50 },
    event: {
      created: 130,
      type: 'checkout.session.completed',
      data: { object: { mode: 'subscription', customer: 'cus_abc', subscription: 'sub_1', client_reference_id: USER, currency: 'usd' } },
    },
  });
  assert.equal(checkout.preserveStatus, true);
  assert.equal(checkout.patch.status, undefined);
  assert.equal(checkout.patch.last_event_created, undefined);

  const firstCheckout = applySubscriptionEvent({
    existing: null,
    event: {
      created: 10,
      type: 'checkout.session.completed',
      data: { object: { mode: 'subscription', customer: { id: 'cus_new' }, metadata: { supabase_user_id: USER } } },
    },
  });
  assert.equal(firstCheckout.patch.status, 'incomplete');
  assert.equal(firstCheckout.patch.stripe_customer_id, 'cus_new');

  const lifetimePay = applySubscriptionEvent({
    existing: null,
    event: {
      created: 20,
      type: 'checkout.session.completed',
      data: { object: { mode: 'payment', payment_status: 'paid', customer: 'cus_life', currency: 'usd', metadata: { supabase_user_id: USER, price_id: CHECKOUT_PRICES.lifetime } } },
    },
  });
  assert.equal(lifetimePay.action, 'upsert');
  assert.equal(lifetimePay.patch.status, 'active');
  assert.equal(lifetimePay.patch.price_id, CHECKOUT_PRICES.lifetime);
  assert.equal(lifetimePay.patch.stripe_subscription_id, null);
  assert.equal(lifetimePay.patch.current_period_end, null);
  const lifetimeRow = { status: 'active', price_id: CHECKOUT_PRICES.lifetime, stripe_subscription_id: null };
  assert.equal(isLifetimeRow(lifetimeRow), true);
  assert.equal(billingIsEntitled(lifetimeRow), true);
  const wiped = applySubscriptionEvent({
    existing: { user_id: USER, status: 'active', price_id: CHECKOUT_PRICES.lifetime, stripe_subscription_id: null, last_event_created: 20 },
    event: { created: 30, type: 'customer.subscription.deleted', data: { object: { id: 'sub_old', customer: 'cus_life', status: 'canceled', metadata: { supabase_user_id: USER } } } },
  });
  assert.equal(wiped.action, 'ignore');
  assert.equal(wiped.reason, 'lifetime');

  const deferred = applySubscriptionEvent({
    existing: null,
    event: { created: 10, type: 'customer.subscription.updated', data: { object: { id: 'sub_x', customer: 'cus_x', status: 'active' } } },
  });
  assert.equal(deferred.action, 'defer');
  assert.equal(applySubscriptionEvent({
    existing: null,
    event: { created: 10, type: 'invoice.paid', data: { object: { id: 'in_1' } } },
  }).reason, 'unhandled');
});

test('new checkout rejects lifetime before calling Stripe', () => {
  const src = fs.readFileSync(path.join(root, 'supabase/functions/create-checkout/index.ts'), 'utf8');
  const gate = src.indexOf("Lifetime is no longer available. Choose monthly or yearly.");
  const stripe = src.indexOf('stripeRequest(');
  assert.ok(gate > 0 && stripe > gate);
  assert.doesNotMatch(html, /\$29/);
  assert.doesNotMatch(html, /Get lifetime/);
  assert.doesNotMatch(html, /Launch deal/);
  assert.match(html, /\$39/);
  assert.match(html, /\$6\.99/);
});

test('weekly mastered count uses the first mastery in the Monday week', () => {
  const count = clientFn('wordsMasteredThisWeek');
  const line = clientFn('weekMasteredLine');
  assert.equal(count([], '2026-12-16'), 0);
  assert.equal(line(0), '0 words mastered this week');
  assert.equal(line(1), '1 word mastered this week');
  assert.equal(line(3), '3 words mastered this week');
  assert.equal(count([
    { word: 'cat', mastered: true, session_date: '2026-12-16' },
    { word: 'dog', mastered: true, session_date: '2026-12-16' },
    { word: 'sun', mastered: true, session_date: '2026-12-16' },
  ], '2026-12-16'), 3);
  assert.equal(count([
    { word: 'cat', mastered: true, session_date: '2026-12-16' },
    { word: 'dog', mastered: true, session_date: '2026-12-14' },
    { word: 'sun', mastered: true, session_date: '2026-12-20' },
    { word: 'pig', mastered: true, session_date: '2026-12-13' },
    { word: 'cat', mastered: true, session_date: '2026-12-10' },
    { word: 'hat', mastered: false, session_date: '2026-12-16' },
    { word: 'bus', mastered: true, session_date: '2026-12-18' },
    { word: 'bus', mastered: true, session_date: '2026-12-01' },
  ], '2026-12-16'), 2);
  assert.equal(count([{ word: 'cat', mastered: true, session_date: '2026-12-13' }], '2026-12-13'), 1);
  assert.equal(count([{ word: 'cat', mastered: true, session_date: '2026-12-13' }], '2026-12-14'), 0);
  assert.equal(count([{ word: 'cat', mastered: true, session_date: '2026-12-14' }], '2026-12-14'), 1);
  assert.match(html, /case 'review'/);
  assert.match(html, /id: 'play-again'/);
  assert.match(html, /id: 'week-mastered'/);
  assert.match(html, /What should we add next\?/);
  assert.match(html, /Let’s Play!/);
});

test('mobile audio unlocks on the first tap and resumes after the tab is shown', () => {
  assert.match(html, /data:audio\/wav;base64,/);
  assert.match(html, /playsinline/);
  assert.match(html, /function chime\(/);
  assert.match(html, /Speech\.warm\(/);
  assert.match(html, /Sound\.resume\(\)/);
  assert.match(html, /Speech\.resume\(\)/);
  assert.doesNotMatch(html, /addEventListener\('pointerdown', unlock, \{ once: true/);
  assert.match(html, /visibilitychange/);
  assert.match(html, /pageshow/);
});

test('the committed app has the public project config and no Stripe secrets', () => {
  assert.match(html, /supabaseUrl:\s*"https:\/\/xfhfsldiewnumxbtypgl\.supabase\.co"/);
  assert.match(html, /supabaseKey:\s*"sb_publishable_/);
  assert.doesNotMatch(html, /sk_(live|test)_/);
  assert.doesNotMatch(html, /whsec_/);
  assert.doesNotMatch(html, /rk_(live|test)_/);
  assert.doesNotMatch(html, /eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9/);
  assert.doesNotMatch(sql, /sk_(live|test)_/);
  assert.doesNotMatch(sql, /whsec_/);
  assert.match(sql, /CHANGE ME/);
  assert.match(sql, /create table if not exists public\.subscriptions/);
  assert.match(sql, /subscriptions_select_own/);
  assert.match(sql, /auth\.uid\(\) = user_id/);
  for (const name of ['kw_log_sessions', 'kw_delete_kid', 'kw_submit_feedback', 'kw_compare', 'kw_my_feedback', 'kw_board', 'kw_vote', 'kw_admin_report', 'kw_admin_update_feedback']) {
    assert.match(sql, new RegExp('function public\\.' + name));
  }
  assert.match(html, /function billingGuessCountry\(/);
  assert.match(html, /Screens\.account/);
});
