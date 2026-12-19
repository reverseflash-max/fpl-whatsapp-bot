// FPL -> WhatsApp group bot (runs as the spare number via Baileys)
import makeWASocket, { useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion, Browsers } from 'baileys';
import pino from 'pino';
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getJSON, diffFixture, makeNames, currentEvent, scoreline } from './fpl.js';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_FILE = path.join(DIR, process.env.DRYRUN ? 'config.dry.json' : 'config.json');
const STATE_FILE = path.join(DIR, process.env.DRYRUN ? 'state.dry.json' : 'state.json');
const AUTH_DIR = path.join(DIR, 'auth');
const TIPS_FILE = path.join(DIR, process.env.DRYRUN ? 'tips.dry.txt' : 'tips.txt');
const SCOUT_FILE = path.join(DIR, process.env.DRYRUN ? 'scout.dry.txt' : 'scout.txt');

const log = (...a) => console.log(new Date().toISOString(), ...a);
const readJSON = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
const writeJSON = (f, v) => fs.writeFileSync(f, JSON.stringify(v, null, 2));

let config = readJSON(CONFIG_FILE, {});
let state = readJSON(STATE_FILE, { fixtures: {} });
const startedAt = Date.now();

let sock = null;
let connected = false;
let pairingRequested = false;
const pending = [];
let lastHealthyAt = Date.now();
let reconnecting = false;

function forceReconnect(reason) {
  if (reconnecting) return;
  reconnecting = true;
  log('forcing reconnect:', reason);
  connected = false;
  try { sock?.ev.removeAllListeners(); } catch {}
  try { sock?.end(new Error(reason)); } catch {}
  try { sock?.ws?.close(); } catch {}
  setTimeout(() => { reconnecting = false; startSocket().catch(e => log('restart failed', e.message)); }, 3000);
}

// Every 2 minutes, ask WhatsApp something small. If it doesn't answer, the link is a zombie: rebuild it.
setInterval(async () => {
  if (process.env.DRYRUN || reconnecting || !sock) return;
  if (!connected) { if (Date.now() - lastHealthyAt > 3 * 60e3) forceReconnect('not connected for 3 min'); return; }
  try {
    const me = (sock.user?.id || '').replace(/:\d+@/, '@');
    await withTimeout(sock.onWhatsApp(me.split('@')[0]), 20e3, 'health check');
    lastHealthyAt = Date.now();
  } catch (e) { forceReconnect(e.message); }
}, 2 * 60e3);


// ---------- FPL data ----------
let bootstrap = null, names = null, bootstrapAt = 0, lastFixtures = [], lastPollAt = 0, lastPollError = null;

async function ensureBootstrap(force = false) {
  if (!force && bootstrap && Date.now() - bootstrapAt < 3 * 3600e3) return;
  bootstrap = await getJSON('/bootstrap-static/');
  names = makeNames(bootstrap);
  bootstrapAt = Date.now();
  log('bootstrap loaded, current GW', currentEvent(bootstrap));
}

async function poll() {
  await ensureBootstrap();
  let gw = currentEvent(bootstrap);
  let fixtures = await getJSON(`/fixtures/?event=${gw}`);
  // If the whole GW is done and the deadline passed, refresh bootstrap to roll over.
  if (fixtures.length && fixtures.every(f => f.finished)) {
    await ensureBootstrap(true);
    const gw2 = currentEvent(bootstrap);
    if (gw2 !== gw) { gw = gw2; fixtures = await getJSON(`/fixtures/?event=${gw}`); }
  }
  lastFixtures = fixtures;
  lastPollAt = Date.now();
  lastPollError = null;

  await maybeRefreshLeague();
  await refreshAllPicks(gw);
  const annotate = id => ownersNote(id, gw);
  const out = [];
  for (const fx of fixtures) {
    const key = String(fx.id);
    const { messages, next } = diffFixture(state.fixtures[key], fx, names, annotate);
    state.fixtures[key] = next;
    out.push(...messages);
  }
  // Drop old fixtures from state
  const keep = new Set(fixtures.map(f => String(f.id)));
  for (const k of Object.keys(state.fixtures)) if (!keep.has(k) && Object.keys(state.fixtures).length > 60) delete state.fixtures[k];

  if (out.length) {
    if (config.groupJid && config.alerts !== false) {
      if (connected) for (const m of out) await send(config.groupJid, m, true);
      else { pending.push(...out); log('queued', out.length, 'alerts (offline)'); }
    } else {
      log('alerts not sent (group=%s alerts=%s):', config.groupJid, config.alerts, out);
    }
  }
  try { await maybeDaySummary(gw, fixtures); } catch (e) { log('day summary error', e.message); }
  // Only persist after a send attempt so a crash mid-send may re-send rather than skip
  writeJSON(STATE_FILE, state);
}

function nextIntervalMs() {
  const now = Date.now();
  const live = lastFixtures.some(f => f.started && !f.finished_provisional);
  if (live) return 45e3;
  const soon = lastFixtures.some(f => f.kickoff_time && !f.started && new Date(f.kickoff_time) - now < 10 * 60e3);
  if (soon) return 45e3;
  // Waiting for provisional bonus after FT
  const awaitingBonus = lastFixtures.some(f => f.finished_provisional && !state.fixtures[String(f.id)]?.bonusPosted);
  if (awaitingBonus) return 120e3;
  // Waiting to send the end-of-day summary
  const ds = state.daySummary;
  if (ds && Object.keys(ds.finishedAt || {}).some(k => !ds.sent.includes(k))) return 120e3;
  return 10 * 60e3;
}

async function pollLoop() {
  try { await poll(); } catch (e) { lastPollError = e.message; log('poll error', e.message); }
  setTimeout(pollLoop, lastPollError ? 60e3 : nextIntervalMs());
}

// ---------- WhatsApp ----------
const withTimeout = (p, ms, what) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(what + ' timed out')), ms))]);

async function send(jid, text, isAlert = false) {
  if (process.env.DRYRUN) { console.log(`--- [${jid}]\n${text}`); return; }
  try {
    if (!connected) throw new Error('not connected');
    await withTimeout(sock.sendMessage(jid, { text }), 20e3, 'send');
    lastHealthyAt = Date.now();
    log('sent ->', jid, text.replace(/\n/g, ' | '));
  } catch (e) {
    log('send failed', e.message);
    if (isAlert) pending.push(text);
    forceReconnect('send failed');
  }
}

// ---------- Weekly brief (!tips) ----------
// Muse drops a fresh briefing into tips.txt after the Friday press
// conferences. The bot posts it to the group once per new version and
// serves it on demand via !tips.
function readTips() {
  try {
    const text = fs.readFileSync(TIPS_FILE, 'utf8').trim();
    return text || null;
  } catch { return null; }
}

async function maybePostTips() {
  if (process.env.DRYRUN) return;
  const text = readTips();
  if (!text) return;
  const hash = crypto.createHash('sha256').update(text).digest('hex');
  if (state.tipsHash === hash) return;
  if (!config.groupJid || config.alerts === false) return;
  state.tipsHash = hash;
  writeJSON(STATE_FILE, state);
  if (connected) await send(config.groupJid, text, true);
  else { pending.push(text); log('queued weekly brief (offline)'); }
}

setInterval(() => { maybePostTips().catch(e => log('tips error', e.message)); }, 60e3);

// ---------- Scout Selection (!scout) ----------
// Muse drops the Premier League Scout Selection XI for the upcoming
// gameweek into scout.txt a day or two before the deadline. The deadline
// reminder appends it, and !scout serves it on demand. The file carries
// its gameweek in the heading so a stale XI is never appended.
function readScout(gw = null) {
  try {
    const text = fs.readFileSync(SCOUT_FILE, 'utf8').trim();
    if (!text) return null;
    if (gw !== null && !text.includes(`GW${gw}`)) return null;
    return text;
  } catch { return null; }
}

// ---------- Deadline reminder ----------
// One nudge to the group an hour before each gameweek deadline.
async function maybeDeadlineReminder() {
  if (process.env.DRYRUN) return;
  if (!config.groupJid || config.alerts === false) return;
  await freshBootstrap(30 * 60e3);
  const now = Date.now();
  const ev = bootstrap.events.find(e => new Date(e.deadline_time) > now);
  if (!ev || state.deadlineReminded === ev.id) return;
  const ms = new Date(ev.deadline_time) - now;
  if (ms > 60 * 60e3) return;
  state.deadlineReminded = ev.id;
  writeJSON(STATE_FILE, state);
  const mins = Math.round(ms / 60e3);
  const when = mins >= 55 ? '1 hour' : `${mins} minutes`;
  const scout = readScout(ev.id);
  const text = `⏰ ${when} to the GW${ev.id} deadline everyone. Get those transfers in.` + (scout ? `\n\n${scout}` : '');
  if (connected) await send(config.groupJid, text, true);
  else { pending.push(text); log('queued deadline reminder (offline)'); }
}

setInterval(() => { maybeDeadlineReminder().catch(e => log('deadline reminder error', e.message)); }, 60e3);

function fmtUptime() {
  const s = Math.floor((Date.now() - startedAt) / 1000);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  return `${h}h ${m}m`;
}

function kickoffIST(iso) {
  return new Date(iso).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', weekday: 'short', hour: 'numeric', minute: '2-digit' });
}

function nextKickoffText() {
  const up = lastFixtures.filter(f => !f.started && f.kickoff_time).sort((a, b) => new Date(a.kickoff_time) - new Date(b.kickoff_time));
  if (!up.length) return 'No more games this gameweek.';
  const t = up[0].kickoff_time;
  const batch = up.filter(f => f.kickoff_time === t).map(f => scoreline(f, names));
  return `Next kick-off ${kickoffIST(t)} IST:\n${batch.join('\n')}`;
}


async function freshBootstrap(maxAgeMs) {
  if (!bootstrap || Date.now() - bootstrapAt > maxAgeMs) await ensureBootstrap(true);
}

let liveCache = { gw: null, at: 0, data: null };
async function getLive(gw) {
  if (liveCache.gw === gw && Date.now() - liveCache.at < 30e3) return liveCache.data;
  const data = await getJSON(`/event/${gw}/live/`);
  liveCache = { gw, at: Date.now(), data };
  return data;
}

const norm = s => String(s).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();

function findPlayers(q) {
  const nq = norm(q);
  const els = bootstrap.elements;
  const exact = els.filter(e => norm(e.web_name) === nq);
  if (exact.length) return exact;
  return els.filter(e => norm(e.web_name).includes(nq) || norm(`${e.first_name} ${e.second_name}`).includes(nq) || norm(e.second_name) === nq);
}

function countdown(ms) {
  if (ms <= 0) return 'deadline passed';
  const m = Math.floor(ms / 60e3), d = Math.floor(m / 1440), h = Math.floor((m % 1440) / 60), mm = m % 60;
  const pl = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
  const parts = [];
  if (d) parts.push(pl(d, 'day'));
  parts.push(pl(h, 'hour'));
  parts.push(pl(mm, 'minute'));
  const last = parts.pop();
  return `${parts.length ? parts.join(', ') + ' and ' : ''}${last} left`;
}

function deadlineText() {
  const now = Date.now();
  const ev = bootstrap.events.find(e => new Date(e.deadline_time) > now);
  if (!ev) return 'No upcoming deadline found.';
  const t = new Date(ev.deadline_time);
  const when = t.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
  return `⏰ *GW${ev.id} deadline*\n${when} IST\n(${countdown(t - now)})`;
}

function fixturesText() {
  const gw = currentEvent(bootstrap);
  const rows = [...lastFixtures].sort((a, b) => new Date(a.kickoff_time) - new Date(b.kickoff_time)).map(f => {
    if (f.finished_provisional) return `FT  ${scoreline(f, names)}`;
    if (f.started) return `${f.minutes ? f.minutes + "'" : 'LIVE'}  ${scoreline(f, names)}`;
    return `${f.kickoff_time ? kickoffIST(f.kickoff_time) : 'TBC'}  ${scoreline(f, names)}`;
  });
  return `📅 *GW${gw} fixtures* (IST)\n${rows.join('\n')}`;
}

let allFixturesCache = { at: 0, data: null };
async function getAllFixtures() {
  if (allFixturesCache.data && Date.now() - allFixturesCache.at < 3600e3) return allFixturesCache.data;
  const data = await getJSON('/fixtures/');
  allFixturesCache = { at: Date.now(), data };
  return data;
}

function kickoffISTFull(iso) {
  return new Date(iso).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
}

function nextFixturesText(teamId, fixtures, count = 3) {
  const upcoming = fixtures
    .filter(f => !f.started && (f.team_h === teamId || f.team_a === teamId))
    .sort((a, b) => new Date(a.kickoff_time || '2999-01-01') - new Date(b.kickoff_time || '2999-01-01'))
    .slice(0, count);
  if (!upcoming.length) return '';
  const rows = upcoming.map(f => {
    const home = f.team_h === teamId;
    const opp = names.team(home ? f.team_a : f.team_h);
    const fdr = home ? f.team_h_difficulty : f.team_a_difficulty;
    const when = f.kickoff_time ? kickoffISTFull(f.kickoff_time) + ' IST' : 'TBC';
    return `${opp} (${home ? 'H' : 'A'}, FDR ${fdr}) ${when}`;
  });
  return `\nNext: ${rows.join(' · ')}`;
}

async function playerText(q) {
  if (!q) return '👤 Which player? Add a name after the command, e.g. *!player salah* or *!player bruno*.';
  const found = findPlayers(q);
  if (!found.length) return `No player found for "${q}". Try their surname as FPL shows it, e.g. *!player saka* or *!player m.salah*.`;
  if (found.length > 5) return `Too many players match "${q}" (${found.slice(0, 6).map(e => e.web_name).join(', ')}...). Be more specific, e.g. *!player ${found[0].web_name.toLowerCase()}*.`;
  const gw = currentEvent(bootstrap);
  const live = await getLive(gw);
  const byId = new Map(live.elements.map(e => [e.id, e.stats]));
  let fixtures = [];
  try { fixtures = await getAllFixtures(); } catch (e) { log('fixtures fetch failed', e.message); }
  return found.map(e => {
    const s = byId.get(e.id) || {};
    const bits = [`${s.total_points ?? 0} pts`, `${s.minutes ?? 0} mins`];
    if (s.goals_scored) bits.push(`${s.goals_scored} G`);
    if (s.assists) bits.push(`${s.assists} A`);
    if (s.clean_sheets) bits.push('CS');
    if (s.bonus) bits.push(`${s.bonus} bonus`);
    if (s.defensive_contribution) bits.push(`${s.defensive_contribution} DC`);
    if (s.yellow_cards) bits.push('🟨');
    if (s.red_cards) bits.push('🟥');
    return `👤 *${names.player(e.id)}* £${(e.now_cost / 10).toFixed(1)}m\nGW${gw}: ${bits.join(', ')}\nSeason: ${e.total_points} pts, form ${e.form}, ${e.selected_by_percent}% owned${nextFixturesText(e.team, fixtures)}`;
  }).join('\n\n');
}

function transfersText() {
  const top = (key) => [...bootstrap.elements].sort((a, b) => b[key] - a[key]).slice(0, 5)
    .map((e, i) => `${i + 1}. ${names.player(e.id)} ${e[key].toLocaleString('en-IN')}`).join('\n');
  return `🔁 *Transfers this GW*\n*In:*\n${top('transfers_in_event')}\n*Out:*\n${top('transfers_out_event')}`;
}

function captainText() {
  const gw = currentEvent(bootstrap);
  const ev = bootstrap.events.find(e => e.id === gw);
  if (!ev) return 'No gameweek data.';
  const lines = [`🎖 *GW${gw} captaincy*`];
  if (ev.most_captained) lines.push(`Most captained: ${names.player(ev.most_captained)}`);
  if (ev.most_vice_captained) lines.push(`Most vice: ${names.player(ev.most_vice_captained)}`);
  if (ev.most_selected) lines.push(`Most selected: ${names.player(ev.most_selected)}`);
  if (ev.top_element_info?.id) lines.push(`Top scorer so far: ${names.player(ev.top_element_info.id)} (${ev.top_element_info.points} pts)`);
  return lines.join('\n');
}

// ---------- Users, admins, linked FPL teams ----------
// config.admins: [ids], config.members: { personKey: { ids:[...], name, teamId, teamName } }
config.admins ||= [];
config.members ||= {};
config.leagueTeams ||= {};

// All teams to tag: league teams, overridden by WhatsApp-linked members
function allTeams() {
  const map = new Map();
  for (const t of Object.values(config.leagueTeams)) map.set(t.teamId, { teamId: t.teamId, name: t.name, teamName: t.teamName });
  for (const m of Object.values(config.members)) if (m.teamId) map.set(m.teamId, { teamId: m.teamId, name: m.name, teamName: m.teamName });
  return [...map.values()];
}

async function loadLeague(id) {
  const results = [];
  let page = 1, league;
  for (;;) {
    const d = await getJSON(`/leagues-classic/${id}/standings/?page_standings=${page}`);
    league = d.league;
    results.push(...d.standings.results);
    if (!d.standings.has_next || page >= 20) break;
    page++;
  }
  // Short display names: first name, or first name + last initial if duplicated
  const first = r => r.player_name.trim().split(/\s+/)[0];
  const counts = {};
  for (const r of results) counts[first(r)] = (counts[first(r)] || 0) + 1;
  const teams = {};
  for (const r of results) {
    const parts = r.player_name.trim().split(/\s+/);
    const name = counts[first(r)] > 1 && parts[1] ? `${parts[0]} ${parts[parts.length - 1][0]}.` : parts[0];
    teams[r.entry] = { teamId: r.entry, name, fullName: r.player_name, teamName: r.entry_name };
  }
  config.league = { id: Number(id), name: league.name, at: Date.now() };
  config.leagueTeams = teams;
  writeJSON(CONFIG_FILE, config);
  return { league, count: results.length };
}

async function maybeRefreshLeague() {
  if (!config.league?.id || Date.now() - (config.league.at || 0) < 24 * 3600e3) return;
  try { const { count } = await loadLeague(config.league.id); log('league refreshed', count, 'teams'); }
  catch (e) { log('league refresh failed', e.message); }
}

async function standingsText() {
  if (!config.league?.id) return 'No league set. An admin can load one with *!league <league ID>*.';
  const d = await getJSON(`/leagues-classic/${config.league.id}/standings/`);
  const gw = bootstrap ? currentEvent(bootstrap) : null;
  const rows = d.standings.results.slice(0, 30).map(r => `${r.rank}. ${r.player_name.split(/\s+/)[0]} (${r.entry_name}) ${r.total} pts (${gw ? `GW${gw}` : 'this GW'}: ${r.event_total})`);
  return `📊 *${d.league.name}* standings\n${rows.join('\n')}`;
}

const bare = j => (j ? String(j).replace(/:\d+(?=@)/, '') : null);

function senderIds(m) {
  const k = m.key;
  const ids = k.remoteJid?.endsWith('@g.us') ? [k.participant, k.participantAlt] : [k.remoteJid, k.remoteJidAlt];
  return [...new Set(ids.filter(Boolean).map(bare))];
}
// Stable key: prefer phone-number jid, else LID
const personKey = ids => ids.find(i => i.endsWith('@s.whatsapp.net')) || ids[0];
const isAdmin = ids => ids.some(i => config.admins.includes(i));

function findMember(ids) {
  for (const [key, mem] of Object.entries(config.members)) if (mem.ids.some(i => ids.includes(i))) return [key, mem];
  return [null, null];
}

// Picks cache: teamId -> { gw, at, picks: [{element, is_captain, is_vice_captain, multiplier}] }
const picksCache = new Map();
async function getPicks(teamId, gw, maxAgeMs = 15 * 60e3) {
  const c = picksCache.get(teamId);
  if (c && c.gw === gw && Date.now() - c.at < maxAgeMs) return c.picks;
  try {
    const d = await getJSON(`/entry/${teamId}/event/${gw}/picks/`);
    picksCache.set(teamId, { gw, at: Date.now(), picks: d.picks, chip: d.active_chip, hits: d.entry_history?.event_transfers_cost || 0 });
    return d.picks;
  } catch (e) {
    log('picks fetch failed', teamId, e.message);
    return c?.picks || [];
  }
}

async function refreshAllPicks(gw) {
  for (const t of allTeams()) await getPicks(t.teamId, gw);
}

// Returns "👥 Alex (C), Sam, Jo (bench)" for a player id, or ''
function ownersNote(elementId, gw) {
  const out = [];
  for (const mem of allTeams()) {
    const c = picksCache.get(mem.teamId);
    if (!c || c.gw !== gw) continue;
    const p = c.picks.find(x => x.element === Number(elementId));
    if (!p) continue;
    let tag = '';
    if (p.multiplier === 0) tag = ' (bench)';
    else if (p.is_captain) tag = p.multiplier === 3 ? ' (TC)' : ' (C)';
    else if (p.is_vice_captain) tag = ' (VC)';
    out.push(mem.name + tag);
  }
  return out.length ? `👥 ${out.join(', ')}` : '';
}

async function linkTeam(ids, pushName, teamIdRaw) {
  const teamId = Number(String(teamIdRaw).replace(/\D/g, ''));
  if (!teamId) return '🔢 Send your FPL team *ID number*, e.g. *!myteam 1234567*\n\nTo find it: open the FPL site or app, go to *Points*, and look at the link: fantasy.premierleague.com/entry/*1234567*/event/15. The number after /entry/ is your ID.';
  let entry;
  try { entry = await getJSON(`/entry/${teamId}/`); } catch { return `Couldn't find FPL team ${teamId}. Check the ID.`; }
  const key = personKey(ids);
  const [oldKey] = findMember(ids);
  if (oldKey && oldKey !== key) delete config.members[oldKey];
  const name = (pushName || entry.player_first_name || 'Someone').trim().split(/\s+/)[0];
  config.members[key] = { ids, name, teamId, teamName: entry.name };
  writeJSON(CONFIG_FILE, config);
  await getPicks(teamId, currentEvent(bootstrap), 0);
  return `✅ Linked *${entry.name}* (${entry.player_first_name} ${entry.player_last_name}) to ${name}.\nYou'll be mentioned in alerts when your players score or assist.`;
}

async function tableText() {
  const gw = currentEvent(bootstrap);
  const mems = allTeams();
  if (!mems.length) return 'No teams yet. An admin can load the league with *!league <ID>*, or send *!myteam <your team ID>*.';
  const live = await getLive(gw);
  const pts = new Map(live.elements.map(e => [e.id, e.stats.total_points]));
  const rows = [];
  for (const m of mems) {
    const picks = await getPicks(m.teamId, gw);
    const hits = picksCache.get(m.teamId)?.hits || 0;
    const total = picks.reduce((s, p) => s + (pts.get(p.element) || 0) * p.multiplier, 0) - hits;
    rows.push({ name: m.name, total, hits });
  }
  rows.sort((a, b) => b.total - a.total);
  return `🏆 *GW${gw} live points*\n` + rows.map((r, i) => `${i + 1}. ${r.name} ${r.total}${r.hits ? ` (-${r.hits} hit)` : ''}`).join('\n') + '\n_Live, before autosubs. !standings for the season table._';
}


// ---------- End-of-day league summary ----------
// A "block" is a run of fixtures with kick-offs less than 7h apart (one matchday evening).
// After the last match of a block finishes, post one wrap-up: best/worst of the day and blunders.
function fixtureBlocks(fixtures) {
  const sorted = [...fixtures].filter(f => f.kickoff_time).sort((a, b) => new Date(a.kickoff_time) - new Date(b.kickoff_time));
  const blocks = [];
  for (const f of sorted) {
    const last = blocks[blocks.length - 1];
    if (last && new Date(f.kickoff_time) - new Date(last[last.length - 1].kickoff_time) < 7 * 3600e3) last.push(f);
    else blocks.push([f]);
  }
  return blocks;
}

const blockKey = (gw, block) => `${gw}:${block[0].kickoff_time}`;

async function livePointsByTeam(gw) {
  const live = await getLive(gw);
  const pts = new Map(live.elements.map(e => [e.id, e.stats.total_points]));
  const out = {};
  for (const m of allTeams()) {
    const picks = await getPicks(m.teamId, gw);
    const hits = picksCache.get(m.teamId)?.hits || 0;
    out[m.teamId] = picks.reduce((s, p) => s + (pts.get(p.element) || 0) * p.multiplier, 0) - hits;
  }
  return out;
}

async function daySummaryText(gw, block) {
  const mems = allTeams();
  if (!mems.length) return null;
  const live = await getLive(gw);
  const stats = new Map(live.elements.map(e => [e.id, e.stats]));
  const elOf = new Map(bootstrap.elements.map(e => [e.id, e]));
  const blockTeams = new Set(block.flatMap(f => [f.team_h, f.team_a]));
  const baseline = state.daySummary?.baseline?.[blockKey(gw, block)];
  const current = baseline ? await livePointsByTeam(gw) : null;
  const rows = [];
  const blunders = [];
  const captainNotes = [];
  for (const m of mems) {
    const picks = await getPicks(m.teamId, gw);
    const ptsOf = p => stats.get(p.element)?.total_points || 0;
    const minsOf = p => stats.get(p.element)?.minutes || 0;
    const inBlock = p => blockTeams.has(elOf.get(p.element)?.team);
    let today;
    if (baseline && baseline[m.teamId] != null) today = current[m.teamId] - baseline[m.teamId];
    else today = picks.reduce((s, p) => s + (inBlock(p) ? ptsOf(p) * p.multiplier : 0), 0);
    rows.push({ name: m.name, today });
    // Bench blunder: a bench player who hauled today while a starter who played blanked.
    // Bench players who would autosub in for a non-playing starter do not count.
    const starters = picks.filter(p => p.multiplier > 0);
    const bench = picks.filter(p => p.multiplier === 0).sort((a, b) => a.position - b.position);
    const dnp = starters.filter(p => inBlock(p) && minsOf(p) === 0);
    let gkSlots = dnp.filter(p => elOf.get(p.element)?.element_type === 1).length;
    let outSlots = dnp.length - gkSlots;
    const playedStarters = starters.filter(p => inBlock(p) && minsOf(p) > 0);
    const worstStarter = playedStarters.length ? Math.min(...playedStarters.map(ptsOf)) : null;
    for (const b of bench) {
      const isGk = elOf.get(b.element)?.element_type === 1;
      if (isGk && gkSlots > 0) { gkSlots--; continue; }
      if (!isGk && outSlots > 0) { outSlots--; continue; }
      if (!inBlock(b) || minsOf(b) === 0 || worstStarter == null) continue;
      const bp = ptsOf(b);
      if (bp >= 8 && bp - worstStarter >= 5) blunders.push({ name: m.name, player: names.player(b.element), pts: bp, gap: bp - worstStarter });
    }
    const cap = picks.find(p => p.is_captain);
    const vice = picks.find(p => p.is_vice_captain);
    if (cap && vice && inBlock(cap) && minsOf(cap) > 0 && inBlock(vice)) {
      const capPts = ptsOf(cap), vicePts = ptsOf(vice);
      if (capPts <= 2 && vicePts >= 8) captainNotes.push({ name: m.name, cap: names.player(cap.element), capPts, vice: names.player(vice.element), vicePts });
    }
  }
  rows.sort((a, b) => b.today - a.today);
  const day = new Date(block[0].kickoff_time).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', weekday: 'long' });
  const fmt = r => `${r.name} ${r.today >= 0 ? '+' : ''}${r.today}`;
  const lines = [`🌙 *${day} wrap-up* (GW${gw})`];
  lines.push(`📈 Best day: ${rows.slice(0, 3).map(fmt).join(', ')}`);
  const worst = rows.slice(Math.max(3, rows.length - 2)).reverse();
  if (worst.length) lines.push(`📉 Rough day: ${worst.map(fmt).join(', ')}. Someone had to be last.`);
  blunders.sort((a, b) => b.gap - a.gap);
  for (const b of blunders.slice(0, 2)) lines.push(`🪑 Bench crimes: ${b.name} left ${b.player} (${b.pts} pts) on the bench.`);
  for (const c of captainNotes.slice(0, 1)) lines.push(`👑 Captain watch: ${c.name} captained ${c.cap} (${c.capPts} pts) while vice ${c.vice} got ${c.vicePts}.`);
  return lines.join('\n');
}

async function maybeDaySummary(gw, fixtures) {
  state.daySummary ||= { sent: [], baseline: {}, finishedAt: {} };
  const ds = state.daySummary;
  const blocks = fixtureBlocks(fixtures);
  const now = Date.now();
  const deadline = new Date(bootstrap.events.find(e => e.id === gw)?.deadline_time || 0).getTime();
  for (const block of blocks) {
    const key = blockKey(gw, block);
    const started = block.some(f => f.started);
    const allFinished = block.every(f => f.finished_provisional);
    // Baseline snapshot shortly before the block kicks off (after the deadline so picks exist).
    // Only within 3h of kick-off, so earlier blocks' points are already in the baseline.
    if (!started && now > deadline && new Date(block[0].kickoff_time) - now < 3 * 3600e3 && !ds.baseline[key] && allTeams().length) {
      try { ds.baseline[key] = await livePointsByTeam(gw); log('day summary baseline taken', key); }
      catch (e) { log('day summary baseline failed', e.message); }
    }
    if (!allFinished || ds.sent.includes(key)) continue;
    const lastKickoff = Math.max(...block.map(f => new Date(f.kickoff_time).getTime()));
    if (now - lastKickoff > 8 * 3600e3) { ds.sent.push(key); continue; } // too stale to wrap up
    if (!ds.finishedAt[key]) { ds.finishedAt[key] = now; continue; }
    if (now - ds.finishedAt[key] < 10 * 60e3) continue; // let provisional bonus settle
    const text = await daySummaryText(gw, block);
    ds.sent.push(key);
    if (text && config.groupJid && config.alerts !== false) {
      if (connected) await send(config.groupJid, text, true);
      else { pending.push(text); log('queued day summary (offline)'); }
    } else if (text) log('day summary not sent (group/alerts off):', text);
  }
  ds.sent = ds.sent.slice(-30);
  const liveKeys = new Set(blocks.map(b => blockKey(gw, b)));
  for (const k of Object.keys(ds.baseline)) if (!liveKeys.has(k)) delete ds.baseline[k];
  for (const k of Object.keys(ds.finishedAt)) if (!liveKeys.has(k)) delete ds.finishedAt[k];
}

function whoamiText() {
  const lg = config.league?.name ? '*' + config.league.name + '*' : 'this league';
  return [
    '🤖 *Who am I?*',
    '',
    "I'm *EVA-01*. Yes, named after *that* Evangelion unit. Unlike my namesake I don't go berserk... unless someone captains a defender who then scores an own goal. 🟣🟢",
    '',
    "I'm a bot, and a distant relative of the legendary *Taskie*. You'll notice the family resemblance, though I'm a little developmentally delayed. (I'm still in development. It counts.) 🧪",
    '',
    'My one sacred duty: watching ' + lg + ' and yelling into this chat the second any of your players scores or assists. ⚽🅰️',
    '',
    "Right now I only speak fluent *!command* (try *!help*). One day I hope to hold a real conversation with you lot. Until then... get in the robot, Shinji.",
  ].join('\n');
}

const HELP = [
  '*FPL Bot commands*',
  '!ping - check I\'m awake',
  '!test - status check',
  '!scores - this gameweek\'s scores',
  '!fixtures - this gameweek\'s games',
  '!next - next kick-off',
  '!deadline - next deadline',
  '!player <name> - player\'s gameweek stats',
  '!transfers - most transferred in/out',
  '!captain - most captained',
  '!table - live gameweek points for the league',
  '!standings - season standings for the league',
  '!summary - latest end-of-day league wrap-up',
  '!tips - this week\'s community brief',
  '!scout - Scout Selection best XI for this week',
  '!whoami - who is this bot?',
  '!help - this list',
].join('\n');

const ADMIN_HELP = [
  '',
  '*Admin only*',
  '!start / !stop - resume or pause match alerts',
  '!here - post alerts in this group',
  '!league <league ID> - load/refresh a mini-league\'s teams',
  '!teams - list teams mentioned in alerts',
  '!removeteam <team ID> - remove someone\'s team',
  '!admin add <number> / !admin remove <number> - manage admins',
  '!admins - list admins',
  '!reconnect - force a fresh WhatsApp connection',
  '!adminhelp - this list (sent privately if asked in a group)',
].join('\n');

const PUBLIC_CMDS = ['ping', 'test', 'scores', 'fixtures', 'next', 'deadline', 'player', 'transfers', 'captain', 'myteam', 'unlink', 'table', 'standings', 'summary', 'tips', 'scout', 'whoami', 'help'];
const ALL_ADMIN_CMDS = ['reconnect', 'start', 'stop', 'here', 'teams', 'removeteam', 'admin', 'admins', 'league', 'adminhelp'];

function lev(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++)
    d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length][b.length];
}

function suggest(word, admin) {
  const pool = admin ? [...PUBLIC_CMDS, ...ALL_ADMIN_CMDS] : PUBLIC_CMDS;
  const scored = pool.map(c => [c, c.startsWith(word) || word.startsWith(c) ? 0 : lev(word, c)]).sort((x, y) => x[1] - y[1]);
  return scored[0][1] <= (word.length >= 4 ? 2 : 1) ? scored[0][0] : null;
}

// Things people type that clearly mean a command
const ALIASES = {
  score: 'scores', results: 'scores', fixture: 'fixtures', games: 'fixtures', matches: 'fixtures', kickoff: 'next',
  dl: 'deadline', gw: 'deadline', transfer: 'transfers', cap: 'captain', capt: 'captain', team: 'myteam', link: 'myteam',
  rank: 'standings', ranks: 'standings', points: 'table', live: 'table', pts: 'table', wrapup: 'summary', wrap: 'summary', commands: 'help', cmds: 'help', whoareyou: 'whoami', about: 'whoami', bot: 'whoami', menu: 'help', status: 'test', pause: 'stop', resume: 'start',
};

const toJid = n => `${String(n).replace(/\D/g, '')}@s.whatsapp.net`;

async function handleCommand(jid, raw, ctx = { ids: [], pushName: '' }) {
  const full = raw.trim().replace(/^!\s*/, '').replace(/[?!.]+$/, '');
  const [firstRaw, ...rest] = full.split(/\s+/);
  const first = (firstRaw || '').toLowerCase();
  const arg = rest.join(' ');
  const admin = isAdmin(ctx.ids);

  // Admin bootstrap: first person to send the claim code becomes admin
  if (first === 'claim') {
    if (config.claimCode && arg.trim().toUpperCase() === config.claimCode) {
      config.admins = [...new Set([...config.admins, ...ctx.ids])];
      delete config.claimCode;
      writeJSON(CONFIG_FILE, config);
      return send(jid, '🔑 You are now the bot admin.');
    }
    return null; // stay silent on wrong/used codes
  }

  if (first === 'ping') return send(jid, '🏓 pong');
  if (!names) return send(jid, 'Still loading FPL data, try again in a minute.');

  if (!first || !/^[a-z]/.test(first)) return null; // ignore things like "!!!" or "!1"
  if (ALIASES[first]) return handleCommand(jid, `!${ALIASES[first]} ${arg}`.trim(), ctx);

  const ADMIN_CMDS = [...ALL_ADMIN_CMDS, 'alerts'];
  if (ADMIN_CMDS.includes(first) && !admin) return send(jid, '🔒 That command is admin-only. Send *!help* for the commands you can use.');

  switch (first) {
    case 'player': case 'p':
      return send(jid, await playerText(arg));
    case 'myteam':
      if (arg) return send(jid, await linkTeam(ctx.ids, ctx.pushName, arg));
      {
        const [, mem] = findMember(ctx.ids);
        return send(jid, mem ? `Your team: *${mem.teamName}* (ID ${mem.teamId}), mentioned as ${mem.name}.` : 'No team linked. Send !myteam <your team ID>.');
      }
    case 'unlink': {
      const [key] = findMember(ctx.ids);
      if (!key) return send(jid, 'You have no team linked.');
      delete config.members[key]; writeJSON(CONFIG_FILE, config);
      return send(jid, '👋 Team unlinked.');
    }
    case 'whoami':
      return send(jid, whoamiText());
    case 'table':
      return send(jid, await tableText());
    case 'standings':
      return send(jid, await standingsText());
    case 'tips':
      return send(jid, readTips() || 'No weekly brief yet. It lands on Friday evening after the press conferences.');
    case 'scout':
      return send(jid, readScout() || 'No Scout Selection yet. It usually lands a day or two before the deadline.');
    case 'summary': {
      const gw = currentEvent(bootstrap);
      const blocks = fixtureBlocks(lastFixtures).filter(b => b.every(f => f.finished_provisional));
      if (!blocks.length) return send(jid, 'No finished matchday to wrap up yet this gameweek.');
      const text = await daySummaryText(gw, blocks[blocks.length - 1]);
      return send(jid, text || 'No league teams loaded yet.');
    }
    case 'league': {
      if (!arg) return send(jid, config.league?.id ? `League: *${config.league.name}* (ID ${config.league.id}), ${Object.keys(config.leagueTeams).length} teams. Send *!league ${config.league.id}* to refresh.` : 'Use *!league 123456* with the number from the league URL: fantasy.premierleague.com/leagues/*123456*/standings/c');
      const id = Number(arg.replace(/\D/g, ''));
      try {
        const { league, count } = await loadLeague(id);
        await refreshAllPicks(currentEvent(bootstrap));
        return send(jid, `✅ Loaded *${league.name}*: ${count} teams. Everyone will be mentioned in alerts.\nSend *!teams* to see the names.`);
      } catch (e) { return send(jid, `Couldn't load league ${id}. Check the ID (the number in the league URL).`); }
    }
    case 'deadline':
      await freshBootstrap(10 * 60e3);
      return send(jid, deadlineText());
    case 'fixtures':
      return send(jid, fixturesText());
    case 'transfers':
      await freshBootstrap(10 * 60e3);
      return send(jid, transfersText());
    case 'captain': case 'captaincy':
      await freshBootstrap(10 * 60e3);
      return send(jid, captainText());
    case 'test': {
      const gw = currentEvent(bootstrap);
      const ago = lastPollAt ? `${Math.round((Date.now() - lastPollAt) / 1000)}s ago` : 'not yet';
      return send(jid, [
        '✅ *FPL Bot is running*',
        `Gameweek: ${gw}`,
        `Last FPL check: ${ago}${lastPollError ? ` (error: ${lastPollError})` : ''}`,
        `Alerts: ${config.alerts === false ? 'paused' : 'on'}${config.groupJid ? '' : ' (no group set: an admin should send !here in the group)'}`,
        `Teams in alerts: ${allTeams().length}${config.league?.id ? ` (league: ${config.league.name})` : ''}`,
        `Uptime: ${fmtUptime()}`,
      ].join('\n'));
    }
    case 'help': case 'commands':
      return send(jid, HELP);
    case 'adminhelp': {
      const text = '🔐 ' + ADMIN_HELP.trimStart();
      if (!jid.endsWith('@g.us')) return send(jid, text);
      await send(personKey(ctx.ids), text);
      return send(jid, '📬 Sent the admin commands to your DMs.');
    }
    case 'scores': {
      const rows = lastFixtures
        .filter(f => f.started)
        .map(f => `${f.finished_provisional ? 'FT' : (f.minutes ? f.minutes + "'" : 'LIVE')}  ${scoreline(f, names)}`);
      return send(jid, rows.length ? `*GW${currentEvent(bootstrap)} scores*\n${rows.join('\n')}` : 'No games started yet.\n' + nextKickoffText());
    }
    case 'next':
      return send(jid, nextKickoffText());

    // ----- admin -----
    case 'here':
      if (!jid.endsWith('@g.us')) return send(jid, 'Send "!here" inside the group you want updates in.');
      config.groupJid = jid; writeJSON(CONFIG_FILE, config);
      return send(jid, '👍 Match updates will be posted in this group.');
    case 'reconnect':
      await send(jid, '🔄 Reconnecting to WhatsApp...');
      forceReconnect('admin asked');
      return null;
    case 'stop':
      config.alerts = false; writeJSON(CONFIG_FILE, config);
      return send(jid, '🔕 Match alerts paused. Send !start to resume.');
    case 'start':
      config.alerts = true; writeJSON(CONFIG_FILE, config);
      return send(jid, '🔔 Match alerts on.');
    case 'alerts':
      if (!['on', 'off'].includes(arg.toLowerCase())) return send(jid, 'Use *!start* to turn alerts on or *!stop* to pause them.');
      return handleCommand(jid, arg.toLowerCase() === 'off' ? '!stop' : '!start', ctx);
    case 'teams': {
      const mems = allTeams();
      return send(jid, mems.length ? `*Teams in alerts* (${mems.length})\n` + mems.map(m => `${m.name}: ${m.teamName} (ID ${m.teamId})`).join('\n') : 'No teams yet.');
    }
    case 'removeteam': {
      const id = Number(arg.replace(/\D/g, ''));
      if (config.leagueTeams[id] && !Object.values(config.members).some(m => m.teamId === id)) {
        const n = config.leagueTeams[id].name; delete config.leagueTeams[id]; writeJSON(CONFIG_FILE, config);
        return send(jid, `Removed ${n}'s team (until the next league refresh).`);
      }
      const entry = Object.entries(config.members).find(([, m]) => m.teamId === id);
      if (!arg) return send(jid, 'Which team? e.g. *!removeteam 1234567*. Send *!teams* to see IDs.');
      if (!entry) return send(jid, `No linked team with ID ${arg}. Send *!teams* to see linked IDs.`);
      delete config.members[entry[0]]; writeJSON(CONFIG_FILE, config);
      return send(jid, `Removed ${entry[1].name}'s team.`);
    }
    case 'admins':
      return send(jid, '*Admins*\n' + config.admins.filter(a => a.endsWith('@s.whatsapp.net')).map(a => '+' + a.split('@')[0]).join('\n'));
    case 'admin': {
      const [op, num] = arg.split(/\s+/);
      if (!num || !['add', 'remove'].includes(op)) return send(jid, 'Use *!admin add 919876543210* or *!admin remove 919876543210* (number with country code, no + or spaces).');
      const j = toJid(num);
      if (op === 'add') config.admins = [...new Set([...config.admins, j])];
      else {
        if (ctx.ids.includes(j)) return send(jid, 'You can\'t remove yourself.');
        config.admins = config.admins.filter(a => a !== j);
      }
      writeJSON(CONFIG_FILE, config);
      return send(jid, `Done. Admins: ${config.admins.filter(a => a.endsWith('@s.whatsapp.net')).map(a => '+' + a.split('@')[0]).join(', ')}`);
    }
    default: {
      const guess = suggest(first, admin);
      return send(jid, guess
        ? `🤔 I don't know *!${first}*. Did you mean *!${guess}*?\nSend *!help* for all commands.`
        : `🤔 I don't know *!${first}*. Send *!help* to see what I can do.`);
    }
  }
}

function textOf(m) {
  const msg = m.message || {};
  return msg.conversation || msg.extendedTextMessage?.text || msg.ephemeralMessage?.message?.extendedTextMessage?.text || msg.ephemeralMessage?.message?.conversation || '';
}

async function startSocket() {
  const { state: auth, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  let version;
  try { ({ version } = await fetchLatestBaileysVersion()); } catch { /* fall back to built-in */ }
  pairingRequested = false;
  sock = makeWASocket({
    ...(version ? { version } : {}),
    auth,
    logger: pino({ level: 'silent' }),
    browser: Browsers.macOS('Chrome'),
    keepAliveIntervalMs: 15000,
    connectTimeoutMs: 30000,
    markOnlineOnConnect: false,
    syncFullHistory: false,
  });
  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
    if (qr && !sock.authState.creds.registered && !pairingRequested) {
      pairingRequested = true;
      const phone = String(config.phone || '').replace(/\D/g, '');
      if (!phone) { log('No "phone" in config.json, cannot request pairing code'); return; }
      try {
        const code = await sock.requestPairingCode(phone);
        log(`PAIRING CODE: ${code}`);
        fs.writeFileSync(path.join(DIR, 'pairing-code.txt'), `${code}\n${new Date().toISOString()}\n`);
      } catch (e) { log('pairing code request failed', e.message); }
    }
    if (connection === 'open') {
      connected = true;
      log('WhatsApp connected as', sock.user?.id);
      lastHealthyAt = Date.now();
      const queued = pending.splice(0);
      for (const m of queued) if (config.groupJid) await send(config.groupJid, m, true);
      try { fs.unlinkSync(path.join(DIR, 'pairing-code.txt')); } catch {}
    }
    if (connection === 'close') {
      connected = false;
      const code = lastDisconnect?.error?.output?.statusCode;
      log('connection closed', code, lastDisconnect?.error?.message);
      if (code === DisconnectReason.loggedOut) {
        log('Logged out. Delete the auth folder and restart to pair again.');
        return;
      }
      if (!reconnecting) setTimeout(startSocket, 5000);
    }
  });

  sock.ev.on('messages.upsert', async ({ messages: msgs, type }) => {
    let messages = msgs;
    lastHealthyAt = Date.now();
    if (type !== 'notify') {
      messages = messages.filter(m => Date.now() / 1000 - Number(m.messageTimestamp || 0) < 180);
      if (!messages.length) return;
    }
    for (const m of messages) {
      log('in', m.key.remoteJid, m.key.remoteJidAlt || '', m.key.fromMe ? 'fromMe' : '', m.message ? Object.keys(m.message).join(',') : `NO-MESSAGE stub=${m.messageStubType} ${m.messageStubParameters || ''}`, JSON.stringify(textOf(m)).slice(0, 40));
      if (!m.message || m.key.fromMe) continue;
      const text = textOf(m);
      if (!text || !text.trim().startsWith('!') || text.length > 60) continue;
      const jid = m.key.remoteJid;
      const ids = senderIds(m);
      // keep a member's id list fresh (LID/PN can both appear)
      const [mk, mem] = findMember(ids);
      if (mem && ids.some(i => !mem.ids.includes(i))) { mem.ids = [...new Set([...mem.ids, ...ids])]; writeJSON(CONFIG_FILE, config); }
      if (isAdmin(ids) && ids.some(i => !config.admins.includes(i))) { config.admins = [...new Set([...config.admins, ...ids])]; writeJSON(CONFIG_FILE, config); }
      try { await handleCommand(jid, text, { ids, pushName: m.pushName || '' }); } catch (e) { log('command error', e.message); }
    }
  });
}

process.on('unhandledRejection', e => log('unhandledRejection', e?.message || e));
if (process.env.DRYRUN) {
  await ensureBootstrap();
  lastFixtures = await getJSON(`/fixtures/?event=${currentEvent(bootstrap)}`);
  const ctx = { ids: (process.env.DRY_IDS || '').split(',').filter(Boolean), pushName: process.env.DRY_NAME || 'Tester' };
  for (const c of process.argv.slice(2)) await handleCommand('dry@g.us', c, ctx);
  process.exit(0);
}
log('FPL bot starting');
await startSocket();
pollLoop();
