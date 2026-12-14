// node scripts/notify.mjs <old-schedule.json> <new-schedule.json>
//
// Compares two schedule files. For every outage group whose schedule changed it renders a
// picture and sends it (with a short caption) to everybody subscribed to that group.
// Subscribers are fetched from the Cloudflare Worker.
//
// env: TELEGRAM_BOT_TOKEN, WORKER_URL, ADMIN_KEY   (all three required to send)
//      PREVIEW_DIR  optional: write PNG + caption to this folder instead of sending (for testing)

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { Resvg } from '@resvg/resvg-js';
const opentype = createRequire(import.meta.url)('opentype.js');

const TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const WORKER = (process.env.WORKER_URL || '').replace(/\/$/, '');
const ADMIN = process.env.ADMIN_KEY;
const PREVIEW = process.env.PREVIEW_DIR;
const FONT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../assets/Montserrat-ExtraBold.ttf');
const KYIV = 'Europe/Kyiv';
// Text is converted to vector outlines (no font engine needed in the renderer)
const font = opentype.parse((await fs.readFile(FONT)).buffer.slice(0));
const textW = (t, size) => font.getAdvanceWidth(t, size);

const sleep = ms => new Promise(r => setTimeout(r, ms));
const readJson = async f => { try { return JSON.parse(await fs.readFile(f, 'utf8')); } catch { return null; } };

// ───────── schedule helpers ─────────
const HALF = {
  yes: ['on', 'on'], no: ['off', 'off'], maybe: ['maybe', 'maybe'],
  first: ['off', 'on'], second: ['on', 'off'], mfirst: ['maybe', 'on'], msecond: ['on', 'maybe'],
};
const sig = arr => Array.from({ length: 24 }, (_, i) => arr?.[i + 1] ?? '').join(',');
const slotsOf = arr => { const s = []; for (let h = 1; h <= 24; h++) s.push(...(HALF[arr?.[h]] || ['on', 'on'])); return s; };
const fmt = j => `${Math.floor(j / 2)}:${j % 2 ? '30' : '00'}`;
const ddmm = new Intl.DateTimeFormat('uk-UA', { timeZone: KYIV, day: '2-digit', month: '2-digit' });
const ymd = new Intl.DateTimeFormat('en-CA', { timeZone: KYIV });

export function changedGroups(oldS, newS) {
  const od = oldS?.fact?.data, nd = newS?.fact?.data;
  if (!od || !nd || !Object.keys(od).length) return {};        // first run: nothing to compare with
  const res = {};
  for (const [day, groups] of Object.entries(nd))
    for (const [g, arr] of Object.entries(groups))
      if (sig(od[day]?.[g]) !== sig(arr)) (res[g] ??= []).push(day);
  return res;
}

// runs of one state, as [startSlot, endSlot) pairs
function runs(slots, state) {
  const out = []; let from = null;
  slots.forEach((s, j) => {
    if (s === state && from === null) from = j;
    if (s !== state && from !== null) { out.push([from, j]); from = null; }
  });
  if (from !== null) out.push([from, slots.length]);
  return out;
}
const list = r => r.map(([a, b]) => `${fmt(a)}–${fmt(b)}`).join(', ');

function dayLabel(key, now) {
  const ms = key * 1000 + 43200000;
  const d = ymd.format(ms);
  if (d === ymd.format(now)) return 'Сьогодні';
  if (d === ymd.format(now + 86400000)) return 'Завтра';
  return ddmm.format(ms);
}

function daysFor(S, group, now) {
  return Object.keys(S.fact.data).map(Number).sort((a, b) => a - b)
    .filter(k => k * 1000 + 86400000 > now && S.fact.data[k][group])
    .map(k => ({ key: k, label: dayLabel(k, now), date: ddmm.format(k * 1000 + 43200000), slots: slotsOf(S.fact.data[k][group]) }));
}

// ───────── caption ─────────
export function captionFor(group, days) {
  const lines = [`🔄 Графік оновлено · група ${group.replace('GPV', '')}`, ''];
  for (const d of days) {
    const off = runs(d.slots, 'off'), maybe = runs(d.slots, 'maybe');
    let t = off.length ? `⚫ ${list(off)}` : '🟡 відключень немає';
    if (maybe.length) t += `\n   ❔ можливо: ${list(maybe)}`;
    lines.push(`${d.label} (${d.date}): ${t}`);
  }
  return lines.join('\n');
}

// ───────── picture (SVG → PNG) ─────────
const C = { bg: '#FFECD2', on: '#FF7722', off: '#707070', maybe: '#FFC49B', text: '#000000', dim: '#707070' };

// split "prefix a, b, c" into lines no wider than maxW
function wrap(prefix, rs, size, maxW) {
  const items = rs.map(([a, b]) => `${fmt(a)}–${fmt(b)}`);
  const lines = []; let cur = prefix;
  items.forEach((it, i) => {
    const piece = it + (i < items.length - 1 ? ',' : '');
    const trial = cur + (cur.endsWith(' ') ? '' : ' ') + piece;
    if (textW(trial, size) > maxW && cur.trim() && cur !== prefix) { lines.push(cur); cur = piece; }
    else cur = trial;
  });
  lines.push(cur);
  return lines;
}

export function renderPng(group, days) {
  const W = 1000, X = 50, BW = 900, CW = BW / 48, BH = 78;
  const maybeUsed = days.some(d => d.slots.includes('maybe'));
  const out = [];
  const T = (t, x, y, size, fill, anchor = 'start') => {
    const w = textW(t, size);
    const x0 = anchor === 'end' ? x - w : anchor === 'middle' ? x - w / 2 : x;
    out.push(`<path fill="${fill}" d="${font.getPath(t, x0, y, size).toPathData(2)}"/>`);
  };
  T(`Група ${group.replace('GPV', '')}`, X, 104, 62, C.text);
  T('Графік відключень оновлено', X, 150, 28, C.dim);
  let y = 210;
  days.forEach((d, i) => {
    T(d.label, X, y, 34, C.text);
    T(d.date, W - X, y, 30, C.dim, 'end');
    const by = y + 20;
    out.push(`<clipPath id="c${i}"><rect x="${X}" y="${by}" width="${BW}" height="${BH}" rx="16"/></clipPath><g clip-path="url(#c${i})">`);
    d.slots.forEach((s, j) => out.push(`<rect x="${(X + j * CW).toFixed(2)}" y="${by}" width="${(CW + 0.6).toFixed(2)}" height="${BH}" fill="${C[s]}"/>`));
    out.push('</g>');
    for (let h = 0; h <= 24; h += 3) {
      T(String(h), X + h * 2 * CW, by + BH + 34, 22, C.dim, h === 0 ? 'start' : h === 24 ? 'end' : 'middle');
    }
    const off = runs(d.slots, 'off'), maybe = runs(d.slots, 'maybe');
    let ty = by + BH + 82;
    if (off.length) {
      for (const [n, line] of wrap('Немає світла: ', off, 28, BW).entries()) { if (n) ty += 40; T(line, X, ty, 28, C.off); }
    } else T('Відключень немає', X, ty, 28, C.on);
    if (maybe.length) {
      for (const line of wrap('Можливо: ', maybe, 24, BW)) { ty += 38; T(line, X, ty, 24, C.dim); }
    }
    y = ty + 74;
  });
  const ly = y - 14;
  const items = [['on', 'світло є'], ['off', 'світла нема'], ...(maybeUsed ? [['maybe', 'можливе відключення']] : [])];
  let lx = X;
  for (const [k, label] of items) {
    out.push(`<rect x="${lx}" y="${ly - 20}" width="26" height="26" rx="7" fill="${C[k]}"/>`);
    T(label, lx + 38, ly, 24, C.text);
    lx += 38 + textW(label, 24) + 40;
  }
  const H = ly + 50;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}"><rect width="${W}" height="${H}" fill="${C.bg}"/>${out.join('')}</svg>`;
  return new Resvg(svg, { fitTo: { mode: 'width', value: W } }).render().asPng();
}

// ───────── Telegram ─────────
async function tgSend(chat, caption, png, fileId) {
  for (let attempt = 0; attempt < 3; attempt++) {
    let r;
    if (fileId) {
      r = await fetch(`https://api.telegram.org/bot${TOKEN}/sendPhoto`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chat_id: chat, photo: fileId, caption }),
      });
    } else {
      const f = new FormData();
      f.set('chat_id', String(chat)); f.set('caption', caption);
      f.set('photo', new Blob([png], { type: 'image/png' }), 'schedule.png');
      r = await fetch(`https://api.telegram.org/bot${TOKEN}/sendPhoto`, { method: 'POST', body: f });
    }
    const j = await r.json().catch(() => ({ ok: false, error_code: r.status }));
    if (j.error_code === 429) { await sleep(((j.parameters?.retry_after) || 2) * 1000 + 200); continue; }
    return j;
  }
  return { ok: false, error_code: 429 };
}

// ───────── main ─────────
async function main() {
  const [oldPath, newPath] = process.argv.slice(2);
  const oldS = await readJson(oldPath), newS = await readJson(newPath);
  if (!newS?.fact?.data) return console.log('no new schedule, nothing to do');
  const changed = changedGroups(oldS, newS);
  const groups = Object.keys(changed);
  console.log(`changed groups: ${groups.length}`, groups.join(' '));
  if (!groups.length) return;

  const now = Date.now();
  let subs = {};
  if (PREVIEW) {
    groups.slice(0, 3).forEach(g => (subs[g] = []));
  } else {
    if (!TOKEN || !WORKER || !ADMIN) return console.log('Telegram secrets not set — skipping notifications');
    const r = await fetch(`${WORKER}/subscribers?groups=${encodeURIComponent(groups.join(','))}`, { headers: { authorization: `Bearer ${ADMIN}` } });
    if (!r.ok) throw new Error(`worker /subscribers -> ${r.status}`);
    subs = await r.json();
  }

  const dead = []; let sentCount = 0;
  for (const [g, chats] of Object.entries(subs)) {
    const days = daysFor(newS, g, now);
    if (!days.length) continue;
    const caption = captionFor(g, days), png = renderPng(g, days);
    if (PREVIEW) {
      await fs.mkdir(PREVIEW, { recursive: true });
      await fs.writeFile(path.join(PREVIEW, `${g}.png`), png);
      await fs.writeFile(path.join(PREVIEW, `${g}.txt`), caption);
      continue;
    }
    let fileId = null;
    for (const chat of chats) {
      const j = await tgSend(chat, caption, png, fileId);
      if (j.ok) { sentCount++; fileId ||= j.result?.photo?.at(-1)?.file_id || null; }
      else if (j.error_code === 403 || j.error_code === 400) dead.push(chat);
      else console.warn(`send to ${chat} failed:`, j.error_code, j.description);
      await sleep(50);
    }
  }
  console.log(`sent ${sentCount} pictures, ${dead.length} dead chats`);
  if (dead.length) {
    await fetch(`${WORKER}/prune`, { method: 'POST', headers: { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' }, body: JSON.stringify({ ids: dead }) }).catch(() => {});
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
