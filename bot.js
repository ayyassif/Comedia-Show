// Daily standup Discord bot. Answers live in Google Forms.
//
// It does NOT stay running. The system starts it (at startup/login and at 00:10 every night
// if the computer is on, or as soon as it wakes up); it does the day's work in about a second,
// then exits:
//   1. for every past day not reported yet: reads the form's responses (the Google Sheet
//      published as CSV), saves standups/YYYY-MM-DD.md and posts that day's answers;
//   2. posts today's form link.
// Any number of people may run it with the same .env: Discord is the shared record of what
// was posted, so each message appears once. No dependencies: only Node.js 22+.
//
//   node bot.js           do today's work once, then exit (what the schedulers run)
//   node bot.js --check   check .env, the token and the channels, then exit
//   node bot.js --stay    for systems without a scheduler: run now, then every night at 00:10
'use strict';

const [NODE_MAJOR] = process.versions.node.split('.').map(Number);
if (NODE_MAJOR < 22) {
  console.error(`Node ${process.versions.node} is too old: version 22 or newer is needed (see README.md).`);
  process.exit(78);
}

const fs = require('node:fs');
const path = require('node:path');

const ENV_FILE = path.join(__dirname, '.env');
if (fs.existsSync(ENV_FILE)) process.loadEnvFile(ENV_FILE);
if (!process.env.TZ) delete process.env.TZ; // an empty TZ= would mean UTC; use the computer's zone

const env = process.env;
const DAY_NAMES = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
function parseSkipDays(s) {
  return new Set(String(s).toLowerCase().split(/[\s,]+/).filter(Boolean).map(x => DAY_NAMES.indexOf(x.slice(0, 3))).filter(i => i >= 0));
}
const CONFIG = {
  token: env.DISCORD_TOKEN,
  formChannel: env.FORM_CHANNEL_ID,
  summaryChannel: env.SUMMARY_CHANNEL_ID || env.FORM_CHANNEL_ID,
  formUrl: env.FORM_URL,
  csvUrl: env.SHEET_CSV_URL,
  skipDays: parseSkipDays(env.SKIP_DAYS || (env.SKIP_WEEKENDS === '1' ? 'sat,sun' : '')),
  dateOrder: (env.DATE_ORDER || 'MDY').toUpperCase(),
  maxCatchup: Math.min(Math.max(Number(env.MAX_CATCHUP_DAYS) || 7, 1), 31),
  dataDir: env.DATA_DIR || __dirname,
  api: (env.DISCORD_API || 'https://discord.com/api/v10').replace(/\/$/, ''),
  dedupeWaitMs: env.DEDUPE_WAIT_MS !== undefined ? Number(env.DEDUPE_WAIT_MS) : 5000,
  jitterMs: env.JITTER_MS !== undefined ? Number(env.JITTER_MS) : 20_000,
  runAtMinutes: 10, // 00:10: Google needs a few minutes to publish answers sent just before midnight
  retryMinutes: env.RETRY_MINUTES !== undefined ? Number(env.RETRY_MINUTES) : 10,
  retries: env.RETRIES !== undefined ? Number(env.RETRIES) : 12, // ~2 hours, e.g. no network yet after boot
};
const EXIT_CONFIG = 78; // a problem only a person can fix (.env, token, permissions)
const stamp = () => new Date().toLocaleString('sv-SE');
const log = (...a) => console.log(stamp(), ...a);
const warn = (...a) => console.error(stamp(), ...a);
const sleep = ms => new Promise(r => setTimeout(r, ms));
// wall-clock aware: after the laptop sleeps, timers run late, so look at the clock every minute
const sleepUntil = async ts => { while (Date.now() < ts) await sleep(Math.min(60_000, ts - Date.now())); };

class ConfigError extends Error {}

// ---------- dates (local time of this machine, or TZ from .env)
const ymd = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const today = () => ymd(new Date());
const noon = day => new Date(day + 'T12:00:00');
const addDays = (day, n) => { const d = noon(day); d.setDate(d.getDate() + n); return ymd(d); };
const startOf = day => new Date(day + 'T00:00:00').getTime();
const nice = day => noon(day).toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
const skipped = day => CONFIG.skipDays.has(noon(day).getDay());
function nextRunAt() {
  const d = new Date();
  d.setHours(0, CONFIG.runAtMinutes, 0, 0);
  if (d.getTime() <= Date.now()) d.setDate(d.getDate() + 1);
  return d.getTime();
}

// ---------- messages (their first line is the marker used to find them again)
const formMarker = day => `## Standup for ${nice(day)}`;
const summaryMarker = day => `# Standup — ${nice(day)}`;
const formMessage = day => `${formMarker(day)}\nFill in today's form: ${CONFIG.formUrl}\n• What did you do today?\n• What are you planning to do tomorrow?\n• What blockers have you got?`;

// ---------- CSV
function parseCsv(text) {
  const rows = []; let row = [], cell = '', quoted = false;
  text = text.replace(/^﻿/, '');
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else quoted = false; } else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && text[i + 1] === '\n') i++; row.push(cell); rows.push(row); row = []; cell = ''; }
    else cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows.filter(r => r.some(c => c.trim()));
}

// Google Forms timestamps: "12/11/2026 17:03:22" (US), "11/12/2026 ..." (DATE_ORDER=DMY) or "2026-12-11 ..."
function dayOf(ts, order = CONFIG.dateOrder) {
  let m = ts.trim().match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return valid(m[1], m[2], m[3]);
  m = ts.trim().match(/^(\d{1,2})[/.](\d{1,2})[/.](\d{4})/);
  if (m) return order === 'DMY' ? valid(m[3], m[2], m[1]) : valid(m[3], m[1], m[2]);
  return null;
}
function valid(y, mo, d) {
  const s = `${y}-${mo.padStart(2, '0')}-${d.padStart(2, '0')}`;
  return ymd(noon(s)) === s ? s : null; // rejects 2026-13-01, 2026-02-30...
}

// find columns by their question text, so a hand-made form works too
function readResponses(csv) {
  const [head, ...rows] = parseCsv(csv);
  if (!head) return [];
  const col = re => head.findIndex(h => re.test(h));
  const c = {
    ts: col(/timestamp|horodateur|marca temporal|zeitstempel|data\/ora/i),
    name: col(/name|nom|nombre/i),
    email: col(/e-?mail/i),
    done: col(/today|done|did/i),
    plan: col(/tomorrow|plan/i),
    blk: col(/block/i),
  };
  if (c.ts < 0) c.ts = 0;
  const get = (r, i) => (i >= 0 && r[i] ? r[i].trim() : '');
  return rows.map(r => ({
    day: dayOf(get(r, c.ts)),
    name: get(r, c.name) || get(r, c.email) || 'Someone',
    done: get(r, c.done),
    plan: get(r, c.plan),
    blockers: get(r, c.blk),
  })).filter(r => r.day);
}

const noBlocker = s => !s || /^(none|no|nope|n\/?a|-+|nothing|nil|0|no blockers?|not really)[.!]*$/i.test(s.trim());
// people's text must not turn into headings/quotes that break the layout (or look like a marker)
const clean = s => s.replace(/\r/g, '').replace(/^(\s*)(#|>|-#)/gm, '$1\\$2');

function summary(day, all) {
  const byName = new Map(); // the latest answer per person wins (CSV is in submit order)
  for (const r of all) if (r.day === day) byName.set(r.name.toLowerCase(), r);
  const list = [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
  let md = `${summaryMarker(day)}\n`;
  if (!list.length) return { md: md + '_Nobody filled in the form._\n', count: 0 };
  const blocked = list.filter(r => !noBlocker(r.blockers));
  md += blocked.length ? `**Blocked:** ${blocked.map(r => clean(r.name)).join(', ')}\n\n` : '**Blockers:** none\n\n';
  for (const r of list) {
    md += `### ${clean(r.name).replace(/\n/g, ' ')}\n**Done:** ${clean(r.done) || '—'}\n**Tomorrow:** ${clean(r.plan) || '—'}\n` +
      `**Blockers:** ${noBlocker(r.blockers) ? 'None' : clean(r.blockers)}\n\n`;
  }
  return { md, count: list.length };
}

// split into Discord-sized messages, on line breaks where possible
function chunks(text, max = 1900) {
  const out = []; let cur = '';
  for (let line of text.split('\n')) {
    while (line.length > max) { if (cur) { out.push(cur); cur = ''; } out.push(line.slice(0, max)); line = line.slice(max); }
    if (cur && (cur + '\n' + line).length > max) { out.push(cur); cur = line; } else cur = cur ? cur + '\n' + line : line;
  }
  if (cur.trim()) out.push(cur);
  return out;
}

// ---------- local state (remembers which day was reported last)
const stateFile = () => path.join(CONFIG.dataDir, 'state.json');
let state = { lastReported: null };
function loadState() {
  try { state = { ...state, ...JSON.parse(fs.readFileSync(stateFile(), 'utf8')) }; }
  catch (e) { if (e.code !== 'ENOENT') warn('state.json was unreadable, starting fresh:', e.message); }
}
function saveState() {
  const f = stateFile(), tmp = `${f}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, f);
}

async function fetchCsv() {
  let res;
  try { res = await fetch(CONFIG.csvUrl, { redirect: 'follow', signal: AbortSignal.timeout(30_000) }); }
  catch (e) { throw new Error(`could not reach the sheet (${e.cause?.code || e.name}).`); }
  if (res.status === 404 || res.status === 403) throw new ConfigError(`the sheet link gives HTTP ${res.status}. Check SHEET_CSV_URL and that the sheet is still published.`);
  if (!res.ok) throw new Error(`could not read the sheet (HTTP ${res.status}).`);
  const text = await res.text();
  if (/^\s*</.test(text)) throw new ConfigError('SHEET_CSV_URL returned a web page, not CSV. Use File → Share → Publish to web → CSV.');
  return text;
}

// ---------- Discord (plain HTTPS calls: no library, no permanent connection)
const DISCORD_EPOCH = 1420070400000n;
const snowflakeAt = ms => String((BigInt(Math.max(Number(DISCORD_EPOCH), Math.floor(ms))) - DISCORD_EPOCH) << 22n);
const byId = (a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1);

async function discord(method, route, body) {
  for (let attempt = 0; ; attempt++) {
    let res;
    try {
      res = await fetch(CONFIG.api + route, {
        method,
        headers: { Authorization: `Bot ${CONFIG.token}`, 'Content-Type': 'application/json', 'User-Agent': 'DiscordBot (standup-bot, 2.0)' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(20_000),
      });
    } catch (e) {
      // a lost answer to a POST may still have posted: never resend it blindly (postOnce cleans up)
      if (attempt < 2 && method !== 'POST') { await sleep(3000); continue; }
      throw new Error(`could not reach Discord (${e.cause?.code || e.name}).`);
    }
    if (res.status === 429 && attempt < 6) {
      const j = await res.json().catch(() => ({}));
      await sleep(Math.min((Number(j.retry_after) || 1) * 1000 + 250, 60_000));
      continue;
    }
    if (res.status >= 500 && attempt < 3) { await sleep(2000 * (attempt + 1)); continue; }
    if (res.status === 204) return null;
    const data = await res.json().catch(() => null);
    if (res.ok) return data;
    const where = route.match(/channels\/(\d+)/)?.[1];
    if (res.status === 401) throw new ConfigError('Discord rejected DISCORD_TOKEN. Copy it again from the Developer Portal (Bot → Reset Token) into .env.');
    if (data?.code === 10003) throw new ConfigError(`channel ${where} doesn't exist. Check the channel ID in .env.`);
    if (data?.code === 50001) throw new ConfigError(`the bot can't see channel ${where}. Add the bot to the server and give it View Channel and Read Message History there.`);
    if (data?.code === 50013) throw new ConfigError(`the bot is missing a permission in channel ${where}: it needs View Channel, Send Messages and Read Message History.`);
    throw new Error(`Discord answered ${res.status} ${data?.message || ''} for ${method} ${route.split('?')[0]}.`);
  }
}

let me = null;
async function botId() { me ||= await discord('GET', '/users/@me'); return me.id; }

// every message the bot posted in the channel since `since` (ms), oldest first
async function botMessagesSince(channelId, since, maxPages = 20) {
  const id = await botId();
  let after = snowflakeAt(since);
  const found = [];
  for (let page = 0; page < maxPages; page++) {
    const batch = (await discord('GET', `/channels/${channelId}/messages?limit=100&after=${after}`)) || [];
    if (!batch.length) break;
    batch.sort(byId);
    for (const m of batch) if (m.author?.id === id) found.push(m);
    after = batch[batch.length - 1].id;
    if (batch.length < 100) break;
  }
  return found;
}
const findPosted = async (channelId, marker, since) =>
  (await botMessagesSince(channelId, since)).filter(m => (m.content || '').split('\n')[0] === marker);
const remove = (channelId, m) => discord('DELETE', `/channels/${channelId}/messages/${m.id}`).catch(() => {});

// Post `text` unless the bot already did (looking at messages since `since`). If two copies
// post at the same moment, the later one deletes its own copy. Returns true if this copy posted.
async function postOnce(channelId, text, since) {
  const marker = text.split('\n')[0];
  if ((await findPosted(channelId, marker, since)).length) return false;
  const parts = chunks(text), sent = [];
  try {
    for (const part of parts) {
      sent.push(await discord('POST', `/channels/${channelId}/messages`, { content: part, allowed_mentions: { parse: [] } }));
    }
  } catch (e) {
    // never leave half a summary behind, including a part whose answer got lost on the way back
    const mine = await botMessagesSince(channelId, since).catch(() => sent);
    for (const m of mine) if (parts.includes(m.content)) await remove(channelId, m);
    throw e;
  }
  await sleep(CONFIG.dedupeWaitMs);
  const first = (await findPosted(channelId, marker, since))[0];
  if (first && first.id !== sent[0].id) {
    for (const m of sent) await remove(channelId, m);
    return false;
  }
  return true;
}

// ---------- the day's work
async function runOnce() {
  const t = today();

  // 1. summaries for past days (first run ever: only yesterday)
  let day = state.lastReported ? addDays(state.lastReported, 1) : addDays(t, -1);
  if (day < addDays(t, -CONFIG.maxCatchup)) day = addDays(t, -CONFIG.maxCatchup);
  if (day < t) {
    const all = readResponses(await fetchCsv());
    fs.mkdirSync(path.join(CONFIG.dataDir, 'standups'), { recursive: true });
    for (; day < t; day = addDays(day, 1)) {
      const { md, count } = summary(day, all);
      if (!skipped(day) || count > 0) {
        if (count > 0) fs.writeFileSync(path.join(CONFIG.dataDir, 'standups', `${day}.md`), md);
        // an empty report only makes sense if that day's form was actually posted
        const formWasPosted = count > 0 || (await findPosted(CONFIG.formChannel, formMarker(day), startOf(day))).length > 0;
        if (formWasPosted) {
          const posted = await postOnce(CONFIG.summaryChannel, md, startOf(addDays(day, 1)));
          log(posted ? `Reported ${day}: ${count} answer(s)` : `${day} was already reported`);
        } else log(`Nothing to report for ${day} (no form was posted that day)`);
      }
      state.lastReported = day; saveState();
    }
  }

  // 2. today's form (the channel itself says whether it's already there)
  if (!skipped(t)) {
    const posted = await postOnce(CONFIG.formChannel, formMessage(t), startOf(t));
    log(posted ? `Posted the form for ${t}` : `The form for ${t} was already posted`);
  }
}

// run, retrying on network trouble (e.g. right after boot); a ConfigError stops at once
async function runWithRetries() {
  for (let attempt = 0; ; attempt++) {
    try { await runOnce(); return 0; }
    catch (e) {
      if (e instanceof ConfigError) { warn(`Stopped: ${e.message}`); return EXIT_CONFIG; }
      if (attempt >= CONFIG.retries) {
        warn(`Gave up for now: ${e.message} It will try again at the next start or at 00:${String(CONFIG.runAtMinutes).padStart(2, '0')}.`);
        return 1;
      }
      warn(`Failed: ${e.message} Trying again in ${CONFIG.retryMinutes} minutes.`);
      me = null;
      await sleep(CONFIG.retryMinutes * 60_000);
    }
  }
}

// ---------- checks
function checkConfig() {
  const problems = [];
  if (!CONFIG.token || /paste-your/.test(CONFIG.token)) problems.push('DISCORD_TOKEN is not set');
  for (const k of ['FORM_CHANNEL_ID', 'SUMMARY_CHANNEL_ID']) {
    const v = env[k];
    if (k === 'FORM_CHANNEL_ID' && !v) problems.push('FORM_CHANNEL_ID is not set');
    else if (v && (!/^\d{17,20}$/.test(v) || v === '123456789012345678')) problems.push(`${k} must be a channel ID (right-click the channel → Copy Channel ID)`);
  }
  if (!/^https:\/\/\S+$/.test(CONFIG.formUrl || '') || CONFIG.formUrl.includes('/.../')) problems.push('FORM_URL must be your form link (https://...)');
  if (!/^(https:\/\/|http:\/\/(127\.0\.0\.1|localhost)[:/])\S+$/.test(CONFIG.csvUrl || '') || CONFIG.csvUrl.includes('/.../')) problems.push('SHEET_CSV_URL must be the published CSV link (https://...)');
  if (!['MDY', 'DMY'].includes(CONFIG.dateOrder)) problems.push('DATE_ORDER must be MDY or DMY');
  return problems;
}

// Discord asks a bot to connect to its live gateway once before it posts messages.
// The bot never needs that connection afterwards, so the check opens it once and closes it.
async function identifyOnce() {
  const { url } = await discord('GET', '/gateway');
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${url}/?v=10&encoding=json`);
    let finished = false;
    const done = (fn, v) => {
      if (finished) return;
      finished = true; clearTimeout(timer);
      try { ws.close(1000); } catch { /* already closed */ }
      fn(v);
    };
    const timer = setTimeout(() => done(reject, new Error('the Discord gateway did not answer.')), 20_000);
    ws.onmessage = ev => {
      const p = JSON.parse(ev.data);
      if (p.op === 10) ws.send(JSON.stringify({ op: 2, d: { token: CONFIG.token, intents: 0, properties: { os: process.platform, browser: 'standup-bot', device: 'standup-bot' } } }));
      else if (p.t === 'READY') done(resolve, p.d.user);
      else if (p.op === 9) done(reject, new Error('the Discord gateway refused the session; try again in a minute.'));
    };
    ws.onclose = ev => done(reject, ev.code === 4004 ? new ConfigError('Discord rejected DISCORD_TOKEN.') : new Error(`the Discord gateway closed (${ev.code}).`));
    ws.onerror = () => done(reject, new Error('could not connect to the Discord gateway.'));
  });
}

async function onlineCheck() {
  const user = await discord('GET', '/users/@me');
  for (const id of new Set([CONFIG.formChannel, CONFIG.summaryChannel])) {
    await discord('GET', `/channels/${id}/messages?limit=1`); // needs View Channel + Read Message History
  }
  try { await identifyOnce(); }
  catch (e) { if (e instanceof ConfigError) throw e; warn(`Note: ${e.message} (only matters if this bot has never posted before)`); }
  try { await fetchCsv(); } catch (e) { throw new ConfigError(e.message); }
  return user;
}

// ---------- start
async function main(args) {
  const problems = checkConfig();
  if (problems.length) { warn('Please fix .env:\n  - ' + problems.join('\n  - ')); return EXIT_CONFIG; }
  fs.mkdirSync(CONFIG.dataDir, { recursive: true });

  if (args.includes('--check')) {
    try {
      const user = await onlineCheck();
      console.log(`.env looks good: the bot is "${user.username}", the channels and the sheet are reachable.`);
      return 0;
    } catch (e) {
      warn(e instanceof ConfigError ? `Please fix: ${e.message}` : `Could not check right now: ${e.message}`);
      return e instanceof ConfigError ? EXIT_CONFIG : 1;
    }
  }

  // started just after midnight? Google may not have published the last answers yet
  const sinceMidnight = Date.now() - startOf(today());
  if (sinceMidnight < CONFIG.runAtMinutes * 60_000) await sleep(CONFIG.runAtMinutes * 60_000 - sinceMidnight);
  await sleep(Math.random() * CONFIG.jitterMs); // copies started together don't collide

  loadState();
  if (!args.includes('--stay')) return runWithRetries();

  // --stay: for systems without a scheduler. Sleeps (no CPU) until 00:10, then runs again.
  for (;;) {
    const code = await runWithRetries();
    if (code === EXIT_CONFIG) return code;
    await sleepUntil(nextRunAt() + Math.random() * CONFIG.jitterMs);
    loadState();
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).then(code => process.exit(code), e => { warn('Unexpected error:', e); process.exit(1); });
}

module.exports = {
  parseCsv, readResponses, summary, chunks, dayOf, noBlocker, clean, runOnce, runWithRetries, checkConfig, parseSkipDays,
  snowflakeAt, nextRunAt, main, CONFIG,
  _setState: v => { state = v; }, _getState: () => state, _reset: () => { me = null; },
};
