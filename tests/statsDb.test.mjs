// Checks that the copy The Mench queries matches the Analytics page.
//   node tests/statsDb.test.mjs [folder with players_public.json, sessions.json, hands.json]
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { appStats, buildStatsDb, fullNames, queryStats } from '../api/_lib/statsDb.js'
import { computeAnalytics } from '../src/lib/analytics.js'

const ids = ['a', 'b', 'c', 'd', 'e']
const hand = (n, o) => ({ id: `h${n}`, session_id: o.s ?? 's1', hand_number: n, picker_name: 'a', partner_name: 'b', is_alone: false, points: 70, tier: 'Win', mult: 1,
  seat_deltas: [2, 1, -1, -1, -1], seat_roles: ['picker', 'partner', 'opp', 'opp', 'opp'], cracked_by: '', recracked_by: '', blitzes: {}, dealt_by: 'e', ...o })
const sample = {
  players: ['Al Smith', 'Bo Smith', 'Cy', 'Di', 'Ed'].map((n, i) => ({ id: ids[i], first_name: n.split(' ')[0], last_name: n.split(' ')[1] ?? '', phone: '555' })),
  sessions: [{ id: 's1', seat_order: ids, created_at: '2026-12-11T01:00:00Z' }, { id: 's2', seat_order: ids, created_at: '2027-01-08T01:30:00Z' }],
  hands: [hand(1, {}), hand(2, { points: 40, tier: 'Bumped', mult: 2, seat_deltas: [-8, -4, 4, 4, 4], cracked_by: 'c', blitzes: { c: { black: true, red: false } } }),
    hand(3, { hand_type: 'FUP', offender_id: 'd', seat_deltas: [1, 1, 1, -4, 1], tier: 'FUP' }), hand(1, { id: 'x1', s: 's2' })],
}
const dir = process.argv[2]
const rows = dir ? Object.fromEntries([['players', 'players_public'], ['sessions', 'sessions'], ['hands', 'hands']].map(([k, f]) => [k, JSON.parse(fs.readFileSync(`${dir}/${f}.json`))])) : sample

const db = buildStatsDb(rows), a = computeAnalytics(rows), name = fullNames(rows.players)
const q = sql => JSON.parse(queryStats(db, sql)).rows
const got = Object.fromEntries(q(`select player, sum(net) net, sum(played) hands, sum(role='picker') picks, sum(role='picker' and picker_won) wins, sum(cracked) cracks, sum(role='picker' and loner) loners,
  count(distinct case when played then night end) nights from results group by player`).map(r => [r.player, r]))
for (const pid of a.ranking) {
  const p = a.players[pid], g = got[name[pid]]
  assert.deepEqual([g.net, g.hands, g.picks, g.wins, g.cracks, g.nights, g.loners], [p.net, p.hands, p.picks, p.pickWin.num, p.cracks, p.nights, p.loners], name[pid])
}
assert.equal(q("select count(*) n from hands where type='normal'")[0].n, a.kpis.hands)
assert.equal(q('select sum(won_night) n from night_results')[0].n, Object.values(a.players).reduce((s, p) => s + p.nightsWon, 0))
if (!dir) assert.equal(q('select sum(black_blitz) n from results')[0].n, a.blitz.table.black.count)

for (const bad of ["delete from hands", "select 1; drop table hands", "attach 'x' as y", 'pragma table_info(hands)', 'with recursive t(n) as (select 1 union all select n+1 from t) select * from t', 'select phone from players', 'select * from ss_debts'])
  assert.throws(() => queryStats(db, bad), bad)

if (!dir) {
  assert.deepEqual(appStats(rows, { period: '2027' }).leaderboard[0], { place: 1, player: 'Al Smith', net: 2, hands: 1, nights: 1, nights_won: 1 })
  assert.equal(appStats(rows, { period: '2026' }).hands, 2)
  assert.match(appStats(rows, { period: '2025' }).note, /No games/)
  assert.match(appStats(rows, { player: 'smith' }).player, /More than one/)
  assert.equal(appStats(rows, { player: 'Cy' }).player.cracks, 1)
}
console.log('ok')
