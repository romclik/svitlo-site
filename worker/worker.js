// Світло — Telegram bot as a single Cloudflare Worker (free plan is enough).
//
//  * POST /webhook      Telegram updates (subscribe / unsubscribe / status)
//  * cron, every minute sends "light on", "light off" and "30 min before outage"
//  * GET  /setup        registers the webhook (open it once in the browser)
//  * GET  /subscribers  used by the GitHub Action to send "schedule changed" pictures
//  * POST /prune        used by the GitHub Action to remove blocked chats
//
// Bindings / variables (Cloudflare dashboard → Worker → Settings):
//   KV         KV namespace binding
//   BOT_TOKEN  secret   token from @BotFather
//   ADMIN_KEY  secret   any long random string
//   SITE_URL   text     e.g. https://romclik.github.io/svitlo-site

// ───────── messages (edit freely) ─────────
const MSG = {
  on:   '🟡 Світло є (за графіком)',
  off:  '⚫ Світла нема (за графіком)',
  warn: '⚠️ Вимкнуть через 30хв!',
};

// ───────── limits ─────────
// Free plan allows 50 outgoing requests per invocation, so we send in batches
// and keep the rest in a queue. On the paid plan you can raise this to ~900.
const SEND_PER_RUN = 35;
const LOOKBACK_MS = 10 * 60 * 1000;   // never send events older than this
const SLOT = 30 * 60 * 1000;
const WARN_MS = 30 * 60 * 1000;

// ───────── schedule logic (same as index.html) ─────────
const KYIV = 'Europe/Kyiv';
const hmF = new Intl.DateTimeFormat('en-GB', { timeZone: KYIV, hour: 'numeric', minute: '2-digit', hourCycle: 'h23' });
const wdF = new Intl.DateTimeFormat('en-US', { timeZone: KYIV, weekday: 'short' });
const dayF = new Intl.DateTimeFormat('en-CA', { timeZone: KYIV });
const WD = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };
const HALF = {
  yes: ['on', 'on'], no: ['off', 'off'], maybe: ['maybe', 'maybe'],
  first: ['off', 'on'], second: ['on', 'off'], mfirst: ['maybe', 'on'], msecond: ['on', 'maybe'],
};
const hm = ms => {
  const p = Object.fromEntries(hmF.formatToParts(ms).map(x => [x.type, x.value]));
  return +p.hour + ':' + p.minute;
};

function daySlots(S, key, group) {
  let d = S.fact?.data?.[key]?.[group];
  if (!d) d = S.preset?.data?.[group]?.[WD[wdF.format(key * 1000 + 43200000)]];
  if (!d) return null;
  const s = [];
  for (let h = 1; h <= 24; h++) s.push(...(HALF[d[h]] || ['on', 'on']));
  return s;
}

// 30-minute slots: yesterday, today, tomorrow (yesterday is needed to see the 00:00 transition)
function timeline(S, group, now) {
  const keys = Object.keys(S.fact?.data || {}).map(Number).sort((a, b) => a - b);
  let t0 = [...keys].reverse().find(k => k * 1000 <= now);
  if (!t0) t0 = keys[0] ?? Math.floor(now / 864e5) * 86400;
  const t1 = keys.find(k => k > t0) ?? t0 + 86400;
  const tp = keys[keys.indexOf(t0) - 1] ?? t0 - 86400;
  const tl = [];
  for (const k of [tp, t0, t1]) {
    const s = daySlots(S, k, group);
    if (s) s.forEach((st, j) => tl.push({ t: k * 1000 + j * SLOT, st }));
  }
  return tl;
}

function allGroups(S) {
  const set = new Set(Object.keys(S.preset?.data || {}));
  for (const d of Object.values(S.fact?.data || {})) Object.keys(d).forEach(g => set.add(g));
  return set;
}

function events(S, now, since, groups) {
  const out = [];
  for (const g of groups) {
    const tl = timeline(S, g, now);
    for (let k = 1; k < tl.length; k++) {
      if (tl[k].t - tl[k - 1].t !== SLOT) continue;
      const was = tl[k - 1].st === 'off', is = tl[k].st === 'off';
      if (was === is) continue;
      const T = tl[k].t;
      if (T > since && T <= now) out.push({ g, type: is ? 'off' : 'on', T });
      if (is) { const W = T - WARN_MS; if (W > since && W <= now) out.push({ g, type: 'warn', T: W }); }
    }
  }
  return out;
}

function statusText(S, group, now) {
  const tl = timeline(S, group, now);
  let ci = -1; tl.forEach((x, i) => { if (x.t <= now) ci = i; });
  if (ci < 0) return 'Графік для цієї групи ще не опубліковано.';
  if (now >= tl[tl.length - 1].t + SLOT) return 'Дані застаріли, чекаємо на оновлення графіка.';
  const off = tl[ci].st === 'off';
  const fi = tl.findIndex((x, i) => i > ci && (x.st === 'off') !== off);
  let s = off ? MSG.off : MSG.on;
  if (fi < 0) return s + '\nЗмін у графіку поки немає.';
  const m = Math.max(1, Math.ceil((tl[fi].t - now) / 6e4)), h = Math.floor(m / 60);
  const left = h ? `${h}г${m % 60 ? ' ' + (m % 60) + 'хв' : ''}` : `${m}хв`;
  const tomorrow = dayF.format(tl[fi].t) !== dayF.format(now) ? ' (завтра)' : '';
  return `${s}\n${off ? 'Увімкнуть' : 'Вимкнуть'} о ${hm(tl[fi].t)}${tomorrow} — через ${left}`;
}

// ───────── helpers ─────────
async function getSchedule(env) {
  const base = (env.SITE_URL || '').replace(/\/$/, '');
  const r = await fetch(`${base}/data/schedule.json`, { cf: { cacheTtl: 120, cacheEverything: true } });
  if (!r.ok) throw new Error('schedule.json ' + r.status);
  return r.json();
}

async function tg(env, method, body) {
  const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  try { return await r.json(); } catch { return { ok: false, error_code: r.status }; }
}

const say = (env, chat, text, extra = {}) => tg(env, 'sendMessage', { chat_id: chat, text, disable_web_page_preview: true, ...extra });

async function listSubs(env) {
  const subs = {}; let cursor;
  do {
    const r = await env.KV.list({ prefix: 'u:', cursor });
    for (const k of r.keys) { const g = k.metadata?.g; if (g) (subs[g] ??= []).push(k.name.slice(2)); }
    cursor = r.list_complete ? undefined : r.cursor;
  } while (cursor);
  return subs;
}

async function hookSecret(env) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('wh:' + env.ADMIN_KEY));
  return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join('');
}

function parseGroup(s) {
  s = String(s || '').trim().toUpperCase().replace(/^GPV/, '').replace(/[\s,_-]+/, '.');
  const m = s.match(/^(\d{1,2})\.(\d)$/);
  return m ? `GPV${+m[1]}.${m[2]}` : null;
}
const short = g => g.replace('GPV', '');

// ───────── Telegram bot ─────────
const HELP = () =>
  'Привіт! 👋 Я надсилаю сповіщення про світло в Києві за графіками ДТЕК:\n' +
  '🟡 світло є / ⚫ світла нема, ⚠️ попередження за 30 хв, 🔄 зміни графіка з картинкою.\n\n' +
  'Як підписатися:\n' +
  '1) Надішліть мені номер своєї черги, наприклад: 2.1\n' +
  '2) Або на сайті введіть адресу й натисніть «Сповіщення в Telegram», а тут натисніть «Запустити» / Start — підпишу автоматично.\n\n' +
  '/status — поточний стан\n/stop — відписатися';

async function subscribe(env, chat, group) {
  let S; try { S = await getSchedule(env); } catch { S = null; }
  if (S && !allGroups(S).has(group)) {
    return say(env, chat, `Не знаю такої черги: ${short(group)}. Спробуйте ще раз, наприклад: 2.1`);
  }
  await env.KV.put('u:' + chat, '1', { metadata: { g: group } });
  const st = S ? '\n\nЗараз:\n' + statusText(S, group, Date.now()) : '';
  return say(env, chat,
    `✅ Готово! Ви підписані на групу ${short(group)}.\nНапишу, коли світло вимкнуть чи увімкнуть, і за 30 хв до відключення.${st}\n\n/status — стан, /stop — відписатися`);
}

async function onUpdate(env, u) {
  const mc = u.my_chat_member;
  if (mc) {
    const s = mc.new_chat_member?.status;
    if (s === 'kicked' || s === 'left') await env.KV.delete('u:' + mc.chat.id);
    return;
  }
  const m = u.message;
  if (!m?.text || m.chat.type !== 'private') return;
  const chat = m.chat.id, text = m.text.trim();
  const cmd = text.match(/^\/(\w+)(?:@\w+)?(?:\s+(.*))?$/s);

  if (cmd) {
    const [, name, arg] = cmd;
    if (name === 'start') {
      const g = parseGroup(arg);
      if (g) return subscribe(env, chat, g);
      const site = (env.SITE_URL || '').trim();
      const cur = (await env.KV.getWithMetadata('u:' + chat)).metadata?.g;
      if (cur) return say(env, chat, `Ви вже підписані на групу ${short(cur)} ✅\nЩоб змінити групу — надішліть новий номер, наприклад 3.1\n\n/status — стан, /stop — відписатися`);
      return say(env, chat, HELP(), site ? { reply_markup: { inline_keyboard: [[{ text: '🌐 Відкрити сайт', url: site }]] } } : {});
    }
    if (name === 'stop') {
      await env.KV.delete('u:' + chat);
      return say(env, chat, 'Готово, сповіщення вимкнено. Щоб підписатися знову — надішліть номер черги, наприклад 2.1');
    }
    if (name === 'status') {
      const sub = await env.KV.getWithMetadata('u:' + chat);
      const g = sub.metadata?.g;
      if (!g) return say(env, chat, 'Ви ще не підписані. Надішліть номер своєї черги, наприклад: 2.1');
      let S; try { S = await getSchedule(env); } catch { return say(env, chat, 'Не вдалося отримати графік, спробуйте пізніше.'); }
      return say(env, chat, `Група ${short(g)}\n${statusText(S, g, Date.now())}`);
    }
    return say(env, chat, HELP());
  }

  const g = parseGroup(text);
  if (g) return subscribe(env, chat, g);
  return say(env, chat, 'Надішліть номер своєї черги, наприклад 2.1 — або відкрийте сайт і виберіть адресу.\n/help');
}

// ───────── scheduled: send notifications ─────────
const ORDER = { on: 0, off: 0, warn: 1 };

async function cron(env) {
  const now = Date.now();
  const last = +(await env.KV.get('last')) || 0;
  const since = Math.max(last || now - 60000, now - LOOKBACK_MS);
  let outbox = JSON.parse((await env.KV.get('outbox')) || '[]');

  // events happen only on :00 / :30 boundaries, so don't do any work between them
  if (Math.floor(now / SLOT) > Math.floor(since / SLOT)) {
    try {
      const subs = await listSubs(env);
      const groups = Object.keys(subs);
      if (groups.length) {
        const S = await getSchedule(env);
        const ev = events(S, now, since, groups).sort((a, b) => a.T - b.T || ORDER[a.type] - ORDER[b.type]);
        for (const e of ev) for (const c of subs[e.g]) outbox.push(`${c}:${e.type}`);
        if (ev.length) await env.KV.put('outbox', JSON.stringify(outbox));
      }
      await env.KV.put('last', String(now));
    } catch (e) { console.error('events failed', e); }
  }

  if (!outbox.length) return;
  const batch = outbox.splice(0, SEND_PER_RUN);
  for (let i = 0; i < batch.length; i++) {
    const [chat, type] = batch[i].split(':');
    const r = await say(env, chat, MSG[type]);
    if (r.ok) continue;
    if (r.error_code === 429) { outbox.unshift(...batch.slice(i)); break; }
    if (r.error_code === 403 || r.error_code === 400) await env.KV.delete('u:' + chat);   // blocked / chat gone
  }
  if (outbox.length) await env.KV.put('outbox', JSON.stringify(outbox));
  else await env.KV.delete('outbox');
}

// ───────── HTTP ─────────
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });
const isAdmin = (env, req, url) =>
  !!env.ADMIN_KEY && (req.headers.get('authorization') === `Bearer ${env.ADMIN_KEY}` || url.searchParams.get('key') === env.ADMIN_KEY);

export default {
  async fetch(req, env) {
    const url = new URL(req.url);

    if (url.pathname === '/webhook' && req.method === 'POST') {
      if (req.headers.get('x-telegram-bot-api-secret-token') !== await hookSecret(env)) return new Response('forbidden', { status: 403 });
      let u = null;
      try { u = await req.json(); await onUpdate(env, u); }
      catch (e) {
        console.error('update failed', e);
        const chat = u?.message?.chat?.id;
        if (chat) {
          const why = String(e?.message || e).replace(env.BOT_TOKEN || '\u0000', '***').slice(0, 200);
          const hint = !env.KV ? '\nНе підключено сховище KV: у Cloudflare → Worker → Bindings має бути KV namespace зі змінною KV.' : '';
          await say(env, chat, `⚠️ Технічна помилка: ${why}${hint}`).catch(() => {});
        }
      }
      return new Response('ok');
    }

    if (url.pathname === '/setup') {
      if (!isAdmin(env, req, url)) return new Response('forbidden', { status: 403 });
      const hook = await tg(env, 'setWebhook', {
        url: `${url.origin}/webhook`, secret_token: await hookSecret(env),
        allowed_updates: ['message', 'my_chat_member'], drop_pending_updates: true,
      });
      const cmds = await tg(env, 'setMyCommands', { commands: [
        { command: 'status', description: 'Поточний стан світла' },
        { command: 'stop', description: 'Вимкнути сповіщення' },
        { command: 'help', description: 'Допомога' },
      ] });
      const me = await tg(env, 'getMe', {});
      const checks = { BOT_TOKEN: !!env.BOT_TOKEN, ADMIN_KEY: !!env.ADMIN_KEY, SITE_URL: env.SITE_URL || 'MISSING', KV_binding: !!env.KV };
      try { await env.KV.put('selftest', '1'); await env.KV.delete('selftest'); checks.KV_write = 'ok'; }
      catch (e) { checks.KV_write = 'FAILED: ' + (e?.message || e); }
      try { const S = await getSchedule(env); checks.schedule = `ok, ${allGroups(S).size} groups`; }
      catch (e) { checks.schedule = 'FAILED: ' + (e?.message || e); }
      return json({ webhook: hook, commands: cmds, bot: me.result?.username, checks });
    }

    if (url.pathname === '/subscribers') {
      if (!isAdmin(env, req, url)) return new Response('forbidden', { status: 403 });
      const want = new Set((url.searchParams.get('groups') || '').split(',').filter(Boolean));
      const subs = await listSubs(env), out = {};
      for (const [g, ids] of Object.entries(subs)) if (!want.size || want.has(g)) out[g] = ids;
      return json(out);
    }

    if (url.pathname === '/prune' && req.method === 'POST') {
      if (!isAdmin(env, req, url)) return new Response('forbidden', { status: 403 });
      const { ids = [] } = await req.json();
      for (const id of ids.slice(0, 500)) await env.KV.delete('u:' + id);
      return json({ removed: Math.min(ids.length, 500) });
    }

    return new Response('svitlo bot ok');
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(cron(env));
  },
};
