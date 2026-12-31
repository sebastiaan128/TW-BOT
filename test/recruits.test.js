import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fetchRankingArchive, recruitMessages, recruitsDue, scanRecruits } from '../src/recruits.js';
import { fetchLocationRanking } from '../src/coc.js';
import { startDaemon } from '../src/daemon.js';
import { drainQueue } from '../src/queue.js';
import { statusReport } from '../src/reports.js';
import { validateConfig, loadConfig } from '../src/config.js';
import { HttpError } from '../src/http.js';
import { fixture, delivery } from './support/fixtures.js';

const DAY = 86400000, I = 105000036, II = 105000035;
const ten = Date.parse('2026-12-31T09:00:00Z'); // 10:00 in Amsterdam
const silent = { log() {}, warn() {}, error() {} };
const profile = (tag, extra = {}) => ({ tag, name: `n${tag.slice(1)}`, trophies: 5000, leagueTier: { id: I }, ...extra });
function api(profiles, { nl = Object.keys(profiles), be = [], archive = {}, complete = true } = {}) {
  return { log: silent, fetchRankingArchive: async () => ({ players: archive, complete }),
    fetchLocationRanking: async (id) => (id === 32000166 ? nl : be).map((tag) => ({ tag })),
    fetchPlayer: async (tag) => { const p = profiles[tag]; if (p instanceof Error) throw p; return p; } };
}
const setup = (t) => { const f = fixture(t); f.config.recruits.enabled = true; f.config.recruits.channelId = '55555'; return f; };

test('only clanless Legend I players are listed, best first, judged on the live profile', async (t) => {
  const { store, config } = setup(t);
  const deps = api({ '#P0': profile('#P0', { trophies: 5100 }), '#P2': profile('#P2', { clan: { tag: '#C0' } }),
    '#P8': profile('#P8', { leagueTier: { id: II } }), '#P9': profile('#P9', { trophies: 5300 }), '#PY': profile('#PY', { leagueTier: undefined }) }, { nl: ['#P0', '#P2', '#P8', '#PY'], be: ['#P9'] });
  const result = await scanRecruits(store, config, { now: ten, ...deps });
  assert.deepEqual(result.recruits.map((p) => [p.tag, p.country]), [['#P9', 'BE'], ['#P0', 'NL']]);
  const [event] = store.events();
  assert.match(event.payload.content, /\[open in-game\]\(<https:\/\/link\.clashofclans\.com\/en\?action=OpenPlayerProfile&tag=P9>\)/);
});
test('a remembered player who left the ranking is still found, an expired one is not', async (t) => {
  const { store, config } = setup(t);
  store.set('recruits', { lastDay: '2026-12-30', pool: { '#P0': { country: 'BE', seen: ten - 5 * DAY }, '#P2': { country: 'NL', seen: ten - 31 * DAY } } });
  const result = await scanRecruits(store, config, { now: ten, ...api({ '#P0': profile('#P0'), '#P2': profile('#P2'), '#P8': profile('#P8', { clan: { tag: '#C0' } }) }, { nl: ['#P8'] }) });
  assert.deepEqual(result.recruits.map((p) => p.tag), ['#P0']);
  assert.equal(store.get('recruits').pool['#P0'].seen, ten);
});
test('first run uses the archive, but works without it', async (t) => {
  const { store, config } = setup(t);
  const deps = api({ '#P0': profile('#P0'), '#P2': profile('#P2') }, { nl: ['#P0'], archive: { '#P2': { country: 'NL', seen: ten - DAY } } });
  assert.equal((await scanRecruits(store, config, { now: ten, preview: true, ...deps })).recruits.length, 2);
  assert.equal(store.get('recruits'), null); assert.equal(store.events().length, 0);
  const broken = { ...deps, fetchRankingArchive: async () => ({ players: {}, complete: false }) };
  assert.equal((await scanRecruits(store, config, { now: ten, ...broken })).recruits.length, 1);
  // An outage on the first day must not cost the history for good.
  assert.equal((await scanRecruits(store, config, { now: ten + DAY, ...deps })).recruits.length, 2);
  const never = { ...deps, fetchRankingArchive: async () => assert.fail('archive is loaded only once') };
  assert.equal((await scanRecruits(store, config, { now: ten + 2 * DAY, ...never })).recruits.length, 2);
});
test('an outage or changed API throws, posts nothing and leaves the day open', async (t) => {
  const { store, config } = setup(t);
  const cases = [
    { ...api({ '#P0': profile('#P0') }), fetchLocationRanking: async () => { throw new Error('503'); } },
    api({ '#P0': new HttpError(503, 'down'), '#P2': profile('#P2') }),
    api({ '#P0': profile('#P0', { leagueTier: undefined }) }),
    api({}, { nl: [] }),
  ];
  for (const deps of cases) await assert.rejects(scanRecruits(store, config, { now: ten, ...deps }));
  assert.equal(store.events().length, 0); assert.equal(recruitsDue(store, config, ten), true);
});
test('a deleted account is forgotten and does not count as a failure', async (t) => {
  const { store, config } = setup(t);
  const result = await scanRecruits(store, config, { now: ten, ...api({ '#P0': new HttpError(404, 'gone'), '#P2': profile('#P2') }) });
  assert.equal(result.failures, 0); assert.equal(store.get('recruits').pool['#P0'], undefined);
});
test('the list is posted once a day, also after a forced second check', async (t) => {
  const { store, config } = setup(t); const deps = api({ '#P0': profile('#P0'), '#P2': profile('#P2') });
  await scanRecruits(store, config, { now: ten, ...deps, fetchLocationRanking: async () => [{ tag: '#P0' }] });
  await scanRecruits(store, config, { now: ten + 3600000, ...deps });
  assert.equal(store.events().length, 1); assert.equal(recruitsDue(store, config, ten + 3600000), false);
  await scanRecruits(store, config, { now: ten + DAY, ...deps });
  assert.equal(store.events().length, 2);
});
test('due from 10:00 Amsterdam time in winter and summer', (t) => {
  const { store, config } = setup(t);
  for (const [at, due] of [['2026-12-31T08:59:00Z', false], ['2026-12-31T09:00:00Z', true], ['2026-07-01T07:59:00Z', false], ['2026-07-01T08:00:00Z', true]]) assert.equal(recruitsDue(store, config, Date.parse(at)), due, at);
});
test('a long list is split on whole lines and delivered in order to its own channel', async (t) => {
  const { store, config } = setup(t);
  const tags = [...'0289PYLQGRJCUV'].flatMap((a) => ['0', '2', '8'].map((b) => `#P${a}${b}`));
  const profiles = Object.fromEntries(tags.map((tag, i) => [tag, profile(tag, { name: 'x'.repeat(15), trophies: 6000 - i })]));
  await scanRecruits(store, config, { now: ten, ...api(profiles) });
  const sent = [];
  await drainQueue(store, config, delivery({ now: () => ten + 60000, postText: async (channel, { content }) => { sent.push([channel, content]); return { id: '1' }; } }));
  assert.ok(sent.length > 1 && sent.every(([channel, content]) => channel === '55555' && content.length <= 2000));
  assert.deepEqual(sent.flatMap(([, c]) => [...c.matchAll(/`(#\w+)`.*tag=\w+>\)$/gm)].map((m) => m[1])), tags);
});
test('player names cannot inject formatting or mentions; an empty day says so', () => {
  const [text] = recruitMessages([{ tag: '#P0', name: '**@everyone`', trophies: 1, country: 'NL' }], '2026-12-31');
  assert.match(text, /31-12-2026/); assert.doesNotMatch(text, /@everyone/);
  assert.match(recruitMessages([], '2026-12-31')[0], /geen clanloze/);
});
test('daemon scans when due, waits ten minutes after a failure and reports the error', async (t) => {
  const runtime = setup(t); let at = ten - 60000, calls = 0;
  const d = startDaemon(runtime, { startServers: false, log: silent, now: () => new Date(at), setIntervalFn: () => 0, clearIntervalFn() {},
    scanAttacksFn: async () => ({}), scanMovementsFn: async () => ({}), drainQueueFn: async () => ({}),
    scanRecruitsFn: async () => { if (++calls === 1) throw new Error('api down'); return { messages: [] }; } });
  await new Promise((r) => setImmediate(r)); assert.equal(calls, 0);
  at = ten; await d.recruits(); assert.equal(calls, 1);
  assert.match(runtime.store.get('error:recruits').message, /api down/);
  at = ten + 60000; await d.recruits(); assert.equal(calls, 1);
  at = ten + 600000; await d.recruits(); assert.equal(calls, 2); assert.equal(runtime.store.get('error:recruits'), null);
  await d.stop();
});
test('status flags a missed day only when the feature is on', (t) => {
  const { store, config } = setup(t);
  assert.equal(statusReport(store, config, ten).tasks.recruits.stale, false);
  assert.equal(statusReport(store, config, ten + 3600000).tasks.recruits.stale, true);
  config.recruits.enabled = false; assert.equal(statusReport(store, config, ten + 3600000).tasks.recruits.stale, false);
});
test('enabling without a channel fails at startup', () => {
  const file = { ...loadConfig(undefined, { requireSecrets: false }), recruits: { enabled: true } };
  assert.throws(() => validateConfig(file, { requireSecrets: false }), /recruits.channelId/);
});
test('archive keeps the newest sighting of Legend I tags only; ranking asks for 200 players', async () => {
  const urls = [];
  const fetchImpl = async (url, options) => { urls.push(String(url)); assert.equal(options.headers?.Authorization, undefined);
    return { ok: true, status: 200, json: async () => ({ items: url.endsWith('2026-12-30') ? [] : [{ tag: '#P0', leagueTier: { id: I } }, { tag: '#P2', leagueTier: { id: II } }] }) }; };
  const { players: found, complete } = await fetchRankingArchive({ now: ten, days: 3, fetchImpl }); assert.equal(complete, true);
  assert.equal(urls.length, 6); assert.deepEqual(Object.keys(found), ['#P0']); assert.equal(found['#P0'].seen, ten);
  const partial = await fetchRankingArchive({ now: ten, days: 2, retries: 0, fetchImpl: async (url, o) => { if (url.endsWith('2026-12-31')) throw new Error('down'); return fetchImpl(url.replace('2026-12-30', '2026-12-29'), o); } });
  assert.equal(partial.complete, false); assert.deepEqual(Object.keys(partial.players), ['#P0']);
  let asked; await fetchLocationRanking(32000166, 'k', { fetchImpl: async (url) => { asked = url; return { ok: true, status: 200, json: async () => ({ items: [] }) }; } });
  assert.match(asked, /\/locations\/32000166\/rankings\/players\?limit=200$/);
});
