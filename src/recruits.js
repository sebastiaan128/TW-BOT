// Strong Dutch/Belgian players to invite: those without a clan, and those in a
// clan with few clan points.
import { fetchClan, fetchClanMembers, fetchCountryClans, fetchLocationRanking, fetchPlayer } from './coc.js';
import { requestJson } from './http.js';
import { escapeText } from './reports.js';
import { dayKeyInZone, hourInZone } from './scheduler.js';
import { eventId } from './store.js';
import { withRetry } from './util.js';

const DAY = 86400000;
const TAG = /^#[0289PYLQGRJCUV]+$/;
const LEGEND_I = 105000036;
const CONCURRENCY = 15;
// Smaller clans hold almost no strong players (12 in 493 clans, 2026-12-31).
const MIN_CLAN_POINTS = 20000;
// Followed only because of a clan: once gone abroad, not worth following long.
const VIA_CLAN_DAYS = 14;
const ARCHIVE_VERSION = 2; // version 1 only held Legend I
// Discord allows 4096 characters per embed and 6000 per message.
const EMBED_LIMIT = 3900;
const MESSAGE_LIMIT = 5800;
const COLORS = { new: 0x2ecc71, clanless: 0x3498db, small: 0xe67e22 };
export const COUNTRIES = [
  { code: 'NL', flag: '🇳🇱', locationId: 32000166 },
  { code: 'BE', flag: '🇧🇪', locationId: 32000029 },
];

export const profileLink = (tag) => `https://link.clashofclans.com/en?action=OpenPlayerProfile&tag=${encodeURIComponent(tag.replace('#', ''))}`;
const tierOf = (player) => player.leagueTier?.id ?? 0;
const eligible = (player, rules) => player.townHallLevel >= rules.minTownHall && tierOf(player) >= rules.minLeagueTier;
// Below Legend I, active players hold at most ~1400 trophies; exactly 5000 is
// what is left of the old trophy system for somebody who no longer plays ranked.
const idle = (player) => tierOf(player) < LEGEND_I && player.trophies === 5000;
const strongestFirst = (a, b) => idle(a) - idle(b) || tierOf(b) - tierOf(a) || b.trophies - a.trophies || a.tag.localeCompare(b.tag);

async function eachLimit(items, limit, fn) {
  const queue = [...items];
  await Promise.all(Array.from({ length: limit }, async () => { while (queue.length) await fn(queue.shift()); }));
}

// The official ranking only shows today's top 200 per country. Once, at the
// start, ClashKing's public archive tells us who was in it recently. It only
// supplies tags: clan and tier always come from the live official API.
export async function fetchRankingArchive({ now = Date.now(), days = 30, minLeagueTier = 0, ...deps } = {}) {
  const found = new Map(); let complete = true;
  const jobs = COUNTRIES.flatMap(({ code, locationId }) => Array.from({ length: days }, (_, i) => ({ code, locationId, at: now - i * DAY })));
  await eachLimit(jobs, 4, async ({ code, locationId, at }) => {
    const date = new Date(at).toISOString().slice(0, 10);
    let data;
    try { data = await requestJson(`https://api.clashk.ing/v2/leaderboard/history/player_home_trophies/${locationId}/${date}`, {}, { retries: 1, ...deps }); }
    catch { complete = false; return; } // keep the days that did work
    for (const p of data?.items ?? []) {
      if (TAG.test(p.tag) && tierOf(p) >= minLeagueTier && !(found.get(p.tag)?.seen >= at)) found.set(p.tag, { country: code, seen: at });
    }
  });
  return { players: Object.fromEntries(found), complete };
}

// The game never tells a player's country, except through its country rankings.
// ClashKing remembers those. Returns a country code, or null when unknown.
export async function fetchPlayerCountry(tag, deps = {}) {
  try { return (await requestJson(`https://api.clashk.ing/v2/player/${encodeURIComponent(tag)}/rankings`, {}, { retries: 1, ...deps }))?.location?.countryCode ?? null; }
  catch { return null; }
}

// The scan moments of a day: afterHour, then every intervalHours until midnight.
export function recruitSlot(config, now = Date.now()) {
  const date = new Date(now), hour = hourInZone(date, config.timeZone), { afterHour, intervalHours } = config.recruits;
  if (hour < afterHour) return null;
  const day = dayKeyInZone(date, config.timeZone);
  return { day, key: `${day}T${String(afterHour + Math.floor((hour - afterHour) / intervalHours) * intervalHours).padStart(2, '0')}` };
}
export function recruitsDue(store, config, now = Date.now()) {
  const slot = recruitSlot(config, now);
  return slot !== null && store.get('recruits')?.lastSlot !== slot.key;
}

const tierName = (p) => (p.leagueTier.name ?? '').replace(/ League/, '');
const number = (value) => value.toLocaleString('nl-NL');
// The headings of the daily list, in the order the players are sorted in.
const IDLE = 'Lijkt inactief';
const groupOf = (p) => (p.isNew ? 'Nieuw in deze lijst' : idle(p) ? IDLE : tierName(p));

// Who and the link on the first line, the details in small print below it. Short
// enough not to wrap on a phone, so every player looks the same.
function playerLines(p, group) {
  // Isolate the name: Arabic names would otherwise reorder the whole line.
  const name = (value) => `\u2068${escapeText(value)}\u2069`;
  const flag = COUNTRIES.find((c) => c.code === p.country)?.flag;
  return `${flag ? `${flag} ` : ''}**${name(p.name)}** · [open in-game](${profileLink(p.tag)})\n-# ${[
    ...(group === tierName(p) ? [] : [tierName(p)]), `${p.trophies} cups`, `TH${p.townHallLevel}`,
    ...(idle(p) && group !== IDLE ? [IDLE.toLowerCase()] : []),
    ...(p.clan ? [`in ${name(p.clan.name)} (${number(p.clan.points)})`] : p.last ? [`uit ${name(p.last)}`] : [])].join(' · ')}`;
}
// Players are separated by a blank line or a heading. Splits between players
// only, so a player or link is never cut in half; the heading is then repeated.
function embeds(title, color, players, { grouped = false, intro } = {}) {
  const parts = []; let part, group;
  const start = () => { part = { lines: [], players: [], size: 0 }; parts.push(part); group = undefined; };
  start(); if (intro) { part.lines.push(intro); part.size = intro.length + 1; }
  for (const p of players) {
    const own = grouped ? groupOf(p) : undefined, lines = playerLines(p, own);
    if (part.size + lines.length + (own?.length ?? 0) + 6 > EMBED_LIMIT) start();
    const block = own !== group ? `### ${own}\n${lines}` : part.players.length ? `\n${lines}` : lines;
    group = own; part.lines.push(block); part.players.push(p); part.size += block.length + 1;
  }
  return parts.map(({ lines, players: shown }, i) => ({ title: i ? `${title} (vervolg)` : title, color, description: lines.join('\n'),
    ...(shown.some((p) => !p.country) && { footer: { text: 'Zonder vlag: land onbekend' } }) }));
}
export function recruitMessages({ clanless, small }, { day, full, rules }) {
  const [y, m, d] = day.split('-');
  const fresh = clanless.filter((p) => p.isNew), known = clanless.filter((p) => !p.isNew);
  const list = [];
  if (fresh.length) list.push(...embeds(`Nieuw zonder clan (${fresh.length})`, COLORS.new, fresh));
  if (full) {
    if (known.length) list.push(...embeds(`Zonder clan (${known.length})`, COLORS.clanless, known, { grouped: true }));
    if (!clanless.length) list.push(...embeds('Zonder clan', COLORS.clanless, [], { intro: 'Vandaag niemand gevonden.' }));
    if (small.length) list.push(...embeds(`In een kleine clan (${small.length})`, COLORS.small, small, { grouped: true, intro: `-# De sterkste actieve spelers uit clans onder ${number(rules.maxClanPoints)} clanpunten.` }));
  }
  if (!list.length) return [];
  const messages = [{ content: full ? `## Spelers om te inviten\n-# NL/BE · ${d}-${m}-${y} · vanaf TH${rules.minTownHall}` : '', embeds: [] }];
  let size = messages[0].content.length;
  for (const embed of list) {
    const length = embed.title.length + embed.description.length + (embed.footer?.text.length ?? 0);
    if (messages.at(-1).embeds.length && size + length > MESSAGE_LIMIT) { messages.push({ content: '', embeds: [] }); size = 0; }
    messages.at(-1).embeds.push(embed); size += length;
  }
  return messages;
}

export async function scanRecruits(store, config, { preview = false, now = Date.now(), log = console, ...deps } = {}) {
  const d = { fetchClan, fetchClanMembers, fetchCountryClans, fetchLocationRanking, fetchPlayer, fetchPlayerCountry, fetchRankingArchive, ...deps };
  const rules = config.recruits, key = config.cocApiKey, own = new Set(config.clanTags);
  return store.locked('recruits', async (assertLease) => {
    const slot = recruitSlot(config, now) ?? { day: dayKeyInZone(new Date(now), config.timeZone), key: null };
    if (!preview && !slot.key) throw new Error(`Recruits can only be checked from ${rules.afterHour}:00`);
    const state = store.get('recruits');
    // The first version kept the pool inside the state itself.
    let pool = store.get('recruits:pool') ?? { ...state?.pool }, archived = state?.archiveVersion === ARCHIVE_VERSION;
    if (!archived) {
      const archive = await d.fetchRankingArchive({ now, days: rules.memoryDays, minLeagueTier: rules.minLeagueTier });
      for (const [tag, p] of Object.entries(archive.players)) if (!(pool[tag]?.seen >= p.seen)) pool[tag] = p;
      archived = archive.complete;
      if (!archived) log.warn('Ranking archive incomplete; trying again on the next scan');
    }
    pool = Object.fromEntries(Object.entries(pool).filter(([, p]) => now - p.seen < Math.min(rules.memoryDays, p.viaClan ? VIA_CLAN_DAYS : Infinity) * DAY));

    // A failed country throws: the slot stays open and the daemon tries again.
    const clans = new Map();
    for (const { code, locationId } of COUNTRIES) {
      for (const p of await d.fetchLocationRanking(locationId, key)) if (TAG.test(p.tag)) pool[p.tag] = { country: code, seen: now, last: pool[p.tag]?.last };
      for (const c of await d.fetchCountryClans(locationId, key, { minPoints: MIN_CLAN_POINTS })) clans.set(c.tag, { tag: c.tag, name: c.name, points: c.clanPoints });
    }
    // Following the members of the Dutch and Belgian clans costs one request per
    // clan and shows who left: a followed player no longer in any of them.
    const inClan = new Map(); let clanFailures = 0;
    await eachLimit(clans.values(), CONCURRENCY, async (clan) => {
      let members;
      try { members = await withRetry(() => d.fetchClanMembers(clan.tag, key), { retries: 2, baseDelayMs: 300, sleep: deps.sleep }); }
      catch (error) { if (error.status !== 404) clanFailures++; return; }
      for (const m of members) {
        if (!TAG.test(m.tag)) continue;
        inClan.set(m.tag, { ...m, clan });
        if (eligible(m, rules)) pool[m.tag] = { ...(pool[m.tag] ?? { viaClan: true }), seen: now, last: clan.name };
      }
    });
    if (clanFailures > clans.size * 0.2) throw new Error(`${clanFailures} of ${clans.size} clans failed`);
    if (!Object.keys(pool).length) throw new Error('No players found in rankings or clans');

    const elsewhere = Object.keys(pool).filter((tag) => !inClan.has(tag));
    const profiles = [], unknown = new Set(); let tiers = 0;
    await eachLimit(elsewhere, CONCURRENCY, async (tag) => {
      let player;
      try { player = await d.fetchPlayer(tag, key); }
      catch (error) { if (error.status === 404) delete pool[tag]; else unknown.add(tag); return; }
      if (player.leagueTier?.id) tiers++;
      if (eligible(player, rules)) profiles.push({ ...player, tag });
    });
    // Never present an outage or a changed API as "nobody is clanless".
    if (unknown.size > elsewhere.length * 0.2) throw new Error(`${unknown.size} of ${elsewhere.length} player profiles failed`);
    if (elsewhere.length && !tiers) throw new Error('No player profile contained a league tier');

    // Once a day everything; in between only a message when someone new is free.
    const before = state?.listed;
    const full = preview || !before || state.lastDay !== slot.day;

    // Clans outside the scan are only worth a request for proven Dutch/Belgian
    // players, and only when the small clans are shown.
    const abroad = !full ? [] : profiles.filter((p) => p.clan?.tag && !clans.has(p.clan.tag) && !pool[p.tag].viaClan);
    await eachLimit(new Set(abroad.map((p) => p.clan.tag)), CONCURRENCY, async (tag) => {
      try { const c = await d.fetchClan(tag, key); clans.set(tag, { tag, name: c.name, points: c.clanPoints }); }
      catch { for (const p of abroad) if (p.clan.tag === tag) unknown.add(p.tag); }
    });

    const entry = (p, clan) => ({ tag: p.tag, name: p.name, townHallLevel: p.townHallLevel, leagueTier: p.leagueTier, trophies: p.trophies ?? 0, country: pool[p.tag].country, last: pool[p.tag].last, clan });
    // Clan members can come from anywhere. Look a player's country up once, just
    // before showing them; an unknown country is shown as such.
    const local = async (p) => {
      const known = pool[p.tag];
      if (known.viaClan && !known.country) known.country = await d.fetchPlayerCountry(p.tag) ?? undefined;
      p.country = known.country;
      if (p.country && !COUNTRIES.some((c) => c.code === p.country)) return false;
      if (p.country) delete known.viaClan;
      return true;
    };
    let clanless = []; const small = [];
    for (const p of profiles) if (!p.clan?.tag) { clanless.push(entry(p)); pool[p.tag].seen = now; } // keep following
    for (const p of [...inClan.values(), ...profiles.filter((q) => clans.has(q.clan?.tag)).map((q) => ({ ...q, clan: clans.get(q.clan.tag) }))]) {
      if (p.clan && eligible(p, rules) && p.clan.points < rules.maxClanPoints && !own.has(p.clan.tag)) small.push(entry(p, p.clan));
    }

    const free = clanless; clanless = [];
    await eachLimit(free, CONCURRENCY, async (p) => { if (await local(p)) clanless.push(p); });

    // The first list is all new, so nothing is marked. A player whose check
    // failed stays "listed", otherwise the next scan would call them new.
    const mark = (players, listed) => { const seen = new Set(listed); for (const p of players) p.isNew = Boolean(before) && !seen.has(p.tag); };
    mark(clanless, before?.clanless); mark(small, before?.small);
    clanless.sort((a, b) => b.isNew - a.isNew || strongestFirst(a, b));
    small.sort((a, b) => b.isNew - a.isNew || strongestFirst(a, b));
    const listed = Object.fromEntries(Object.entries({ clanless, small }).map(([name, players]) =>
      [name, [...new Set([...players.map((p) => p.tag), ...(before?.[name] ?? []).filter((tag) => unknown.has(tag))])]]));

    // An active player in a weak clan is worth a try, an inactive one is not.
    const targets = [];
    if (full) for (const p of small) if (targets.length < rules.maxInClan && !idle(p) && await local(p)) targets.push(p);
    const messages = recruitMessages({ clanless, small: targets }, { day: slot.day, full, rules });
    const repeated = !preview && state?.lastSlot === slot.key; // a forced second check
    assertLease();
    if (!preview && !repeated) store.transaction(() => {
      // The queue sorts on creation time, so later parts get a later one.
      messages.forEach((payload, part) => store.enqueue({ id: eventId('recruits', slot.key, part), type: 'recruits', payload }, now + part));
      // New players in small clans are only shown in the daily list, so they
      // must stay new until then.
      store.set('recruits:pool', pool);
      store.set('recruits', { archiveVersion: archived ? ARCHIVE_VERSION : 0, lastDay: slot.day, lastSlot: slot.key,
        listed: { clanless: listed.clanless, small: full ? listed.small : before.small } });
      store.set('health:recruits', { at: now, clans: clans.size, clanFailures, checked: elsewhere.length, failures: unknown.size, followed: Object.keys(pool).length, clanless: clanless.length, small: targets.length });
    });
    return { slot: slot.key, full, followed: Object.keys(pool).length, clans: clans.size, clanFailures, checked: elsewhere.length, failures: unknown.size, clanless, small: targets, messages, repeated };
  });
}
