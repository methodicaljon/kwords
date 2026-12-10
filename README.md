# Kwords

Kwords is a single-file word-of-the-day web app for ages 3 and 4. A child listens, traces, finds the picture, builds the word, then colours.

Open `index.html` in a browser. There is no build step.

`index.html` is configured for the live site with the public Supabase URL and publishable key. Clearing both values runs the app fully offline: progress stays on the device, and there is no account or paywall.

Parent accounts and the subscription (30-day trial, then $19.99 a month) are in [SETUP.md](SETUP.md). Canadian families are billed 19.99 CAD; everyone else is billed 19.99 USD. Stripe secrets stay in Supabase, not in this file.
