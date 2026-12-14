# Світло — DTEK Kyiv outage schedule

Static site (GitHub Pages) + GitHub Actions that scrape https://www.dtek-kem.com.ua/ua/shutdowns.

1. Create a repo, upload all these files, push to `main`.
2. Settings → Pages → Deploy from branch → `main` / root.
3. Settings → Actions → General → Workflow permissions → **Read and write**.
4. Actions tab → run **Update addresses** once (slow, crawls every street → `data/addresses.json`), then **Update schedule**.
   After that addresses refresh weekly (Monday 03:00 UTC) and the schedule refreshes whenever **Update schedule** is triggered.

## Hourly schedule refresh (cron-job.org)
GitHub's own cron is slow and unreliable, so the schedule is triggered externally:
1. Create a fine-grained GitHub token with **Actions: Read and write** for this repo.
2. In cron-job.org create a job, every hour, `POST` to
   `https://api.github.com/repos/<user>/<repo>/actions/workflows/schedule.yml/dispatches`
   with headers `Authorization: Bearer <token>`, `Accept: application/vnd.github+json`
   and body `{"ref":"main"}`.
3. The workflow also has a fallback GitHub cron every 3 hours.

Local run (if DTEK blocks GitHub's servers): `npm install && npx playwright install chromium && node scripts/scrape.mjs index`, then commit `data/`.

## Telegram notifications
See [TELEGRAM.md](TELEGRAM.md).
