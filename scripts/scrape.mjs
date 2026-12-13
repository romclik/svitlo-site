// node scripts/scrape.mjs schedule   -> data/schedule.json (fast, every 15 min)
// node scripts/scrape.mjs index      -> data/addresses.json (slow, street+house -> group)
import { chromium } from 'playwright';
import fs from 'node:fs/promises';

await fs.mkdir('data', { recursive: true });
const MODE = process.argv[2] || 'schedule';
const BASE = process.env.DTEK_BASE || 'https://www.dtek-kem.com.ua';
const CITY = process.env.DTEK_CITY || 'м. Київ';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const readJson = async f => { try { return JSON.parse(await fs.readFile(f, 'utf8')); } catch { return null; } };

const browser = await chromium.launch({ headless: true, args: ['--disable-blink-features=AutomationControlled'] });
const ctx = await browser.newContext({
  locale: 'uk-UA', timezoneId: 'Europe/Kyiv', viewport: { width: 1366, height: 800 },
  userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
});
const page = await ctx.newPage();

async function open() {
  await page.goto(`${BASE}/ua/shutdowns`, { waitUntil: 'domcontentloaded', timeout: 90000 });
  await page.waitForSelector('meta[name="csrf-token"]', { state: 'attached', timeout: 60000 });
}

async function ajaxOnce(method, pairs) {
  return page.evaluate(async ({ method, pairs }) => {
    const token = document.querySelector('meta[name="csrf-token"]')?.content;
    const body = new URLSearchParams({ method });
    pairs.forEach(([n, v], i) => { body.set(`data[${i}][name]`, n); body.set(`data[${i}][value]`, v); });
    const r = await fetch('/ua/ajax', {
      method: 'POST', credentials: 'same-origin', body,
      headers: { 'x-requested-with': 'XMLHttpRequest', 'x-csrf-token': token, 'content-type': 'application/x-www-form-urlencoded; charset=UTF-8' },
    });
    const t = await r.text();
    try { return { status: r.status, json: JSON.parse(t) }; } catch { return { status: r.status, text: t.slice(0, 200) }; }
  }, { method, pairs });
}

async function ajax(method, pairs, tries = 4) {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await ajaxOnce(method, pairs);
      if (r.json?.result) return r.json;
      if (r.status === 400 || r.status === 403) await open();
    } catch { /* retry */ }
    await sleep(1500 * (i + 1));
  }
  return null;
}

async function getStreets() {
  const j = await ajax('getStreets', [], 2) || await ajax('getStreets', [['city', CITY]], 2);
  if (!j) throw new Error('getStreets failed (blocked by DTEK?)');
  const s = j.streets;
  return Array.isArray(s) ? s : (s[CITY] || Object.values(s).flat());
}

const homeNum = street => ajax('getHomeNum', [['city', CITY], ['street', street], ['updateFact', new Date().toLocaleString('uk-UA')]]);

async function saveSchedule(j) {
  if (!j?.fact?.data) throw new Error('No fact.data in response');
  const out = { update: j.update || j.fact.update || null, fact: j.fact, preset: j.preset };
  await fs.writeFile('data/schedule.json', JSON.stringify(out));
  console.log('schedule.json saved, DTEK update:', out.update);
}

try {
await open();

if (MODE === 'schedule') {
  const old = await readJson('data/addresses.json');
  const seeds = process.env.SEED_STREET ? [process.env.SEED_STREET]
    : Object.keys(old?.streets || {}).slice(0, 3);
  if (!seeds.length) seeds.push((await getStreets())[0]);
  let saved = false, lastErr;
  for (const street of seeds) {
    try { await saveSchedule(await homeNum(street)); saved = true; break; }
    catch (e) { lastErr = e; console.warn(`seed "${street}" failed:`, e.message); }
  }
  if (!saved) throw lastErr;
} else {
  const streets = await getStreets();
  const out = (await readJson('data/addresses.json')) || { streets: {} };
  out.city = CITY; let done = 0, failed = 0, i = 0;
  console.log('streets:', streets.length);
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (i < streets.length) {
      const s = streets[i++];
      const j = await homeNum(s);
      if (!j) { failed++; continue; }
      const houses = {};
      for (const [h, v] of Object.entries(j.data || {})) { const g = v?.sub_type_reason?.[0]; if (g) houses[h] = g; }
      out.streets[s] = houses;
      if (++done % 200 === 0) console.log(`${done}/${streets.length}, failed ${failed}`);
    }
  }));
  console.log(`done ${done}, failed ${failed}`);
  if (done < streets.length * 0.5) throw new Error('Too many failures, not saving');
  out.updated = new Date().toISOString();
  await fs.writeFile('data/addresses.json', JSON.stringify(out));
}
} finally {
  await browser.close();
}
