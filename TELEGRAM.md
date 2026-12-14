# Telegram notifications — setup

What you get: subscribers receive «🟡 Світло є (за графіком)», «⚫ Світла нема (за графіком)»,
«⚠️ Вимкнуть через 30хв!», and a picture + caption when *their* group's schedule changes.

How it works: the site button opens the bot with the user's group in the link → the bot (Cloudflare Worker,
free) remembers the chat → the Worker sends on/off/30-min messages every minute → the GitHub Action sends
the "schedule changed" picture right after each schedule refresh. The bot token only ever lives in
Cloudflare / GitHub **secrets**, never in the code.

## 1. Create the bot
1. Telegram → **@BotFather** → `/newbot` → pick a name and a username (must end in `bot`).
2. Save the **token** (looks like `123456:ABC…`) and the **username**.

## 2. Cloudflare Worker (free)
1. https://dash.cloudflare.com → sign up → **Workers & Pages** → **Create** → **Hello World** → name it `svitlo-bot` → **Deploy**.
2. **Edit code** → delete everything → paste the whole of `worker/worker.js` → **Deploy**.
3. **Storage & databases → KV → Create** a namespace called `svitlo`.
4. Worker → **Settings → Bindings → Add → KV namespace** → variable name `KV` → choose `svitlo` → Deploy.
5. Worker → **Settings → Variables and Secrets → Add**:
   - `BOT_TOKEN` — type **Secret** — the token from BotFather
   - `ADMIN_KEY` — type **Secret** — a long random string you invent (20+ characters, letters/digits)
   - `SITE_URL` — type **Text** — your site, e.g. `https://romclik.github.io/svitlo-site` (no trailing slash)
6. Worker → **Settings → Trigger Events → Cron Triggers → Add** → `* * * * *` (every minute).
7. Open in the browser: `https://<your-worker>.workers.dev/setup?key=<ADMIN_KEY>` — you should see JSON with `"ok":true`.
   This connects Telegram to the Worker. (Do it again if you ever change `BOT_TOKEN` or `ADMIN_KEY`.)

## 3. GitHub
1. Repo → **Settings → Secrets and variables → Actions → New repository secret**, add three:
   - `TELEGRAM_BOT_TOKEN` — the BotFather token
   - `WORKER_URL` — `https://<your-worker>.workers.dev` (no trailing slash)
   - `ADMIN_KEY` — the same string as in Cloudflare
2. Open `index.html`, find `const TG_BOT='';` and put the bot username (without @) between the quotes.
3. Make sure these files are uploaded: `worker/worker.js`, `scripts/notify.mjs`, `assets/Montserrat-ExtraBold.ttf`,
   `package.json`, `package-lock.json`, and the updated `.github/workflows/schedule.yml`.

## 4. Test
- Open the site → enter an address → press **🔔 Сповіщення в Telegram** → **Start**. The bot confirms the subscription.
- `/status` shows the current state, `/stop` unsubscribes. Anyone can also just send the bot their queue number, e.g. `2.1`.
- Run **Actions → Update schedule** manually once to check that it finishes green.

## Notes
- Change the message texts at the top of `worker/worker.js` (`MSG`).
- Free-plan limit: the Worker sends ~35 messages per minute and queues the rest, so a burst of several
  hundred subscribers on the same minute is spread over a few minutes. On the paid Workers plan ($5/mo)
  raise `SEND_PER_RUN` to ~900.
- "Schedule changed" pictures go out when the **Update schedule** workflow runs (cron-job.org), so they arrive
  with that delay — run it every 10–15 minutes if you want them faster.
- If the token ever leaks: `/revoke` in @BotFather, then update both secrets and open `/setup` again.
