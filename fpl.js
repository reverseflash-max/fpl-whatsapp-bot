// Pure FPL logic: fetch helpers, snapshotting fixtures, diffing into alert messages.
const BASE = 'https://fantasy.premierleague.com/api';
const HEADERS = { 'User-Agent': 'Mozilla/5.0 (fpl-whatsapp-bot)' };

export async function getJSON(path) {
  const res = await fetch(BASE + path, { headers: HEADERS });
  if (!res.ok) throw new Error(`FPL ${path} -> HTTP ${res.status}`);
  return res.json();
}

// Stats we alert on. key -> label/emoji
export const TRACKED = {
  goals_scored: { emoji: '⚽', label: 'GOAL' },
  assists: { emoji: '🅰️', label: 'Assist' },
  own_goals: { emoji: '🙈', label: 'Own goal' },
  penalties_missed: { emoji: '❌', label: 'Penalty missed' },
  penalties_saved: { emoji: '🧤', label: 'Penalty saved' },
  red_cards: { emoji: '🟥', label: 'Red card' },
};

// Turn a fixture into a compact snapshot: { started, ft, h, a, stats: {key: {element: value}} , bonus: {element: value} }
export function snapshot(fx) {
  const stats = {};
  for (const key of Object.keys(TRACKED)) stats[key] = {};
  const bonus = {};
  for (const s of fx.stats || []) {
    const rows = [...(s.h || []), ...(s.a || [])];
    if (s.identifier in TRACKED) for (const r of rows) stats[s.identifier][r.element] = r.value;
    if (s.identifier === 'bonus') for (const r of rows) bonus[r.element] = r.value;
  }
  return {
    started: !!fx.started,
    ft: !!fx.finished_provisional,
    h: fx.team_h_score ?? 0,
    a: fx.team_a_score ?? 0,
    stats,
    bonus,
  };
}

export function scoreline(fx, names) {
  const h = names.team(fx.team_h), a = names.team(fx.team_a);
  if (!fx.started) return `${h} v ${a}`;
  return `${h} ${fx.team_h_score ?? 0}-${fx.team_a_score ?? 0} ${a}`;
}

function minuteTag(fx) {
  return fx.minutes ? ` (${fx.minutes}')` : '';
}

// Compare previous snapshot to current fixture. Returns { messages: string[], next: snapshot, bonusPosted }
// prevState: { snap, bonusPosted } or undefined (undefined => seed silently)
export function diffFixture(prevState, fx, names, annotate = () => '') {
  const cur = snapshot(fx);
  if (!prevState) return { messages: [], next: { snap: cur, bonusPosted: cur.ft && Object.keys(cur.bonus).length > 0 } };

  const prev = prevState.snap;
  const msgs = [];
  const score = scoreline(fx, names);
  const lines = [];

  if (!prev.started && cur.started) msgs.push(`🟢 *Kick-off:* ${names.team(fx.team_h)} v ${names.team(fx.team_a)}`);

  for (const [key, meta] of Object.entries(TRACKED)) {
    const before = prev.stats?.[key] || {};
    const after = cur.stats[key];
    const ids = new Set([...Object.keys(before), ...Object.keys(after)]);
    for (const id of ids) {
      const b = before[id] || 0, a = after[id] || 0;
      if (a > b) {
        for (let i = 0; i < a - b; i++) { const n = annotate(id); lines.push(`${meta.emoji} *${meta.label}:* ${names.player(id)}${n ? `\n    ${n}` : ''}`); }
      } else if (a < b) {
        for (let i = 0; i < b - a; i++) { const n = annotate(id); lines.push(`↩️ *Removed ${meta.label.toLowerCase()}:* ${names.player(id)} (VAR/correction)${n ? `\n    ${n}` : ''}`); }
      }
    }
  }
  // Order: goals first so assists read under them
  if (lines.length) msgs.push(`${lines.join('\n')}\n${score}${minuteTag(fx)}`);

  let bonusPosted = prevState.bonusPosted;
  if (!prev.ft && cur.ft) msgs.push(`🏁 *Full time:* ${score}`);
  if (cur.ft && !bonusPosted && Object.keys(cur.bonus).length) {
    const rows = Object.entries(cur.bonus).sort((x, y) => y[1] - x[1]).map(([id, v]) => `${v} - ${names.player(id)}`);
    msgs.push(`⭐ *Bonus (provisional)* ${score}\n${rows.join('\n')}`);
    bonusPosted = true;
  }
  return { messages: msgs, next: { snap: cur, bonusPosted } };
}

export function makeNames(bootstrap) {
  const teams = new Map(bootstrap.teams.map(t => [t.id, t.short_name]));
  const players = new Map(bootstrap.elements.map(e => [e.id, { name: e.web_name, team: e.team }]));
  return {
    team: id => teams.get(Number(id)) || `T${id}`,
    player: id => {
      const p = players.get(Number(id));
      return p ? `${p.name} (${teams.get(p.team) || '?'})` : `Player ${id}`;
    },
  };
}

export function currentEvent(bootstrap) {
  const ev = bootstrap.events.find(e => e.is_current) || bootstrap.events.find(e => e.is_next);
  return ev ? ev.id : null;
}
