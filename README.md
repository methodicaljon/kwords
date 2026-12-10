# Kwords

Kwords is a single-file word-of-the-day web app for ages 3 and 4. A child listens, traces, finds the picture, builds the word, then colours. Everything is spoken by one recorded voice in `audio/`. The first page of a word plays one clip of the whole spelling, such as "C, A, T, cat". A wrong letter plays that letter's sound three times. A trial can choose which letters to practise and open a learning page of words, letters, and days played.

Open `index.html` in a browser. There is no build step.

`index.html` is configured for the live site with the public Supabase URL and publishable key. A new child plays the first lesson before creating an account. After that celebration, a subscription is required to keep going. Clearing both values runs the app fully offline, with no account and no paywall.

Parent accounts and the subscription (30-day trial, then $19.99 a month) are in [SETUP.md](SETUP.md). Canadian families are billed 19.99 CAD; everyone else is billed 19.99 USD. Stripe secrets stay in Supabase, not in this file.
