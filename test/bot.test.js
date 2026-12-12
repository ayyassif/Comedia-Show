'use strict';
// Run with: npm test
// The bot is tested against a fake Discord + fake Google Sheet web server, with a fake clock.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

// ---- fake clock (the bot and the fake server share it)
const RealDate = Date;
let now = RealDate.parse('2026-12-12T09:00:00Z');
global.Date = class extends RealDate {
  constructor(...a) { super(...(a.length ? a : [now])); }
  static now() { return now; }
};
const setNow = iso => { now = RealDate.parse(iso); };

// ---- fake Discord API + sheet
const FORM = '111111111111111111', SUM = '222222222222222222';
const HEAD = 'Timestamp,Your name,What did you do today?,What are you planning to do tomorrow?,What blockers have you got?\n';
const fake = {
  csv: HEAD, store: {}, seq: 0, failPostsAfter: Infinity, perms: true, rateLimitNext: 0, requests: 0,
  reset() { this.csv = HEAD; this.store = { [FORM]: [], [SUM]: [] }; this.failPostsAfter = Infinity; this.perms = true; this.rateLimitNext = 0; },
  id() { return String(((BigInt(now) - 1420070400000n) << 22n) | BigInt(this.seq++ % 4096)); },
  noise(ch, n) { for (let i = 0; i < n; i++) this.store[ch].push({ id: this.id(), author: { id: 'someone' }, content: `chat ${i}` }); },
};
fake.reset();
const delay = () => new Promise(r => setTimeout(r, Math.random() * 10));
const server = http.createServer(async (req, res) => {
  fake.requests++;
  const send = (code, body) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(body === undefined ? '' : JSON.stringify(body)); };
  const url = new URL(req.url, 'http://x');
  let body = ''; for await (const c of req) body += c;
  await delay();
  if (url.pathname === '/sheet.csv') { res.writeHead(200, { 'Content-Type': 'text/csv' }); return res.end(fake.csv); }
  if (req.headers.authorization !== 'Bot good-token') return send(401, { message: '401: Unauthorized', code: 0 });
  if (fake.rateLimitNext > 0) { fake.rateLimitNext--; return send(429, { message: 'You are being rate limited.', retry_after: 0.01 }); }
  if (url.pathname === '/api/users/@me') return send(200, { id: 'BOT', username: 'Standup' });
  const m = url.pathname.match(/^\/api\/channels\/(\d+)\/messages(?:\/(\d+))?$/);
  if (!m || !fake.store[m[1]]) return send(404, { message: 'Unknown Channel', code: 10003 });
  const list = fake.store[m[1]];
  if (req.method === 'GET') {
    const after = BigInt(url.searchParams.get('after') || 0), limit = Number(url.searchParams.get('limit') || 50);
    const page = list.filter(x => BigInt(x.id) > after).sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1)).slice(0, limit);
    return send(200, page.reverse()); // Discord returns newest first
  }
  if (req.method === 'POST') {
    if (!fake.perms) return send(403, { message: 'Missing Permissions', code: 50013 });
    const fail = fake.failPostsAfter-- <= 0;
    const msg = { id: fake.id(), author: { id: 'BOT' }, content: JSON.parse(body).content };
    list.push(msg); // posted even when the answer is lost on the way back (the worst case)
    if (fail) { res.destroy(); return; }
    return send(200, msg);
  }
  if (req.method === 'DELETE') { fake.store[m[1]] = list.filter(x => x.id !== m[2]); return send(204); }
  send(405, {});
});

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'standup-test-'));
let base;
test.before(async () => {
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  Object.assign(process.env, {
    TZ: 'UTC', DATA_DIR: DATA, DEDUPE_WAIT_MS: '30', JITTER_MS: '0', RETRIES: '0',
    DISCORD_TOKEN: 'good-token', FORM_CHANNEL_ID: FORM, SUMMARY_CHANNEL_ID: SUM,
    FORM_URL: 'https://forms.gle/abc', SHEET_CSV_URL: `${base}/sheet.csv`, DISCORD_API: `${base}/api`,
  });
});
test.after(() => { server.close(); fs.rmSync(DATA, { recursive: true, force: true }); });
test.beforeEach(() => { fake.reset(); fs.rmSync(path.join(DATA, 'state.json'), { force: true }); });

// a fresh copy of the bot = one person's computer
function freshBot(savedState = { lastReported: null }) {
  delete require.cache[require.resolve('../bot.js')];
  const bot = require('../bot.js');
  bot._setState({ ...savedState });
  return bot;
}
const firstLines = ch => fake.store[ch].map(m => m.content.split('\n')[0]);
async function quiet(fn) {
  const e = console.error, l = console.log, out = [];
  console.error = console.log = (...a) => out.push(a.join(' '));
  try { return [await fn(), out.join('\n')]; } finally { console.error = e; console.log = l; }
}

// ---------------- pure functions
const pure = require('../bot.js');

test('CSV: quotes, commas, new lines, CRLF and BOM', () => {
  assert.deepEqual(pure.parseCsv('﻿a,b\r\n"x, y","line1\nline2 ""q"""\r\n'), [['a', 'b'], ['x, y', 'line1\nline2 "q"']]);
});

test('dates in every format Google uses, invalid ones rejected', () => {
  assert.equal(pure.dayOf('12/11/2026 17:03:22', 'MDY'), '2026-12-11');
  assert.equal(pure.dayOf('11/12/2026 17:03:22', 'DMY'), '2026-12-11');
  assert.equal(pure.dayOf('2026-12-11 17:03:22'), '2026-12-11');
  assert.equal(pure.dayOf('13/40/2026 10:00:00', 'MDY'), null);
  assert.equal(pure.dayOf('garbage'), null);
});

test('blocker answers that mean "no blocker"', () => {
  for (const s of ['', 'none', 'None.', 'no', 'N/A', 'na', '-', 'nothing', 'No blockers', 'nil']) assert.ok(pure.noBlocker(s), s);
  for (const s of ['Waiting on API keys', 'no access to the server']) assert.ok(!pure.noBlocker(s), s);
});

test('summary: latest answer per person, blockers first, markdown kept safe', () => {
  const all = pure.readResponses(HEAD +
    '12/11/2026 10:00:00,Sara,old answer,x,none\n' +
    '12/11/2026 17:00:00,Omar,"# big\nfixed bug",deploy,none\n' +
    '12/11/2026 18:00:00,sara,new answer,reports,Waiting on keys\n' +
    '12/10/2026 18:00:00,Lina,other day,x,none\n');
  const { md, count } = pure.summary('2026-12-11', all);
  assert.equal(count, 2);
  assert.match(md, /^# Standup — Friday, December 11, 2026\n\*\*Blocked:\*\* sara\n/);
  assert.match(md, /new answer/);
  assert.doesNotMatch(md, /old answer|other day/);
  assert.match(md, /\\# big/);
});

test('long summaries are split under Discord\'s limit', () => {
  const parts = pure.chunks('a'.repeat(5000) + '\n' + 'b\n'.repeat(100));
  assert.ok(parts.every(p => p.length <= 1900));
  assert.equal(parts.join('').replace(/\n/g, '').length, 5100);
});

test('snowflakes and next run time', () => {
  assert.equal(pure.snowflakeAt(1420070400000 + 1), String(1n << 22n));
  setNow('2026-12-12T09:00:00Z');
  assert.equal(new RealDate(pure.nextRunAt()).toISOString(), '2026-12-13T00:10:00.000Z');
  setNow('2026-12-12T00:05:00Z');
  assert.equal(new RealDate(pure.nextRunAt()).toISOString(), '2026-12-12T00:10:00.000Z');
});

test('example .env values are refused', () => {
  const keys = ['DISCORD_TOKEN', 'FORM_CHANNEL_ID', 'SUMMARY_CHANNEL_ID', 'FORM_URL', 'SHEET_CSV_URL'];
  const saved = Object.fromEntries(keys.map(k => [k, process.env[k]]));
  Object.assign(process.env, { DISCORD_TOKEN: 'paste-your-bot-token-here', FORM_CHANNEL_ID: '123456789012345678', SUMMARY_CHANNEL_ID: '', FORM_URL: 'https://docs.google.com/forms/d/e/.../viewform', SHEET_CSV_URL: '' });
  const problems = freshBot().checkConfig();
  Object.assign(process.env, saved);
  assert.equal(problems.length, 4, problems.join('\n'));
});

test('skip days', () => {
  assert.deepEqual([...pure.parseSkipDays('Saturday, sun')].sort(), [0, 6]);
  assert.equal(pure.parseSkipDays('').size, 0);
});

// ---------------- the day's work against the fake Discord
test('first install: posts today\'s form, no empty summary for a day nobody was asked', async () => {
  setNow('2026-12-12T09:00:00Z');
  await quiet(() => freshBot().runOnce());
  assert.deepEqual(firstLines(FORM), ['## Standup for Saturday, December 12, 2026']);
  assert.deepEqual(fake.store[SUM], []);
});

test('three computers starting together post everything once; a fourth later posts nothing', async () => {
  setNow('2026-12-11T09:00:00Z');
  await quiet(() => freshBot().runOnce());
  setNow('2026-12-12T00:10:00Z');
  fake.csv = HEAD + '12/11/2026 17:03:22,Sara,Login page,Reports,Waiting on API keys\n';
  const saved = { lastReported: '2026-12-10' };
  await quiet(() => Promise.all([freshBot(saved), freshBot(saved), freshBot(saved)].map(b => b.runOnce())));
  await quiet(() => freshBot().runOnce());
  assert.deepEqual(firstLines(FORM), ['## Standup for Friday, December 11, 2026', '## Standup for Saturday, December 12, 2026']);
  assert.deepEqual(firstLines(SUM), ['# Standup — Friday, December 11, 2026']);
});

test('back after days off: catches up every missed day, in order', async () => {
  setNow('2026-12-11T09:00:00Z');
  const b = freshBot();
  await quiet(() => b.runOnce());
  setNow('2026-12-15T08:00:00Z');
  fake.csv = HEAD + '12/11/2026 17:00:00,Sara,a,b,none\n12/14/2026 17:00:00,Omar,c,d,none\n';
  await quiet(() => b.runOnce());
  assert.deepEqual(firstLines(SUM), ['# Standup — Friday, December 11, 2026', '# Standup — Monday, December 14, 2026']);
  assert.ok(fs.existsSync(path.join(DATA, 'standups', '2026-12-14.md')));
  assert.equal(b._getState().lastReported, '2026-12-14');
});

test('busy channel (300 messages since): still no duplicate form', async () => {
  setNow('2026-12-12T09:00:00Z');
  await quiet(() => freshBot().runOnce());
  fake.noise(FORM, 300);
  await quiet(() => freshBot().runOnce());
  assert.equal(fake.store[FORM].filter(m => m.author.id === 'BOT').length, 1);
});

test('connection drops halfway through a long summary: nothing half-posted, done on the next run', async () => {
  setNow('2026-12-11T09:00:00Z');
  const b = freshBot();
  await quiet(() => b.runOnce());
  setNow('2026-12-12T09:00:00Z');
  fake.csv = HEAD + Array.from({ length: 20 }, (_, i) => `12/11/2026 17:00:00,Person${i},"${'x'.repeat(300)}",y,none\n`).join('');
  fake.failPostsAfter = 1;
  const [code] = await quiet(() => b.runWithRetries());
  assert.equal(code, 1);
  assert.equal(fake.store[SUM].length, 0);
  assert.equal(b._getState().lastReported, '2026-12-10');
  fake.failPostsAfter = Infinity;
  await quiet(() => b.runOnce());
  assert.ok(fake.store[SUM].length > 1);
  assert.equal(firstLines(SUM)[0], '# Standup — Friday, December 11, 2026');
});

test('missing permission: stops with a clear message and exit code 78', async () => {
  fake.perms = false;
  setNow('2026-12-12T09:00:00Z');
  const [code, out] = await quiet(() => freshBot().runWithRetries());
  assert.equal(code, 78);
  assert.match(out, /missing a permission in channel 111111111111111111/);
});

test('wrong token: stops with a clear message and exit code 78', async () => {
  process.env.DISCORD_TOKEN = 'bad-token';
  try {
    setNow('2026-12-12T09:00:00Z');
    const [code, out] = await quiet(() => freshBot().runWithRetries());
    assert.equal(code, 78);
    assert.match(out, /Discord rejected DISCORD_TOKEN/);
  } finally { process.env.DISCORD_TOKEN = 'good-token'; }
});

test('Discord rate limit: waits and carries on', async () => {
  fake.rateLimitNext = 3;
  setNow('2026-12-12T09:00:00Z');
  await quiet(() => freshBot().runOnce());
  assert.equal(fake.store[FORM].length, 1);
});

test('skipped weekend: no form on Saturday; old SKIP_WEEKENDS=1 still works', async () => {
  setNow('2026-12-12T09:00:00Z'); // a Saturday
  for (const vars of [{ SKIP_DAYS: 'sat,sun' }, { SKIP_WEEKENDS: '1' }]) {
    Object.assign(process.env, vars);
    try { await quiet(() => freshBot().runOnce()); } finally { delete process.env.SKIP_DAYS; delete process.env.SKIP_WEEKENDS; }
  }
  assert.equal(fake.store[FORM].length, 0);
});

test('form deleted by hand: posted again on the next run', async () => {
  setNow('2026-12-12T09:00:00Z');
  await quiet(() => freshBot().runOnce());
  fake.store[FORM].length = 0;
  await quiet(() => freshBot({ lastReported: '2026-12-11' }).runOnce());
  assert.deepEqual(firstLines(FORM), ['## Standup for Saturday, December 12, 2026']);
});

test('a normal day costs only a handful of requests', async () => {
  setNow('2026-12-11T09:00:00Z');
  await quiet(() => freshBot().runOnce());
  setNow('2026-12-12T00:10:00Z');
  fake.csv = HEAD + '12/11/2026 17:00:00,Sara,a,b,none\n';
  fake.requests = 0;
  await quiet(() => freshBot({ lastReported: '2026-12-10' }).runOnce());
  assert.ok(fake.requests <= 10, `${fake.requests} requests`);
});
