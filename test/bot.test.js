'use strict';
// Run with: npm test
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// ---- settings for the bot under test (before it is loaded)
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'standup-test-'));
Object.assign(process.env, {
  TZ: 'UTC', DATA_DIR: DATA, DEDUPE_WAIT_MS: '30',
  DISCORD_TOKEN: 'x', FORM_CHANNEL_ID: '111111111111111111', SUMMARY_CHANNEL_ID: '222222222222222222',
  FORM_URL: 'https://forms.gle/abc', SHEET_CSV_URL: 'https://example.com/pub?output=csv',
});
const { SnowflakeUtil } = require('discord.js');

// ---- fake clock
const RealDate = Date;
let now = RealDate.parse('2026-12-12T09:00:00Z');
global.Date = class extends RealDate {
  constructor(...a) { super(...(a.length ? a : [now])); }
  static now() { return now; }
};
const setNow = iso => { now = RealDate.parse(iso); };

// ---- fake Google sheet
let csv = '';
global.fetch = async () => ({ ok: true, status: 200, text: async () => csv });
const HEAD = 'Timestamp,Your name,What did you do today?,What are you planning to do tomorrow?,What blockers have you got?\n';

// ---- fake Discord (one shared server for every bot copy)
function fakeDiscord({ perms = true } = {}) {
  const me = { id: 'BOT' };
  const store = { '111111111111111111': [], '222222222222222222': [] };
  let failAfter = Infinity, seq = 0;
  const jitter = () => new Promise(r => setTimeout(r, Math.random() * 15));
  const chan = id => ({
    name: id === '111111111111111111' ? 'standup' : 'summary',
    isTextBased: () => true,
    permissionsFor: () => ({ has: () => perms }),
    send: async ({ content }) => {
      await jitter();
      if (failAfter-- <= 0) throw new Error('network down');
      const msg = { id: String(SnowflakeUtil.generate({ timestamp: now, increment: BigInt(seq++ % 4000) })), author: me, content };
      msg.delete = async () => { store[id] = store[id].filter(m => m !== msg); };
      store[id].push(msg);
      return msg;
    },
    messages: {
      fetch: async ({ limit, after }) => {
        await jitter();
        const list = store[id].filter(m => BigInt(m.id) > BigInt(after))
          .sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1)).slice(0, limit);
        return new Map(list.map(m => [m.id, m]));
      },
    },
  });
  const chans = {};
  return {
    store, me,
    failSendsAfter: n => { failAfter = n; },
    addNoise: (id, n, author = { id: 'someone' }) => {
      for (let i = 0; i < n; i++) store[id].push({ id: String(SnowflakeUtil.generate({ timestamp: now, increment: BigInt(seq++ % 4000) })), author, content: `chat ${i}` });
    },
    client: { user: me, channels: { fetch: async id => (chans[id] ||= chan(id)) } },
  };
}
const firstLines = list => list.map(m => m.content.split('\n')[0]);

// a fresh copy of the bot = one person's computer
function freshBot(discord, savedState = { formPosted: null, lastReported: null }) {
  delete require.cache[require.resolve('../bot.js')];
  const bot = require('../bot.js');
  bot._setClient(discord.client);
  bot._setState({ ...savedState });
  return bot;
}

test.after(() => fs.rmSync(DATA, { recursive: true, force: true }));

// ---------------- pure functions
const bot = require('../bot.js');

test('CSV: quotes, commas, new lines, CRLF and BOM', () => {
  const rows = bot.parseCsv('﻿a,b\r\n"x, y","line1\nline2 ""q"""\r\n');
  assert.deepEqual(rows, [['a', 'b'], ['x, y', 'line1\nline2 "q"']]);
});

test('dates in every format Google uses, invalid ones rejected', () => {
  assert.equal(bot.dayOf('12/11/2026 17:03:22', 'MDY'), '2026-12-11');
  assert.equal(bot.dayOf('11/12/2026 17:03:22', 'DMY'), '2026-12-11');
  assert.equal(bot.dayOf('2026-12-11 17:03:22'), '2026-12-11');
  assert.equal(bot.dayOf('13/40/2026 10:00:00', 'MDY'), null);
  assert.equal(bot.dayOf('garbage'), null);
});

test('blocker answers that mean "no blocker"', () => {
  for (const s of ['', 'none', 'None.', 'no', 'N/A', 'na', '-', 'nothing', 'No blockers', 'nil']) assert.ok(bot.noBlocker(s), s);
  for (const s of ['Waiting on API keys', 'no access to the server']) assert.ok(!bot.noBlocker(s), s);
});

test('summary: latest answer per person, blockers first, markdown kept safe', () => {
  const all = bot.readResponses(HEAD +
    '12/11/2026 10:00:00,Sara,old answer,x,none\n' +
    '12/11/2026 17:00:00,Omar,"# big\nfixed bug",deploy,none\n' +
    '12/11/2026 18:00:00,sara,new answer,reports,Waiting on keys\n' +
    '12/10/2026 18:00:00,Lina,other day,x,none\n');
  const { md, count } = bot.summary('2026-12-11', all);
  assert.equal(count, 2);
  assert.match(md, /^# Standup — Friday, December 11, 2026\n\*\*Blocked:\*\* sara\n/);
  assert.match(md, /new answer/);
  assert.doesNotMatch(md, /old answer|other day/);
  assert.match(md, /\\# big/); // a user's "#" can't become a heading
});

test('long summaries are split under Discord\'s limit', () => {
  const parts = bot.chunks('a'.repeat(5000) + '\n' + 'b\n'.repeat(100));
  assert.ok(parts.every(p => p.length <= 1900));
  assert.equal(parts.join('').replace(/\n/g, '').length, 5100);
});

test('example .env values are refused', () => {
  const saved = { ...process.env };
  Object.assign(process.env, { DISCORD_TOKEN: 'paste-your-bot-token-here', FORM_CHANNEL_ID: '123456789012345678', SUMMARY_CHANNEL_ID: '', FORM_URL: 'https://docs.google.com/forms/d/e/.../viewform', SHEET_CSV_URL: '' });
  delete require.cache[require.resolve('../bot.js')];
  const problems = require('../bot.js').checkConfig();
  for (const k of ['DISCORD_TOKEN', 'FORM_CHANNEL_ID', 'SUMMARY_CHANNEL_ID', 'FORM_URL', 'SHEET_CSV_URL']) process.env[k] = saved[k];
  assert.equal(problems.length, 4, problems.join('\n'));
});

test('skip days', () => {
  assert.deepEqual([...bot.parseSkipDays('Saturday, sun')].sort(), [0, 6]);
  assert.equal(bot.parseSkipDays('').size, 0);
});

// ---------------- the daily job against a fake Discord
test('first install: posts today\'s form, no empty summary for a day nobody was asked', async () => {
  const d = fakeDiscord();
  setNow('2026-12-12T09:00:00Z'); csv = HEAD;
  await freshBot(d).daily();
  assert.deepEqual(firstLines(d.store['111111111111111111']), ['## Standup for Saturday, December 12, 2026']);
  assert.deepEqual(d.store['222222222222222222'], []);
});

test('three computers starting together post everything once; a fourth later posts nothing', async () => {
  const d = fakeDiscord();
  setNow('2026-12-11T09:00:00Z'); csv = HEAD;
  await freshBot(d).daily(); // form for the 11th exists
  setNow('2026-12-12T09:00:00Z');
  csv = HEAD + '12/11/2026 17:03:22,Sara,Login page,Reports,Waiting on API keys\n';
  const saved = { formPosted: '2026-12-11', lastReported: '2026-12-10' };
  await Promise.all([freshBot(d, saved), freshBot(d, saved), freshBot(d, saved)].map(b => b.daily()));
  await freshBot(d).daily();
  assert.deepEqual(firstLines(d.store['111111111111111111']), ['## Standup for Friday, December 11, 2026', '## Standup for Saturday, December 12, 2026']);
  assert.deepEqual(firstLines(d.store['222222222222222222']), ['# Standup — Friday, December 11, 2026']);
});

test('back after days off: catches up every missed day, in order', async () => {
  const d = fakeDiscord();
  setNow('2026-12-11T09:00:00Z'); csv = HEAD;
  const b = freshBot(d);
  await b.daily();
  setNow('2026-12-15T08:00:00Z');
  csv = HEAD + '12/11/2026 17:00:00,Sara,a,b,none\n12/14/2026 17:00:00,Omar,c,d,none\n';
  await b.daily();
  assert.deepEqual(firstLines(d.store['222222222222222222']), [
    '# Standup — Friday, December 11, 2026', '# Standup — Monday, December 14, 2026']);
  assert.ok(fs.existsSync(path.join(DATA, 'standups', '2026-12-14.md')));
  assert.equal(b._getState().lastReported, '2026-12-14');
});

test('busy channel (300 messages since): still no duplicate form', async () => {
  const d = fakeDiscord();
  setNow('2026-12-12T09:00:00Z'); csv = HEAD;
  await freshBot(d).daily();
  d.addNoise('111111111111111111', 300);
  await freshBot(d).daily();
  assert.equal(d.store['111111111111111111'].filter(m => m.author.id === 'BOT').length, 1);
});

test('network fails halfway through a long summary: nothing half-posted, retried later', async () => {
  const d = fakeDiscord();
  setNow('2026-12-11T09:00:00Z'); csv = HEAD;
  const b = freshBot(d);
  await b.daily();
  setNow('2026-12-12T09:00:00Z');
  csv = HEAD + Array.from({ length: 20 }, (_, i) => `12/11/2026 17:00:00,Person${i},"${'x'.repeat(300)}",y,none\n`).join('');
  d.failSendsAfter(1); // the first part goes out, the second fails
  await b.daily();
  assert.equal(d.store['222222222222222222'].length, 0);
  assert.equal(b._getState().lastReported, '2026-12-10'); // the 11th is not marked done
  d.failSendsAfter(Infinity);
  await b.daily();
  assert.ok(d.store['222222222222222222'].length > 1);
  assert.equal(firstLines(d.store['222222222222222222'])[0], '# Standup — Friday, December 11, 2026');
});

test('missing permission: clear message, nothing posted', async () => {
  const d = fakeDiscord({ perms: false });
  setNow('2026-12-12T09:00:00Z'); csv = HEAD;
  const errors = [];
  const orig = console.error; console.error = (...a) => errors.push(a.join(' '));
  try { await freshBot(d).daily(); } finally { console.error = orig; }
  assert.match(errors.join('\n'), /missing these permissions in #standup: View Channel, Send Messages, Read Message History/);
  assert.equal(d.store['111111111111111111'].length, 0);
});

test('skipped weekend: no form on Saturday', async () => {
  const d = fakeDiscord();
  process.env.SKIP_DAYS = 'sat,sun';
  setNow('2026-12-12T09:00:00Z'); csv = HEAD; // a Saturday
  try { await freshBot(d).daily(); } finally { delete process.env.SKIP_DAYS; }
  assert.equal(d.store['111111111111111111'].length, 0);
});

test('form deleted by hand: posted again on the next start', async () => {
  const d = fakeDiscord();
  setNow('2026-12-12T09:00:00Z'); csv = HEAD;
  await freshBot(d).daily();
  d.store['111111111111111111'].length = 0; // someone deleted it
  await freshBot(d, { formPosted: '2026-12-12', lastReported: '2026-12-11' }).daily();
  assert.deepEqual(firstLines(d.store['111111111111111111']), ['## Standup for Saturday, December 12, 2026']);
});

test('old .env with SKIP_WEEKENDS=1 still works', async () => {
  const d = fakeDiscord();
  Object.assign(process.env, { SKIP_WEEKENDS: '1', SKIP_DAYS: '' });
  setNow('2026-12-12T09:00:00Z'); csv = HEAD; // a Saturday
  try { await freshBot(d).daily(); } finally { delete process.env.SKIP_WEEKENDS; delete process.env.SKIP_DAYS; }
  assert.equal(d.store['111111111111111111'].length, 0);
});
