# Kwords

Kwords is a single-file word-of-the-day web app for ages 3–6 (preschool and kindergarten). A child listens, traces, finds the picture, builds the word, then colours. Ages 3 and 4 start on 3-letter words. Age 5 starts on 4-letter words. Age 6 starts on 5-letter words and blends. Age 3 traces the first letter only. Ages 4, 5 and 6 trace each letter and build the word. Everything is spoken by one recorded voice in `audio/`. The first page of a word plays one clip of the whole spelling, such as "C, A, T, cat". A wrong letter plays that letter's sound three times. A trial can choose which letters to practise and open a learning page of words, letters, and days played.

Open `index.html` in a browser. There is no build step. Host `manifest.webmanifest`, `sw.js`, and the Home Screen icons with the page so a returning parent can add Kwords to the phone.

`index.html` is configured for the live site with the public Supabase URL and publishable key. A new child plays 3 words free before creating an account. After that celebration, the 30-day free trial is the next step. Clearing both values runs the app fully offline, with no account and no paywall.

Parent accounts and the prices (30-day trial, then $6.99 a month or $39 a year) are in [SETUP.md](SETUP.md). Canada is billed the same numbers in CAD. Stripe secrets stay in Supabase, not in this file.
