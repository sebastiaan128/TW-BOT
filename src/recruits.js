// Daily list of Dutch/Belgian Legend I players without a clan, to invite them.
import { fetchLocationRanking, fetchPlayer, getTier } from './coc.js';
import { requestJson } from './http.js';
import { escapeText } from './reports.js';
import { dayKeyInZone, hourInZone } from './scheduler.js';
import { eventId } from './store.js';

const DAY = 86400000;
const TAG = /^#[0289PYLQGRJCUV]+$/;
const MESSAGE_LIMIT = 1900; // Discord allows 2000 characters
export const COUNTRIES = [
  { code: 'NL', flag: '🇳🇱', locationId: 32000166 },
  { code: 'BE', flag: '🇧🇪', locationId: 32000029 },
];

export const profileLink = (tag) => `https://link.clashofclans.com/en?action=OpenPlayerProfile&tag=${encodeURIComponent(tag.replace('#', ''))}`;

async function eachLimit(items, limit, fn) {
  const queue = [...items];
  await Promise.all(Array.from({ length: limit }, async () => { while (queue.length) await fn(queue.shift()); }));
}

// The official ranking only shows today's top 200 per country. Once, at the
// start, ClashKing's public archive tells us who was in it recently. It only
// supplies tags: clan and tier always come from the live official profile.
export async function fetchRankingArchive({ now = Date.now(), days = 30, ...deps } = {}) {
  const found = new Map(); let complete = true;
  const jobs = COUNTRIES.flatMap(({ code, locationId }) => Array.from({ length: days }, (_, i) => ({ code, locationId, at: now - i * DAY })));
  await eachLimit(jobs, 4, async ({ code, locationId, at }) => {
    const date = new Date(at).toISOString().slice(0, 10);
    let data;
    try { data = await requestJson(`https://api.clashk.ing/v2/leaderboard/history/player_home_trophies/${locationId}/${date}`, {}, { retries: 1, ...deps }); }
    catch { complete = false; return; } // keep the days that did work
    for (const p of data?.items ?? []) {
      if (TAG.test(p.tag) && getTier(p) === 'I' && !(found.get(p.tag)?.seen >= at)) found.set(p.tag, { country: code, seen: at });
    }
  });
  return { players: Object.fromEntries(found), complete };
}

// Splits on whole lines, so a link is never cut in half.
export function recruitMessages(players, day) {
  const [y, m, d] = day.split('-');
  const title = `**Legend I zonder clan · NL/BE · ${d}-${m}-${y}**`;
  if (!players.length) return [`${title}\nVandaag geen clanloze Legend I-spelers gevonden.`];
  const messages = [];
  let text = `${title}\n${players.length === 1 ? '1 speler' : `${players.length} spelers`} om te inviten:`;
  for (const p of players) {
    const flag = COUNTRIES.find((c) => c.code === p.country)?.flag ?? '';
    // Isolate the name: Arabic names would otherwise reorder the whole line.
    const line = `• ${flag} **\u2068${escapeText(p.name)}\u2069** \`${p.tag}\` · ${p.trophies} trofeeën · [open in-game](<${profileLink(p.tag)}>)`;
    if (text.length + line.length + 1 > MESSAGE_LIMIT) { messages.push(text); text = line; } else text += `\n${line}`;
  }
  return [...messages, text];
}

export function recruitsDue(store, config, now = Date.now()) {
  const date = new Date(now);
  return hourInZone(date, config.timeZone) >= config.recruits.afterHour
    && store.get('recruits')?.lastDay !== dayKeyInZone(date, config.timeZone);
}

export async function scanRecruits(store, config, { preview = false, now = Date.now(), log = console, ...deps } = {}) {
  const d = { fetchLocationRanking, fetchPlayer, fetchRankingArchive, ...deps };
  return store.locked('recruits', async (assertLease) => {
    const day = dayKeyInZone(new Date(now), config.timeZone);
    const state = store.get('recruits');
    let pool = { ...state?.pool }, archived = state?.archived ?? false;
    if (!archived) {
      const archive = await d.fetchRankingArchive({ now, days: config.recruits.memoryDays });
      for (const [tag, p] of Object.entries(archive.players)) if (!(pool[tag]?.seen >= p.seen)) pool[tag] = p;
      archived = archive.complete;
      if (!archived) log.warn('Ranking archive incomplete; trying again on the next scan');
    }
    pool = Object.fromEntries(Object.entries(pool).filter(([, p]) => now - p.seen < config.recruits.memoryDays * DAY));
    // A failed country throws: the day stays open and the daemon tries again.
    for (const { code, locationId } of COUNTRIES) {
      for (const p of await d.fetchLocationRanking(locationId, config.cocApiKey)) if (TAG.test(p.tag)) pool[p.tag] = { country: code, seen: now };
    }
    const tags = Object.keys(pool);
    if (!tags.length) throw new Error('Country rankings returned no players');
    const recruits = []; let failed = 0, tiers = 0;
    await eachLimit(tags, 8, async (tag) => {
      let player;
      try { player = await d.fetchPlayer(tag, config.cocApiKey); }
      catch (error) { if (error.status === 404) delete pool[tag]; else failed++; return; }
      if (player.leagueTier?.id) tiers++;
      if (getTier(player) !== 'I') return;
      pool[tag].seen = now; // still Legend I: keep following this player
      if (!player.clan?.tag) recruits.push({ tag, name: player.name, trophies: player.trophies ?? 0, country: pool[tag].country });
    });
    // Never present an outage or a changed API as "nobody is clanless".
    if (failed > tags.length * 0.2) throw new Error(`${failed} of ${tags.length} player profiles failed`);
    if (!tiers) throw new Error('No player profile contained a league tier');
    recruits.sort((a, b) => b.trophies - a.trophies || a.tag.localeCompare(b.tag));
    const messages = recruitMessages(recruits, day);
    const events = messages.map((content, part) => ({ id: eventId('recruits', day, part), type: 'recruits', payload: { content } }));
    assertLease();
    if (!preview) store.transaction(() => {
      // A forced second check on the same day must not post a second list.
      // The queue sorts on creation time, so later parts get a later one.
      if (state?.lastDay !== day) events.forEach((event, part) => store.enqueue(event, now + part));
      store.set('recruits', { pool, archived, lastDay: day });
      store.set('health:recruits', { at: now, checked: tags.length, failures: failed, recruits: recruits.length });
    });
    return { day, checked: tags.length, failures: failed, recruits, messages };
  });
}
