import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fetchRankingArchive, recruitMessages, recruitSlot, recruitsDue, scanRecruits } from '../src/recruits.js';
import { fetchCountryClans, fetchLocationRanking } from '../src/coc.js';
import { startDaemon } from '../src/daemon.js';
import { drainQueue } from '../src/queue.js';
import { statusReport } from '../src/reports.js';
import { validateConfig, loadConfig } from '../src/config.js';
import { HttpError } from '../src/http.js';
import { fixture, delivery } from './support/fixtures.js';

const DAY = 86400000, HOUR = 3600000, I = 105000036, III = 105000034, E33 = 105000033, E32 = 105000032;
const ten = Date.parse('2026-12-31T09:00:00Z'); // 10:00 in Amsterdam
const silent = { log() {}, warn() {}, error() {} };
const player = (tag, extra = {}) => ({ tag, name: `n${tag.slice(1)}`, trophies: 900, townHallLevel: 18, leagueTier: { id: III, name: 'Legend League III' }, ...extra });
const legend = { leagueTier: { id: I, name: 'Legend League I' } };
// clans: { '#C0': { points, country, members: [player] } }; profiles are only for players outside those clans.
function api({ profiles = {}, clans = {}, nl = [], be = [], abroad = {}, archive = {}, complete = true, countries = {} } = {}) {
  const calls = { profiles: [], abroad: [] };
  return { calls, log: silent, sleep: async () => {},
    fetchRankingArchive: async () => ({ players: archive, complete }),
    fetchLocationRanking: async (id) => (id === 32000166 ? nl : be).map((tag) => ({ tag })),
    fetchCountryClans: async (id) => Object.entries(clans).filter(([, c]) => (c.country === 'BE') === (id === 32000029)).map(([tag, c]) => ({ tag, name: `clan ${tag}`, clanPoints: c.points })),
    fetchClanMembers: async (tag) => { if (clans[tag].members instanceof Error) throw clans[tag].members; return clans[tag].members; },
    fetchPlayerCountry: async (tag) => (tag in countries ? countries[tag] : 'NL'),
    fetchClan: async (tag) => { calls.abroad.push(tag); if (abroad[tag] instanceof Error) throw abroad[tag]; return { tag, name: 'abroad', clanPoints: abroad[tag] }; },
    fetchPlayer: async (tag) => { calls.profiles.push(tag); const p = profiles[tag]; if (!p) assert.fail(`unexpected profile ${tag}`); if (p instanceof Error) throw p; return p; } };
}
const setup = (t) => { const f = fixture(t); f.config.recruits.enabled = true; f.config.recruits.channelId = '55555'; return f; };
const tags = (players) => players.map((p) => p.tag);
const text = (messages) => messages.map((m) => [m.content, ...m.embeds.map((e) => `${e.title}\n${e.description}\n${e.footer?.text ?? ''}`)].join('\n')).join('\n');

test('clanless players need TH18 and Electro 33; the strongest is first and an inactive one last', async (t) => {
  const { store, config } = setup(t);
  const deps = api({ nl: ['#P0', '#P2', '#P8', '#P9', '#PY'], be: ['#PL'], profiles: {
    '#P0': player('#P0', { leagueTier: { id: E33, name: 'Electro League 33' } }), '#P2': player('#P2', { townHallLevel: 17 }),
    '#P8': player('#P8', { leagueTier: { id: E32 } }), '#P9': player('#P9', { trophies: 5000 }), '#PY': player('#PY', { clan: { tag: '#Q0' } }), '#PL': player('#PL', legend) }, abroad: { '#Q0': 90000 } });
  const result = await scanRecruits(store, config, { now: ten, ...deps });
  assert.deepEqual(tags(result.clanless), ['#PL', '#P0', '#P9']);
  const content = text(store.events().map((e) => e.payload));
  assert.match(content, /### Legend I\n\*\*\u2068nPL\u2069\*\* \(BE\) · \[open in-game\]\(https:\/\/link\.clashofclans\.com\/en\?action=OpenPlayerProfile&tag=PL\)\n-# 900 cups · TH18\n/);
  assert.match(content, /### Electro 33\n.*tag=P0\)/); assert.match(content, /### Lijkt inactief\n.*\(NL\).*tag=P9\)\n-# Legend III · 5000 cups/); assert.doesNotMatch(content, /Nieuw/); assert.doesNotMatch(content, /\p{Extended_Pictographic}|\p{Regional_Indicator}/u);
});
test('players in a small clan are listed, except in our own clans, in big clans or when inactive', async (t) => {
  const { store, config } = setup(t); const own = config.clanTags[0];
  const deps = api({ be: ['#PQ'], profiles: { '#PQ': player('#PQ', { clan: { tag: '#Q0' } }) }, abroad: { '#Q0': 49999 }, clans: {
    '#C0': { points: 20000, members: [player('#P0'), player('#P2', { townHallLevel: 17 }), player('#P8', { trophies: 5000 })] },
    '#C2': { points: 50000, members: [player('#P9')] }, [own]: { points: 100, members: [player('#PY')] } } });
  const result = await scanRecruits(store, config, { now: ten, ...deps });
  assert.deepEqual(tags(result.small).sort(), ['#P0', '#PQ']);
  assert.match(text(result.messages), /onder 50\.000 clanpunten[^]*in \u2068clan #C0\u2069 \(20\.000\)/);
});
test('someone who leaves a followed clan is posted as new at the next check, without asking profiles of members', async (t) => {
  const { store, config } = setup(t); const clans = { '#C0': { points: 90000, members: [player('#P0'), player('#P2')] } };
  const first = api({ clans }); await scanRecruits(store, config, { now: ten, ...first });
  assert.deepEqual(first.calls.profiles, []);
  const second = api({ clans: { '#C0': { points: 90000, members: [player('#P2')] } }, profiles: { '#P0': player('#P0') } });
  const result = await scanRecruits(store, config, { now: ten + 3 * HOUR, ...second });
  assert.equal(result.full, false); assert.deepEqual(second.calls.profiles, ['#P0']);
  const event = store.events().at(-1).payload; assert.equal(event.embeds.length, 1); assert.equal(event.embeds[0].color, 0x2ecc71);
  assert.match(text([event]), /Nieuw zonder clan \(1\)\n.*\(NL\).*tag=P0\)\n-# Legend III · 900 cups · TH18 · uit \u2068clan #C0/);
  // Still free at the next check: no longer news, so no message.
  const count = store.events().length; await scanRecruits(store, config, { now: ten + 6 * HOUR, ...second });
  assert.equal(store.events().length, count);
  // The next morning the whole list comes again, without the marker.
  await scanRecruits(store, config, { now: ten + DAY, ...second });
  assert.equal(store.events().length, count + 1); assert.doesNotMatch(text([store.events().at(-1).payload]), /Nieuw/);
});
test('clan members from another country are left out and an unknown country is shown as unknown', async (t) => {
  const { store, config } = setup(t); config.recruits.maxInClan = 2;
  const members = [player('#P0', { trophies: 990 }), player('#P2', { trophies: 980 }), player('#P8', { trophies: 970 }), player('#P9', { trophies: 960 })];
  const countries = { '#P0': 'US', '#P2': 'BE', '#P8': null, '#Y0': 'IN' };
  const deps = api({ clans: { '#C0': { points: 1000, members } }, countries, profiles: { '#Y0': player('#Y0') } });
  store.set('recruits:pool', { '#Y0': { viaClan: true, seen: ten - DAY } });
  const result = await scanRecruits(store, config, { now: ten, ...deps });
  assert.deepEqual(tags(result.small), ['#P2', '#P8']); assert.deepEqual(result.clanless, []); // filled up to the maximum after filtering
  assert.match(text(result.messages), /nP2\u2069\*\* \(BE\) · [^]*nP8\u2069\*\* · [^]*land onbekend/);
  const pool = store.get('recruits:pool'); assert.equal(pool['#P2'].viaClan, undefined); assert.equal(pool['#P0'].country, 'US');
  // The answer is remembered; only an unknown country is asked again.
  const asked = []; await scanRecruits(store, config, { now: ten + DAY, ...deps, fetchPlayerCountry: async (tag) => { asked.push(tag); return null; } });
  assert.deepEqual(asked, ['#P8']);
});
test('a proven NL/BE player in a followed clan is still found after moving to a small clan elsewhere', async (t) => {
  const { store, config } = setup(t); const archive = { '#P0': { country: 'BE', seen: ten - DAY } };
  await scanRecruits(store, config, { now: ten, ...api({ archive, clans: { '#C0': { points: 90000, members: [player('#P0')] } } }) });
  const result = await scanRecruits(store, config, { now: ten + DAY, ...api({ profiles: { '#P0': player('#P0', { clan: { tag: '#Q0' } }) }, abroad: { '#Q0': 9000 } }) });
  assert.deepEqual(result.small.map((p) => [p.tag, p.country]), [['#P0', 'BE']]);
});
test('players followed only through a clan are dropped after two weeks, ranked players are kept', async (t) => {
  const { store, config } = setup(t); const seen = ten - 15 * DAY;
  store.set('recruits:pool', { '#P0': { viaClan: true, seen }, '#P2': { country: 'NL', seen } });
  const deps = api({ profiles: { '#P2': player('#P2') } }); await scanRecruits(store, config, { now: ten, ...deps });
  assert.deepEqual(deps.calls.profiles, ['#P2']);
});
test('a player whose check failed once is not announced as new again', async (t) => {
  const { store, config } = setup(t); const many = ['#P2', '#P8', '#P9', '#PY', '#PL'];
  const profiles = Object.fromEntries(['#P0', ...many].map((tag) => [tag, player(tag)]));
  const deps = api({ nl: ['#P0', ...many], profiles }); await scanRecruits(store, config, { now: ten, ...deps });
  profiles['#P0'] = new HttpError(503, 'down'); await scanRecruits(store, config, { now: ten + 3 * HOUR, ...deps });
  profiles['#P0'] = player('#P0'); const result = await scanRecruits(store, config, { now: ten + 6 * HOUR, ...deps });
  assert.equal(result.messages.length, 0); assert.equal(store.events().length, 1);
});
test('a new player in a small clan stays new until the daily list shows them', async (t) => {
  const { store, config } = setup(t); const at = (members) => api({ clans: { '#C0': { points: 1000, members } } });
  await scanRecruits(store, config, { now: ten, ...at([player('#P0')]) });
  assert.equal((await scanRecruits(store, config, { now: ten + 3 * HOUR, ...at([player('#P0'), player('#P2')]) })).messages.length, 0);
  const daily = await scanRecruits(store, config, { now: ten + DAY, ...at([player('#P0'), player('#P2')]) });
  assert.deepEqual(daily.small.map((p) => [p.tag, p.isNew]), [['#P2', true], ['#P0', false]]);
});
test('the first run uses the archive, retries an incomplete one and loads it only once', async (t) => {
  const { store, config } = setup(t); const profiles = { '#P0': player('#P0'), '#P2': player('#P2') };
  const deps = api({ profiles, nl: ['#P0'], archive: { '#P2': { country: 'NL', seen: ten - DAY } } });
  assert.equal((await scanRecruits(store, config, { now: ten, preview: true, ...deps })).clanless.length, 2);
  assert.equal(store.get('recruits'), null); assert.equal(store.events().length, 0);
  assert.equal((await scanRecruits(store, config, { now: ten, ...api({ profiles, nl: ['#P0'], complete: false }) })).clanless.length, 1);
  assert.equal((await scanRecruits(store, config, { now: ten + DAY, ...deps })).clanless.length, 2);
  const never = { ...deps, fetchRankingArchive: async () => assert.fail('archive is loaded only once') };
  assert.equal((await scanRecruits(store, config, { now: ten + 2 * DAY, ...never })).clanless.length, 2);
});
test('memory saved by the first version keeps working and loads the wider archive', async (t) => {
  const { store, config } = setup(t); let loaded = 0;
  store.set('recruits', { lastDay: '2026-12-31', archived: true, pool: { '#P0': { country: 'BE', seen: ten - 5 * DAY }, '#P2': { country: 'NL', seen: ten - 91 * DAY } } });
  const deps = api({ profiles: { '#P0': player('#P0') } });
  const result = await scanRecruits(store, config, { now: ten + HOUR, ...deps, fetchRankingArchive: async () => { loaded++; return { players: {}, complete: true }; } });
  assert.equal(loaded, 1); assert.equal(result.full, true); assert.deepEqual(tags(result.clanless), ['#P0']);
});
test('an outage or changed API throws, posts nothing and leaves the slot open', async (t) => {
  const { store, config } = setup(t); const down = new HttpError(503, 'down'); const good = { nl: ['#P0'], profiles: { '#P0': player('#P0') } };
  const cases = [
    { ...api(good), fetchLocationRanking: async () => { throw down; } }, { ...api(good), fetchCountryClans: async () => { throw down; } },
    api({ ...good, clans: { '#C0': { points: 1, members: down } } }), api({ nl: ['#P0', '#P2'], profiles: { '#P0': down, '#P2': player('#P2') } }),
    api({ nl: ['#P0'], profiles: { '#P0': player('#P0', { leagueTier: undefined }) } }), api(),
  ];
  for (const deps of cases) await assert.rejects(scanRecruits(store, config, { now: ten, ...deps }));
  assert.equal(store.events().length, 0); assert.equal(recruitsDue(store, config, ten), true);
});
test('a deleted account is forgotten and does not count as a failure', async (t) => {
  const { store, config } = setup(t);
  const result = await scanRecruits(store, config, { now: ten, ...api({ nl: ['#P0', '#P2'], profiles: { '#P0': new HttpError(404, 'gone'), '#P2': player('#P2') } }) });
  assert.equal(result.failures, 0); assert.equal(store.get('recruits:pool')['#P0'], undefined);
});
test('a forced second check in the same slot neither posts nor hides news', async (t) => {
  const { store, config } = setup(t); const profiles = { '#P0': player('#P0'), '#P2': player('#P2') };
  await scanRecruits(store, config, { now: ten, ...api({ nl: ['#P0'], profiles }) });
  await scanRecruits(store, config, { now: ten + HOUR, ...api({ nl: ['#P0', '#P2'], profiles }) });
  assert.equal(store.events().length, 1); assert.deepEqual(store.get('recruits').listed.clanless, ['#P0']);
  await assert.rejects(scanRecruits(store, config, { now: ten - HOUR, ...api() }), /from 10:00/);
});
test('checks run at 10, 13, 16, 19 and 22 Amsterdam time, in winter and summer', (t) => {
  const { store, config } = setup(t); const slot = (iso) => recruitSlot(config, Date.parse(iso))?.key ?? null;
  for (const [at, key] of [['2026-12-31T08:59:00Z', null], ['2026-12-31T09:00:00Z', '2026-12-31T10'], ['2026-12-31T11:59:00Z', '2026-12-31T10'], ['2026-12-31T12:00:00Z', '2026-12-31T13'],
    ['2026-12-31T22:59:00Z', '2026-12-31T22'], ['2026-12-31T23:00:00Z', null], ['2026-07-01T07:59:00Z', null], ['2026-07-01T08:00:00Z', '2026-07-01T10']]) assert.equal(slot(at), key, at);
  store.set('recruits', { lastSlot: '2026-12-31T10' });
  assert.equal(recruitsDue(store, config, ten + HOUR), false); assert.equal(recruitsDue(store, config, ten + 3 * HOUR), true);
});
test('a long list stays within Discord limits and arrives complete, in order, in its own channel', async (t) => {
  const { store, config } = setup(t);
  const all = [...'0289PYLQGRJCUV'].flatMap((a) => ['0', '2', '8', '9', 'P'].map((b) => `#P${a}${b}`));
  const profiles = Object.fromEntries(all.map((tag, i) => [tag, player(tag, { name: 'x'.repeat(15), trophies: 2000 - i })]));
  await scanRecruits(store, config, { now: ten, ...api({ nl: all, profiles }) });
  const sent = [];
  await drainQueue(store, config, delivery({ now: () => ten + 60000, postText: async (channel, message) => { sent.push([channel, message]); return { id: '1' }; } }));
  assert.ok(sent.length > 1);
  for (const [channel, m] of sent) {
    assert.equal(channel, '55555'); assert.ok(m.embeds.length <= 10 && m.embeds.every((e) => e.description.length <= 4096 && e.title.length <= 256));
    // Every part opens with its heading and holds whole players of two lines.
    for (const e of m.embeds) assert.match(e.description, /^### Legend III\n(.*tag=\w+\)\n-# .*(\n\n|$))+$/);
    assert.ok(m.embeds.reduce((n, e) => n + e.title.length + e.description.length + (e.footer?.text.length ?? 0), 0) <= 6000);
  }
  assert.deepEqual([...text(sent.map(([, m]) => m)).matchAll(/tag=(\w+)\)$/gm)].map((m) => `#${m[1]}`), all);
});
test('new and inactive players stay recognisable in every block', (t) => {
  const { config } = setup(t); const rules = config.recruits, clan = { name: 'c', points: 30000 };
  const fresh = player('#P0', { isNew: true, trophies: 5000, country: 'NL' });
  const small = [player('#P2', { isNew: true, country: 'BE', clan }), player('#P8', { country: 'BE', clan })];
  const [message] = recruitMessages({ clanless: [fresh], small }, { day: '2026-12-31', full: true, rules });
  assert.match(message.embeds[0].description, / · TH18 · lijkt inactief$/); assert.equal(message.embeds[0].footer, undefined);
  assert.match(message.embeds[1].description, /### Nieuw in deze lijst\n.*tag=P2\)\n-# Legend III · .*\n### Legend III\n.*tag=P8\)\n-# 900/);
  assert.equal(message.embeds[1].footer, undefined);
});
test('player names cannot inject formatting or mentions; an empty day says so', (t) => {
  const { config } = setup(t); const options = { day: '2026-12-31', full: true, rules: config.recruits };
  const shown = text(recruitMessages({ clanless: [player('#P0', { name: '**@everyone`', country: 'NL' })], small: [] }, options));
  assert.match(shown, /31-12-2026/); assert.doesNotMatch(shown, /@everyone/);
  assert.match(text(recruitMessages({ clanless: [], small: [] }, options)), /niemand gevonden/);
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
test('archive keeps the newest sighting of strong enough tags; rankings and clans are read completely', async () => {
  const urls = [];
  const fetchImpl = async (url, options) => { urls.push(String(url)); assert.equal(options.headers?.Authorization, undefined);
    return { ok: true, status: 200, json: async () => ({ items: url.endsWith('2026-12-30') ? [] : [{ tag: '#P0', leagueTier: { id: E33 } }, { tag: '#P2', leagueTier: { id: E32 } }] }) }; };
  const { players: found, complete } = await fetchRankingArchive({ now: ten, days: 3, minLeagueTier: E33, fetchImpl }); assert.equal(complete, true);
  assert.equal(urls.length, 6); assert.deepEqual(Object.keys(found), ['#P0']); assert.equal(found['#P0'].seen, ten);
  const partial = await fetchRankingArchive({ now: ten, days: 2, minLeagueTier: E33, retries: 0, fetchImpl: async (url, o) => { if (url.endsWith('2026-12-31')) throw new Error('down'); return fetchImpl(url.replace('2026-12-30', '2026-12-29'), o); } });
  assert.equal(partial.complete, false); assert.deepEqual(Object.keys(partial.players), ['#P0']);
  let asked; await fetchLocationRanking(32000166, 'k', { fetchImpl: async (url) => { asked = url; return { ok: true, status: 200, json: async () => ({ items: [] }) }; } });
  assert.match(asked, /\/locations\/32000166\/rankings\/players\?limit=200$/);
  const pages = [];
  const clans = await fetchCountryClans(32000029, 'k', { fetchImpl: async (url) => { pages.push(url); return { ok: true, status: 200, json: async () => (pages.length === 1 ? { items: [{ tag: '#C0' }], paging: { cursors: { after: 'x=' } } } : { items: [{ tag: '#C2' }], paging: { cursors: {} } }) }; } });
  assert.deepEqual(tags(clans), ['#C0', '#C2']); assert.match(pages[1], /&after=x%3D$/);
  // The API silently stops at 832 clans, so a full answer is split by member count.
  const world = Array.from({ length: 2000 }, (_, i) => ({ tag: `#${i}`, members: 2 + (i % 49) }));
  const split = await fetchCountryClans(32000166, 'k', { minPoints: 20000, fetchImpl: async (url) => { const q = new URL(url).searchParams; assert.equal(q.get('minClanPoints'), '20000');
    return { ok: true, status: 200, json: async () => ({ items: world.filter((c) => c.members >= q.get('minMembers') && c.members <= q.get('maxMembers')).slice(0, 832) }) }; } });
  assert.equal(split.length, 2000);
});
