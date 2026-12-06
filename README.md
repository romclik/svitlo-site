# Світло — DTEK Kyiv outage schedule

Static site (GitHub Pages) + GitHub Actions that scrape https://www.dtek-kem.com.ua/ua/shutdowns.

1. Create a repo, upload all these files, push to `main`.
2. Settings → Pages → Deploy from branch → `main` / root.
3. Settings → Actions → General → Workflow permissions → **Read and write**.
4. Actions tab → run **Update addresses** once (slow, crawls every street → `data/addresses.json`), then **Update schedule**.
   After that the schedule refreshes every ~15 min and addresses weekly.

Local run (if DTEK blocks GitHub's servers): `npm install && npx playwright install chromium && node scripts/scrape.mjs index`, then commit `data/`.
