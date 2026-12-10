# Set up Kwords accounts and billing

Do this once. The app stays a single `index.html`. Leave `supabaseUrl` and `supabaseKey` empty until the last step — empty means the app runs offline with no accounts.

You need the [Supabase CLI](https://supabase.com/docs/guides/cli/getting-started) for the function deploy. Everything else is the Supabase and Stripe dashboards.

## 1. Supabase project

1. Create a project at [supabase.com/dashboard](https://supabase.com/dashboard).
2. Open `kwords-setup.sql`. Edit the line marked `CHANGE ME` and replace `change-me-please` with a long private passcode (the internal report uses it).
3. Supabase → **SQL Editor** → New query → paste the whole file → **Run**.

## 2. Auth

Supabase → **Authentication** → **Sign In / Providers** → **Email**:

- Email on.
- **Confirm email** off, so a parent can pay right after signing up. (If you leave it on, they confirm the email, sign in, then start the trial.)

**Authentication** → **URL configuration**:

- **Site URL**: the https address of the site, with no hash. Example: `https://words.example.com/`
- **Redirect URLs**: that same address, and `https://words.example.com/**`

## 3. Stripe prices

Three prices on product `prod_VmUaR2wvYVKDxf`. Each is USD with a CAD currency option at the same number. Checkout asks for CAD in Canada and USD otherwise. It does not convert into a third currency.

| Plan | Amount | Price id | Checkout |
| --- | --- | --- | --- |
| Monthly | 6.99 | `price_1Ul3CpDWDXVUBixjLTEnxq7M` | subscription, 30-day trial |
| Yearly | 39 | `price_1Ul3CsDWDXVUBixjfzj56cUv` | subscription, 30-day trial |
| Lifetime | 29 | `price_1Ul3CtDWDXVUBixjcwgEKEbs` | one payment, no trial |

The old 19.99 price `price_1UkvbHDWDXVUBixjqznikshY` stays for people already subscribed. New checkout does not offer it. The ids live in `supabase/functions/_shared/billing.mjs`. A paid lifetime row is `status: active` with that price id and no subscription id, which the app treats as premium.

The live prices above are already created. Do not make another 19.99 price for new sign-ups.

**Customer portal** (so parents can cancel): **Settings** → **Billing** → **Customer portal** → turn it on, allow cancellation, and save. The direct page is [dashboard.stripe.com/test/settings/billing/portal](https://dashboard.stripe.com/test/settings/billing/portal) in test mode.

## 4. Deploy the three functions

From the project folder (the one that contains `supabase/` and `index.html`), with your project ref from Supabase → **Project Settings** → **General**:

```bash
supabase login
supabase link --project-ref YOUR_PROJECT_REF
supabase functions deploy create-checkout
supabase functions deploy create-portal
supabase functions deploy stripe-webhook --no-verify-jwt
```

`stripe-webhook` must skip the JWT check. Stripe does not send a Supabase token. The function checks Stripe’s signature instead.

Set secrets (test keys first). No quotes needed if the values have no spaces. These never go in `index.html`.

```bash
supabase secrets set STRIPE_SECRET_KEY=sk_test_XXX STRIPE_WEBHOOK_SECRET=whsec_XXX
```

`STRIPE_WEBHOOK_SECRET` comes from the next step. You can set the key and price id now, then set the webhook secret after.

`SUPABASE_URL`, `SUPABASE_ANON_KEY`, and `SUPABASE_SERVICE_ROLE_KEY` are already on the functions. You do not set those.

## 5. Stripe webhook

**Developers** → **Webhooks** → **Add endpoint**.

- URL: `https://YOUR_PROJECT_REF.supabase.co/functions/v1/stripe-webhook`
- Events:
  - `checkout.session.completed`
  - `customer.subscription.created`
  - `customer.subscription.updated`
  - `customer.subscription.deleted`

Open the endpoint, reveal the **signing secret** (`whsec_...`), then:

```bash
supabase secrets set STRIPE_WEBHOOK_SECRET=whsec_XXX
```

## 6. Turn the app on

Host `index.html` at the https address from step 2. Stripe cannot send a parent back to a file opened on the phone.

Supabase → **Project Settings** → **API Keys**. Copy the **Project URL** and the **publishable** key (or the legacy **anon** key).

At the top of `index.html`, fill only these two. Leave them as empty strings in git.

```javascript
window.KWORDS_CONFIG = window.KWORDS_CONFIG || {
  appName: "Kwords",
  supabaseUrl: "https://YOUR_PROJECT_REF.supabase.co",
  supabaseKey: "YOUR_PUBLISHABLE_OR_ANON_KEY"
};
```

Upload that file to the host.

## 7. Try it

1. Open the https address. A grown-up question appears, then sign up.
2. Choose **Canada** or **Other countries**. **Start the free trial**.
3. Card `4242 4242 4242 4242`, any future date, any CVC, any postal code.
4. You should land back on Kwords with lessons unlocked. **For grown-ups → Settings → Manage billing** opens the cancel page.

Canada is billed the same numbers in **CAD**. Every other choice is **USD**. Monthly and yearly include a 30-day trial. Lifetime is one payment of 29 and does not start a trial. The card is saved immediately on a trial and the first charge is when the trial ends. A second trial is not offered after a subscription has existed. A lifetime purchase stays premium. Canceling a subscription keeps access until the period ends; a failed payment locks lessons until the card is updated in Manage billing.

## Go live

Repeat the price, the portal save, and the webhook in **live** mode (live price id, live `sk_live_...`, live `whsec_...`). Then:

```bash
supabase secrets set STRIPE_SECRET_KEY=sk_live_XXX STRIPE_WEBHOOK_SECRET=whsec_XXX
```

Switch all three together. Test customers are not live customers. If a test id gets stuck on an account, delete that row in **Table Editor → subscriptions**.

Lesson progress still stays on the device. Signing in on a new phone unlocks lessons and does not copy children or stickers over. The passcode from `CHANGE ME` opens `your-site/#/internal`.
