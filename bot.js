// Daily standup Discord bot — runs on your own machine, answers live in Google Forms.
// Every time it starts (and at midnight while it keeps running) it:
//   1. reads the form's responses (the Google Sheet published as CSV),
//      and for every past day not reported yet: saves standups/YYYY-MM-DD.md
//      and posts that day's answers in SUMMARY_CHANNEL_ID;
//   2. posts today's form link in FORM_CHANNEL_ID (once per day).
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { Client, GatewayIntentBits, Events } = require('discord.js');

const ENV = path.join(__dirname, '.env');
if (fs.existsSync(ENV)) process.loadEnvFile(ENV);
if (!process.env.TZ) delete process.env.TZ; // empty TZ= would mean UTC; use the computer's zone instead
const { DISCORD_TOKEN, FORM_CHANNEL_ID, FORM_URL, SHEET_CSV_URL } = process.env;
const SUMMARY_CHANNEL_ID = process.env.SUMMARY_CHANNEL_ID || FORM_CHANNEL_ID;
const SKIP_WEEKENDS = process.env.SKIP_WEEKENDS === '1';
const MAX_CATCHUP_DAYS = Number(process.env.MAX_CATCHUP_DAYS) || 7;

const STATE_FILE = path.join(__dirname, 'state.json');
const OUT_DIR = path.join(__dirname, 'standups');

// ---------- dates (your machine's local time)
const ymd = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const today = () => ymd(new Date());
const addDays = (day, n) => { const d = new Date(day + 'T12:00:00'); d.setDate(d.getDate() + n); return ymd(d); };
const nice = day => new Date(day + 'T12:00:00').toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' });
const isWeekend = day => [0, 6].includes(new Date(day + 'T12:00:00').getDay());
const skip = day => SKIP_WEEKENDS && isWeekend(day);

// ---------- CSV
function parseCsv(text) {
  const rows = []; let row = [], cell = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += c; }
    else if (c === '"') q = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && text[i + 1] === '\n') i++; row.push(cell); rows.push(row); row = []; cell = ''; }
    else cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows.filter(r => r.some(c => c.trim()));
}

// Google Forms timestamps: "12/11/2026 17:03:22" (US locale) or "2026-12-11 17:03:22"
function dayOf(ts) {
  let m = ts.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  m = ts.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (m) {
    const [a, b] = [m[1], m[2]];
    const [mo, d] = process.env.DATE_ORDER === 'DMY' ? [b, a] : [a, b];
    return `${m[3]}-${mo.padStart(2, '0')}-${d.padStart(2, '0')}`;
  }
  return null;
}

// find columns by their question text, so a hand-made form works too
function readResponses(csv) {
  const [head, ...rows] = parseCsv(csv);
  if (!head) return [];
  const col = re => head.findIndex(h => re.test(h));
  const c = { ts: col(/timestamp|horodateur|marca temporal|zeitstempel/i), name: col(/name/i), done: col(/today|done|did/i), plan: col(/tomorrow|plan/i), blk: col(/blocker|block/i), email: col(/email/i) };
  if (c.ts < 0) c.ts = 0;
  return rows.map(r => ({
    day: dayOf(r[c.ts] || ''),
    at: r[c.ts] || '',
    name: (r[c.name] || r[c.email] || 'Someone').trim(),
    done: (r[c.done] || '').trim(),
    plan: (r[c.plan] || '').trim(),
    blockers: (r[c.blk] || '').trim(),
  })).filter(r => r.day);
}

const noBlocker = s => !s || /^(none|no|nope|n\/a|na|-|nothing|0|no blockers?)\.?$/i.test(s.trim());

function summary(day, all) {
  // latest answer per person wins
  const byName = new Map();
  for (const r of all.filter(r => r.day === day)) byName.set(r.name.toLowerCase(), r);
  const list = [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
  let md = `# Standup — ${nice(day)}\n`;
  if (!list.length) return { md: md + '_Nobody filled in the form._\n', count: 0 };
  const blocked = list.filter(r => !noBlocker(r.blockers));
  md += blocked.length ? `**Blocked:** ${blocked.map(r => r.name).join(', ')}\n\n` : '**Blockers:** none\n\n';
  for (const r of list) {
    md += `## ${r.name}\n**Done:** ${r.done || '—'}\n**Tomorrow:** ${r.plan || '—'}\n**Blockers:** ${noBlocker(r.blockers) ? 'None' : r.blockers}\n\n`;
  }
  return { md, count: list.length };
}

// split into Discord-sized messages on line breaks
function chunks(text, max = 1900) {
  const out = []; let cur = '';
  for (let line of text.split('\n')) {
    while (line.length > max) { if (cur) { out.push(cur); cur = ''; } out.push(line.slice(0, max)); line = line.slice(max); }
    if (cur && (cur + '\n' + line).length > max) { out.push(cur); cur = line; } else cur = cur ? cur + '\n' + line : line;
  }
  if (cur.trim()) out.push(cur);
  return out;
}

// ---------- state: which days were posted/reported
let state = { formPosted: null, lastReported: null };
const loadState = () => { try { state = { ...state, ...JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) }; } catch { /* first run */ } };
const saveState = () => { fs.writeFileSync(STATE_FILE + '.tmp', JSON.stringify(state, null, 2)); fs.renameSync(STATE_FILE + '.tmp', STATE_FILE); };

async function fetchCsv() {
  const res = await fetch(SHEET_CSV_URL, { redirect: 'follow' });
  if (!res.ok) throw new Error(`Could not read the sheet (HTTP ${res.status}). Check SHEET_CSV_URL.`);
  const text = await res.text();
  if (/^\s*</.test(text)) throw new Error('SHEET_CSV_URL returned a web page, not CSV. Use File → Share → Publish to web → CSV.');
  return text;
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
const WAIT = Number(process.env.DEDUPE_WAIT_MS) || 5000;

// Several people may run this bot (same token) at once. Discord is the shared truth:
// post only if the bot hasn't already posted this heading, and if two copies posted at
// the same moment, the later one deletes its own copy.
async function postOnce(channelId, text) {
  const marker = text.split('\n')[0];
  const ch = await client.channels.fetch(channelId);
  const mine = async () => [...(await ch.messages.fetch({ limit: 100 })).values()]
    .filter(m => m.author.id === client.user.id && m.content.startsWith(marker));
  if ((await mine()).length) return false;
  const sent = [];
  for (const part of chunks(text)) sent.push(await ch.send({ content: part, allowedMentions: { parse: [] } }));
  await sleep(WAIT);
  const first = (await mine()).sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1))[0];
  if (first && first.id !== sent[0].id) {
    for (const m of sent) await m.delete().catch(() => {});
    return false;
  }
  return true;
}

let running = false;
async function daily() {
  if (running) return; running = true;
  try {
    const t = today();
    // 1. report every past day since the last report (first run: just yesterday)
    let day = state.lastReported ? addDays(state.lastReported, 1) : addDays(t, -1);
    if (day < addDays(t, -MAX_CATCHUP_DAYS)) day = addDays(t, -MAX_CATCHUP_DAYS);
    if (day < t) {
      const all = readResponses(await fetchCsv());
      fs.mkdirSync(OUT_DIR, { recursive: true });
      for (; day < t; day = addDays(day, 1)) {
        const { md, count } = summary(day, all);
        if (!(skip(day) && count === 0)) {
          fs.writeFileSync(path.join(OUT_DIR, `${day}.md`), md);
          const posted = await postOnce(SUMMARY_CHANNEL_ID, md);
          console.log(posted ? `Reported ${day}: ${count} answer(s)` : `${day} was already reported by someone else`);
        }
        state.lastReported = day; saveState();
      }
    }
    // 2. today's form
    if (state.formPosted !== t && !skip(t)) {
      const posted = await postOnce(FORM_CHANNEL_ID, `## Standup for ${nice(t)}\nFill in today's form: ${FORM_URL}\n• What did you do today?\n• What are you planning to do tomorrow?\n• What blockers have you got?`);
      state.formPosted = t; saveState();
      console.log(posted ? `Posted form for ${t}` : `Form for ${t} was already posted by someone else`);
    }
  } catch (e) {
    console.error('Daily run failed:', e.message, '— will retry in 10 minutes');
    setTimeout(daily, 10 * 60_000);
  } finally { running = false; }
}

// ---------- start
let client;
if (require.main === module) {
  const missing = ['DISCORD_TOKEN', 'FORM_CHANNEL_ID', 'FORM_URL', 'SHEET_CSV_URL'].filter(k => !process.env[k]);
  if (missing.length) { console.error(`Missing in .env: ${missing.join(', ')} (see README.md)`); process.exit(1); }
  loadState();
  client = new Client({ intents: [GatewayIntentBits.Guilds] });
  client.once(Events.ClientReady, async c => {
    console.log(`Logged in as ${c.user.tag}`);
    // small random wait so copies started at the same moment (e.g. midnight) don't collide
    const jitter = () => sleep(Math.random() * 20_000);
    await jitter(); await daily();
    let last = today();
    setInterval(async () => { if (today() !== last) { last = today(); await jitter(); daily(); } }, 60_000); // midnight while running
  });
  const stop = () => { client.destroy(); process.exit(0); };
  process.on('SIGINT', stop); process.on('SIGTERM', stop);
  client.login(DISCORD_TOKEN);
}

module.exports = { parseCsv, readResponses, summary, chunks, dayOf, daily, _setClient: c => { client = c; }, _setState: v => { state = v; } };
