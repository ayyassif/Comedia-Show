// Daily standup Discord bot. Runs on your own machine; answers live in Google Forms.
// When it starts, and shortly after midnight while it keeps running, it:
//   1. reads the form's responses (the Google Sheet published as CSV) and, for every
//      past day not reported yet, saves standups/YYYY-MM-DD.md and posts that day's
//      answers in SUMMARY_CHANNEL_ID;
//   2. posts today's form link in FORM_CHANNEL_ID.
// Any number of people may run it with the same .env: Discord is the shared record of
// what was posted, so each message appears once.
'use strict';

const [NODE_MAJOR] = process.versions.node.split('.').map(Number);
if (NODE_MAJOR < 22) {
  console.error(`Node ${process.versions.node} is too old: version 22 or newer is needed (see README.md).`);
  process.exit(78);
}

const fs = require('node:fs');
const path = require('node:path');
const { Client, GatewayIntentBits, Events, PermissionFlagsBits, SnowflakeUtil } = require('discord.js');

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
  dedupeWaitMs: Number(env.DEDUPE_WAIT_MS) || 5000,
  midnightDelayMs: env.MIDNIGHT_DELAY_MIN !== undefined ? Number(env.MIDNIGHT_DELAY_MIN) * 60_000 : 10 * 60_000,
};
const EXIT_CONFIG = 78; // systemd will not restart on this code (see install-linux.sh)
const log = (...a) => console.log(...a);
const warn = (...a) => console.error(...a);

// ---------- dates (local time of this machine, or TZ from .env)
const ymd = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const today = () => ymd(new Date());
const noon = day => new Date(day + 'T12:00:00');
const addDays = (day, n) => { const d = noon(day); d.setDate(d.getDate() + n); return ymd(d); };
const startOf = day => new Date(day + 'T00:00:00').getTime();
const nice = day => noon(day).toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
const skipped = day => CONFIG.skipDays.has(noon(day).getDay());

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

// ---------- local state (only a speed-up: Discord itself decides what is already posted)
const stateFile = () => path.join(CONFIG.dataDir, 'state.json');
let state = { formPosted: null, lastReported: null };
function loadState() {
  try { state = { ...state, ...JSON.parse(fs.readFileSync(stateFile(), 'utf8')) }; }
  catch (e) { if (e.code !== 'ENOENT') warn('state.json was unreadable, starting fresh:', e.message); }
}
function saveState() {
  const f = stateFile();
  fs.writeFileSync(f + '.tmp', JSON.stringify(state, null, 2));
  fs.renameSync(f + '.tmp', f);
}

async function fetchCsv() {
  let res;
  try { res = await fetch(CONFIG.csvUrl, { redirect: 'follow', signal: AbortSignal.timeout(30_000) }); }
  catch (e) { throw new Error(`could not reach the sheet (${e.cause?.code || e.name}). Is the internet up?`); }
  if (!res.ok) throw new Error(`could not read the sheet (HTTP ${res.status}). Check SHEET_CSV_URL and that the sheet is still published.`);
  const text = await res.text();
  if (/^\s*</.test(text)) throw new Error('SHEET_CSV_URL returned a web page, not CSV. Use File → Share → Publish to web → CSV.');
  return text;
}

// ---------- Discord
let client;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const channels = new Map();
const NEEDED = [['ViewChannel', 'View Channel'], ['SendMessages', 'Send Messages'], ['ReadMessageHistory', 'Read Message History']];

async function channel(id) {
  if (channels.has(id)) return channels.get(id);
  let ch;
  try { ch = await client.channels.fetch(id); }
  catch (e) { throw new Error(`can't open channel ${id} (${e.message}). Check the ID and that the bot was added to the server.`); }
  if (!ch?.isTextBased?.() || !ch.messages) throw new Error(`channel ${id} is not a text channel.`);
  const perms = ch.permissionsFor?.(client.user);
  if (perms) {
    const missing = NEEDED.filter(([flag]) => !perms.has(PermissionFlagsBits[flag])).map(([, n]) => n);
    if (missing.length) throw new Error(`the bot is missing these permissions in #${ch.name}: ${missing.join(', ')}.`);
  }
  channels.set(id, ch);
  return ch;
}

// every message the bot posted in the channel since `since` (ms), oldest first
async function botMessagesSince(ch, since, maxPages = 20) {
  let after = String(SnowflakeUtil.generate({ timestamp: since }));
  const found = [];
  for (let page = 0; page < maxPages; page++) {
    const batch = [...(await ch.messages.fetch({ limit: 100, after, cache: false })).values()];
    if (!batch.length) break;
    batch.sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
    for (const m of batch) if (m.author.id === client.user.id) found.push(m);
    after = batch[batch.length - 1].id;
    if (batch.length < 100) break;
  }
  return found;
}
const findPosted = async (ch, marker, since) => (await botMessagesSince(ch, since)).filter(m => m.content.split('\n')[0] === marker);

// Post `text` unless the bot already did (looking at messages since `since`). If two copies
// post at the same moment, the later one deletes its own copy. Returns true if this copy posted.
async function postOnce(channelId, text, since) {
  const ch = await channel(channelId);
  const marker = text.split('\n')[0];
  if ((await findPosted(ch, marker, since)).length) return false;
  const sent = [];
  try {
    for (const part of chunks(text)) sent.push(await ch.send({ content: part, allowedMentions: { parse: [] } }));
  } catch (e) {
    for (const m of sent) await m.delete().catch(() => {}); // never leave half a summary behind
    throw e;
  }
  await sleep(CONFIG.dedupeWaitMs);
  const first = (await findPosted(ch, marker, since))[0];
  if (first && first.id !== sent[0].id) {
    for (const m of sent) await m.delete().catch(() => {});
    return false;
  }
  return true;
}

// ---------- the daily job
let running = false, retryTimer = null;
async function daily() {
  if (running) return;
  running = true; clearTimeout(retryTimer);
  try {
    const t = today();

    // 1. summaries for past days (first run: only yesterday)
    let day = state.lastReported ? addDays(state.lastReported, 1) : addDays(t, -1);
    if (day < addDays(t, -CONFIG.maxCatchup)) day = addDays(t, -CONFIG.maxCatchup);
    if (day < t) {
      const all = readResponses(await fetchCsv());
      fs.mkdirSync(path.join(CONFIG.dataDir, 'standups'), { recursive: true });
      for (; day < t; day = addDays(day, 1)) {
        const { md, count } = summary(day, all);
        // an empty report only makes sense if that day's form was actually posted
        const formWasPosted = count > 0 || (await findPosted(await channel(CONFIG.formChannel), formMarker(day), startOf(day))).length > 0;
        if (!skipped(day) || count > 0) {
          if (count > 0) fs.writeFileSync(path.join(CONFIG.dataDir, 'standups', `${day}.md`), md);
          if (formWasPosted) {
            const posted = await postOnce(CONFIG.summaryChannel, md, startOf(addDays(day, 1)));
            log(posted ? `Reported ${day}: ${count} answer(s)` : `${day} was already reported`);
          } else log(`Nothing to report for ${day} (no form was posted that day)`);
        }
        state.lastReported = day; saveState();
      }
    }

    // 2. today's form
    if (!skipped(t)) { // the channel itself says whether it's already there
      const posted = await postOnce(CONFIG.formChannel, formMessage(t), startOf(t));
      state.formPosted = t; saveState();
      log(posted ? `Posted the form for ${t}` : `The form for ${t} was already posted`);
    }
  } catch (e) {
    warn(`Daily run failed: ${e.message} Trying again in 10 minutes.`);
    channels.clear(); // re-check channels/permissions next time
    retryTimer = setTimeout(daily, 10 * 60_000);
    retryTimer.unref?.();
  } finally { running = false; }
}

// ---------- start
function checkConfig() {
  const problems = [];
  if (!CONFIG.token || /paste-your/.test(CONFIG.token)) problems.push('DISCORD_TOKEN is not set');
  for (const k of ['FORM_CHANNEL_ID', 'SUMMARY_CHANNEL_ID']) {
    const v = env[k];
    if (k === 'FORM_CHANNEL_ID' && !v) problems.push('FORM_CHANNEL_ID is not set');
    else if (v && (!/^\d{17,20}$/.test(v) || v === '123456789012345678')) problems.push(`${k} must be a channel ID (right-click the channel → Copy Channel ID)`);
  }
  if (!/^https:\/\/\S+$/.test(CONFIG.formUrl || '') || CONFIG.formUrl.includes('/.../')) problems.push('FORM_URL must be your form link (https://...)');
  if (!/^https:\/\/\S+$/.test(CONFIG.csvUrl || '') || CONFIG.csvUrl.includes('/.../')) problems.push('SHEET_CSV_URL must be the published CSV link (https://...)');
  if (!['MDY', 'DMY'].includes(CONFIG.dateOrder)) problems.push('DATE_ORDER must be MDY or DMY');
  return problems;
}

function main() {
  const problems = checkConfig();
  if (problems.length) {
    warn('Please fix .env:\n  - ' + problems.join('\n  - '));
    process.exit(EXIT_CONFIG);
  }
  if (process.argv.includes('--check')) { log('.env looks good.'); process.exit(0); }
  fs.mkdirSync(CONFIG.dataDir, { recursive: true });
  loadState();

  client = new Client({ intents: [GatewayIntentBits.Guilds] });
  client.on(Events.Error, e => warn('Discord connection error:', e.message));
  client.on(Events.ShardDisconnect, () => warn('Disconnected from Discord, reconnecting...'));

  client.once(Events.ClientReady, async c => {
    log(`Logged in as ${c.user.tag} (time zone: ${Intl.DateTimeFormat().resolvedOptions().timeZone})`);
    const jitter = () => sleep(Math.random() * 20_000); // copies started together don't collide
    // just after midnight Google may not have published the last answers yet: wait a bit
    const sinceMidnight = Date.now() - startOf(today());
    await sleep(Math.max(0, CONFIG.midnightDelayMs - sinceMidnight));
    await jitter();
    await daily();
    let last = today();
    setInterval(async () => {
      if (today() === last) return;
      last = today();
      await sleep(CONFIG.midnightDelayMs);
      await jitter();
      daily();
    }, 60_000);
  });

  const stop = sig => { log(`Got ${sig}, stopping.`); client.destroy().finally(() => process.exit(0)); };
  process.on('SIGINT', stop); process.on('SIGTERM', stop);
  process.on('unhandledRejection', e => warn('Unexpected error:', e?.message || e));

  client.login(CONFIG.token).catch(e => {
    if (/token/i.test(e.code || e.message)) {
      warn('Discord rejected DISCORD_TOKEN. Copy it again from the Developer Portal (Bot → Reset Token) into .env.');
      process.exit(EXIT_CONFIG);
    }
    warn(`Could not connect to Discord (${e.message}). Restarting soon.`);
    process.exit(1);
  });
}

if (require.main === module) main();

module.exports = {
  parseCsv, readResponses, summary, chunks, dayOf, noBlocker, clean, daily, CONFIG, checkConfig, parseSkipDays,
  _setClient: c => { client = c; channels.clear(); }, _setState: v => { state = v; }, _getState: () => state,
};
