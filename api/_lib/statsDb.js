// Everything The Mench may look up about results. The players' names, sessions
// and hands are copied into a throwaway in-memory SQLite database and the
// assistant writes its own SELECTs against that copy. The real database is never
// queried with assistant-written SQL, and phones, emails, links, debts, texts and
// invites are never copied in, so they can't be reached from here.
import { DatabaseSync } from 'node:sqlite'
import { computeAnalytics, normalize, positionsForHand } from '../../src/lib/analytics.js'

const MAX_ROWS = 100
const MAX_CHARS = 12000
const MAX_MS = 5000

async function selectAll(db, table, cols = '*') {
  const rows = []
  for (let from = 0; ; from += 1000) {
    const { data, error } = await db.from(table).select(cols).order('id').range(from, from + 999)
    if (error) throw error
    rows.push(...(data || []))
    if (!data || data.length < 1000) return rows
  }
}

export async function loadRows(db) {
  const [players, sessions, hands] = await Promise.all([
    selectAll(db, 'players_public', 'id,first_name,last_name'), selectAll(db, 'sessions'), selectAll(db, 'hands')])
  return { players, sessions, hands }
}

/** pid -> "First Last". Two people with the same full name get a number so they never merge. */
export function fullNames(players) {
  const out = {}, seen = {}
  for (const p of players) {
    const n = [p.first_name, p.last_name].map(s => s?.trim()).filter(Boolean).join(' ') || 'Unnamed'
    seen[n] = (seen[n] ?? 0) + 1
    out[p.id] = seen[n] > 1 ? `${n} (${seen[n]})` : n
  }
  return out
}

// ── The copy the assistant can query ──────────────────────────────────────────

export const SCHEMA = `
players(player, first_name)  -- everyone on the roster, including people who have never played
hands(hand_id, seq, night, year, month, weekday, table_no, hand_no, type, picker, partner, loner, result, picker_won, points, mult, doublers, cracked, recracked, black_blitz, red_blitz, dealer, smith_rule, offender)
  -- one row per hand. seq = order all-time. night = 'YYYY-MM-DD', year = integer, month = 1-12, weekday = 'Thu'. table_no = 1, 2... when several tables ran that night.
  -- type: 'normal' | 'leaster' | 'pass' (all passed, re-dealt) | 'fup' (F-Up penalty). Use type='normal' for picking, partner, crack and blitz questions.
  -- result (picker side): 'SHED_CLEAN','HIGH_WIN','WIN' = picker won; 'BUMPED','NO_SCHNEIDER','NO_TRICKS' = picker lost. points = picker side card points.
  -- mult = total money multiplier. dealer is null when not recorded. A leaster's winner is the player with net > 0.
results(hand_id, seq, night, year, month, weekday, table_no, hand_no, type, player, role, played, loner, net, won, lost, cracked, recracked, black_blitz, red_blitz, seat, picker_won, mult)
  -- one row per player per hand. Count anything per player from here, not from hands (a few early hands have seating gaps), so it matches the app.
  -- loner = 1 when the picker went alone (a player's loners: role='picker' and loner=1). net = dollars won (+) or lost (-) on that hand; sum(net) is always the player's money.
  -- role: 'picker','partner','defender','sat_out' for normal hands; 'leaster','pass','fup' otherwise.
  -- played = 1 only for normal hands they were in: use sum(played) for hands played. won/lost = net above/below 0 (a win or loss for that player's side).
  -- cracked / recracked / black_blitz / red_blitz = this player did it. seat = picking position 1 (first to pick) to 5 (last), null when the dealer wasn't recorded.
night_results(night, year, month, weekday, player, net, hands, place, won_night)
  -- one row per player per night. place = finish by money (ties share). won_night = 1 for the top finisher(s).`

const bit = v => (v ? 1 : 0)
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
function dateParts(night) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(night)) return { year: null, month: null, weekday: null }
  const [y, m, d] = night.split('-').map(Number)
  return { year: y, month: m, weekday: WEEKDAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()] }
}

export function buildStatsDb(rows) {
  const name = fullNames(rows.players)
  const who = pid => (pid ? name[pid] ?? 'Unknown player' : null)
  const { hands } = normalize(rows)
  const a = computeAnalytics(rows)
  const raw = new Map(rows.hands.map(h => [h.id, h]))
  const db = new DatabaseSync(':memory:')
  const table = (t, cols) => {
    db.exec(`create table ${t} (${cols.join(', ')})`)
    const st = db.prepare(`insert into ${t} values (${cols.map(() => '?').join(', ')})`)
    return o => st.run(...cols.map(c => { const v = o[c.split(' ')[0]]; return v === undefined ? null : v }))
  }
  db.exec('begin')
  const addPlayer = table('players', ['player text', 'first_name text'])
  for (const p of rows.players) addPlayer({ player: name[p.id], first_name: p.first_name })

  const when = ['hand_id integer', 'seq integer', 'night text', 'year integer', 'month integer', 'weekday text', 'table_no integer', 'hand_no integer', 'type text']
  const addHand = table('hands', [...when, 'picker text', 'partner text', 'loner integer', 'result text', 'picker_won integer', 'points real', 'mult real', 'doublers integer',
    'cracked integer', 'recracked integer', 'black_blitz integer', 'red_blitz integer', 'dealer text', 'smith_rule integer', 'offender text'])
  const addResult = table('results', [...when, 'player text', 'role text', 'played integer', 'loner integer', 'net real', 'won integer', 'lost integer',
    'cracked integer', 'recracked integer', 'black_blitz integer', 'red_blitz integer', 'seat integer', 'picker_won integer', 'mult real'])
  const tables = {}
  hands.forEach((h, i) => {
    const ids = (tables[h.night] ??= [])
    if (!ids.includes(h.sessionId)) ids.push(h.sessionId)
    const type = h.isFup ? 'fup' : h.isLeaster ? 'leaster' : h.isPass ? 'pass' : 'normal'
    const normal = type === 'normal'
    const base = { hand_id: i + 1, seq: i + 1, night: h.night, ...dateParts(h.night), table_no: ids.indexOf(h.sessionId) + 1, hand_no: h.dnum, type }
    const blitz = Object.values(h.blitzColors)
    addHand({ ...base, picker: normal ? who(h.picker) : null, partner: normal ? who(h.partner) : null, loner: bit(normal && h.isLoner),
      result: normal ? h.tier : null, picker_won: normal ? bit(h.pickerWon) : null, points: normal ? h.points : null, mult: h.mult,
      doublers: raw.get(h.id)?.doubler_count, cracked: bit(h.crackers.length), recracked: bit(h.recrackers.length),
      black_blitz: bit(blitz.some(b => b.black)), red_blitz: bit(blitz.some(b => b.red)), dealer: who(h.dealtBy),
      smith_rule: bit(raw.get(h.id)?.smith_rule), offender: who(h.offender) })
    const seat = normal ? positionsForHand(h, h.seatOrder) : null
    for (const s of h.seats) {
      const role = !normal ? type : s.role === 'out' ? 'sat_out' : s.role === 'opp' ? 'defender' : s.role
      const played = normal && role !== 'sat_out'
      addResult({ ...base, player: who(s.pid), role, played: bit(played), loner: bit(normal && h.isLoner), net: s.delta, won: bit(s.delta > 0), lost: bit(s.delta < 0),
        cracked: bit(played && h.crackers.includes(s.pid)), recracked: bit(played && h.recrackers.includes(s.pid)),
        black_blitz: bit(played && h.blitzColors[s.pid]?.black), red_blitz: bit(played && h.blitzColors[s.pid]?.red),
        seat: seat?.[s.pid], picker_won: normal ? bit(h.pickerWon) : null, mult: h.mult })
    }
  })
  const addNight = table('night_results', ['night text', 'year integer', 'month integer', 'weekday text', 'player text', 'net real', 'hands integer', 'place integer', 'won_night integer'])
  for (const n of a.nightResults) {
    for (const r of n.players) addNight({ night: n.night, ...dateParts(n.night), player: who(r.pid), net: r.net, hands: r.hands, place: r.rank, won_night: bit(r.rank === 1) })
  }
  db.exec('commit')
  db.exec('pragma query_only = on')
  return db
}

/** Run one assistant-written SELECT against the copy. */
export function queryStats(sdb, sql) {
  const q = String(sql ?? '').trim().replace(/;\s*$/, '')
  if (!/^(select|with)\b/i.test(q)) throw new Error('Only a single SELECT (or WITH ... SELECT) is allowed.')
  if (/\brecursive\b/i.test(q)) throw new Error('Recursive queries are not allowed.')
  if (q.includes(';')) throw new Error('One statement at a time, without semicolons.')
  const rows = [], stop = Date.now() + MAX_MS
  let more = false
  for (const r of sdb.prepare(q).iterate()) {
    if (rows.length >= MAX_ROWS) { more = true; break }
    if (Date.now() > stop) throw new Error('That query is too slow. Make it simpler.')
    rows.push(Object.fromEntries(Object.entries(r).map(([k, v]) => [k, typeof v === 'number' ? Math.round(v * 1000) / 1000 : v])))
  }
  let out = JSON.stringify({ rows, ...(more ? { note: `Only the first ${MAX_ROWS} rows are shown. Narrow or aggregate the query.` } : {}) })
  if (out.length > MAX_CHARS) out = out.slice(0, MAX_CHARS) + '... (cut off: select fewer rows or columns)'
  return out
}

// ── The app's own numbers (same math and minimums as the Analytics page) ──────

const pct = r => (r?.pct != null ? `${Math.round(r.pct * 100)}% (${r.num} of ${r.den})${r.ok ? '' : ' small sample'}` : null)
const cents = n => (n == null ? null : Math.round(n * 100) / 100)

/** period: 'all' | 'last' | 'YYYY' | 'YYYY-MM' | 'YYYY-MM-DD' */
export function appStats(rows, { period = 'all', player } = {}) {
  const name = fullNames(rows.players)
  const norm = normalize(rows)
  const nights = [...new Set(norm.hands.map(h => h.night))].sort()
  let use = rows, scope = period || 'all', label = 'all time'
  if (/^\d{4}(-\d{2})?$/.test(scope)) {
    const ids = new Set(norm.hands.filter(h => h.night.startsWith(scope)).map(h => h.sessionId))
    label = scope; scope = 'all'
    if (!ids.size) return { period: label, note: `No games recorded in ${label}.`, first_night: nights[0], last_night: nights.at(-1) }
    use = { ...rows, sessions: rows.sessions.filter(s => ids.has(s.id)), hands: rows.hands.filter(h => ids.has(h.session_id)) }
  } else if (scope !== 'all' && scope !== 'last' && !nights.includes(scope)) {
    return { period: scope, note: 'No game recorded that night.', nights_with_games: nights }
  }
  const a = computeAnalytics(use, { scope })
  if (a.single) label = `night of ${a.night}`
  const n = pid => name[pid] ?? 'Unknown player'
  const hand = r => r && { player: n(r.pid), amount: r.delta, night: r.night, hand_no: r.num, mult: r.mult }
  const streak = r => r && { player: n(r.pid), hands_in_a_row: r.len, from: r.from, to: r.to, tied_with: r.tied.map(n) }
  const duo = d => d && { players: [n(d.a), n(d.b)], hands: d.hands, wins: d.wins }
  const out = {
    period: label, nights: a.kpis.nights, hands: a.kpis.hands, first_night: a.nights[0], last_night: a.nights.at(-1),
    picker_wins: pct(a.kpis.pickerWin), hands_cracked: pct(a.kpis.crackRate), average_multiplier: cents(a.kpis.avgMult),
    leaderboard: a.ranking.map(pid => { const p = a.players[pid]; return { place: p.rank, player: n(pid), net: p.net, hands: p.hands, nights: p.nights, nights_won: p.nightsWon } }),
    records: { biggest_win_one_hand: hand(a.records.biggestHand), biggest_loss_one_hand: hand(a.records.worstHand),
      best_night: a.records.bestNight && { player: n(a.records.bestNight.pid), net: a.records.bestNight.net, night: a.records.bestNight.night },
      worst_night: a.records.worstNight && { player: n(a.records.worstNight.pid), net: a.records.worstNight.net, night: a.records.worstNight.night },
      longest_win_streak: streak(a.records.hotStreak), longest_losing_streak: streak(a.records.coldStreak),
      best_duo: duo(a.chemistry.bestDuo), worst_duo: duo(a.chemistry.worstDuo) },
    awards: a.awards.map(w => ({ award: w.title, winners: w.winners.map(n), why: w.reason })),
  }
  if (player) {
    const q = String(player).trim().toLowerCase()
    const all = Object.keys(name)
    const hits = all.filter(id => name[id].toLowerCase() === q)
    const found = hits.length ? hits : all.filter(id => name[id].toLowerCase().includes(q))
    const p = found.length === 1 ? a.players[found[0]] : null
    if (found.length > 1) out.player = `More than one match: ${found.map(n).join(', ')}. Call again with the full name.`
    else if (!found.length) out.player = `Nobody named "${player}" on the roster.`
    else if (!p) out.player = `${n(found[0])} has no hands in this period.`
    else {
      const s = a.seats.players[p.pid], b = a.blitz.players[p.pid]
      const blitz = x => x && { count: x.count, wins: x.wins, losses: x.losses, net: x.net }
      out.player = {
        player: n(p.pid), place: p.rank, net: p.net, hands: p.hands, nights: p.nights, nights_won: p.nightsWon, per_hand: cents(p.perHandRaw),
        picks: p.picks, pick_rate: pct(p.pickRate), group_pick_rate: Math.round((a.groupPickRate ?? 0) * 100) + '%', wins_as_picker: pct(p.pickWin), net_as_picker: p.pickNet,
        average_points_as_picker: cents(p.avgPoints), loners: p.loners, loner_wins: p.lonerWins, net_on_loners: p.lonerNet, schneidered_as_picker: p.schneidered,
        times_partner: p.asPartner.times, wins_as_partner: pct(p.partnerWin), net_as_partner: p.asPartner.net, beat_the_picker_on_defense: pct(p.defense),
        cracks: p.cracks, crack_wins: pct(p.crackWin), net_on_cracks: p.crackNet, recracks: p.recracks, f_ups: p.fups,
        black_blitz: blitz(b?.black), red_blitz: blitz(b?.red), best_seat: s?.best, worst_seat: s?.worst,
        longest_win_streak: p.hot, longest_losing_streak: p.cold, current_streak: p.current,
        best_hand: hand(p.bestHand && { ...p.bestHand, pid: p.pid }), worst_hand: hand(p.worstHand && { ...p.worstHand, pid: p.pid }),
        best_partner: p.bestPartner && { player: n(p.bestPartner.pid), hands: p.bestPartner.hands, wins: p.bestPartner.wins },
        nemesis: p.nemesis && { player: n(p.nemesis.pid), times_beat_them_as_picker: p.nemesis.count },
      }
    }
  }
  return out
}
