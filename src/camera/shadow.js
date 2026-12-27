// Camera "shadow mode": follow a REAL night read-only (players, dealer, hand
// number, doublers) and keep the camera's own read of each hand in cam_hands,
// so it can be compared against what was logged with + Log Hand.
import { supabase } from '../supabase.js'
import { getHandsBySession } from '../db.js'
import { getSitOuts } from '../utils/dealer.js'
import { dealtCount, pendingDoublers } from '../utils/hands.js'

const nameOf = r => [r.first_name, r.last_name?.[0]].filter(Boolean).join(' ')

/** Real nights marked active right now (newest first). */
export async function activeRealNights() {
  if (!supabase) return []
  const { data, error } = await supabase.from('sessions').select('id, date, seat_order, dealer_pid, left_players, status, created_at')
    .eq('status', 'active').order('created_at', { ascending: false }).limit(4)
  if (error || !data) return []
  const ids = [...new Set(data.flatMap(s => s.seat_order ?? []))]
  const { data: ppl } = ids.length ? await supabase.from('players_public').select('id, first_name, last_name').in('id', ids) : { data: [] }
  const names = Object.fromEntries((ppl ?? []).map(r => [r.id, nameOf(r)]))
  return data.map(s => ({ ...s, names }))
}

/** What the camera needs to score the next hand of a real night. */
export async function realGameLink(night) {
  const seats = night.seat_order ?? []
  const left = night.left_players ?? []
  const { hands } = await getHandsBySession(night.id, seats)
  const { data: s } = await supabase.from('sessions').select('dealer_pid, left_players, seat_order, status').eq('id', night.id).single()
  const seatOrder = s?.seat_order ?? seats
  const leftNow = s?.left_players ?? left
  const active = seatOrder.filter(p => !leftNow.includes(p))
  let di = seatOrder.indexOf(s?.dealer_pid ?? night.dealer_pid)
  if (di < 0) di = 0
  const sitOuts = getSitOuts(seatOrder, leftNow, di)
  const dealer = seatOrder[di]
  const ai = active.indexOf(dealer)
  const order = active.map((_, i) => active[(ai + 1 + i) % active.length]).filter(p => !sitOuts.includes(p))
  const players = [...order, ...sitOuts]
  return {
    shadow: true, sessionId: night.id, date: night.date, ended: s?.status !== 'active',
    order, players, dealer, dealerPid: sitOuts.length ? dealer : null, sitOuts,
    handNumber: dealtCount(hands) + 1,
    doublerCount: Math.min(4, pendingDoublers(hands)),   // last-round ×2 isn't stored on the night; add it by hand
    names: night.names, at: Date.now(),
  }
}

/** Save the camera's read of one hand. */
export async function saveCamHand(row) {
  if (!supabase) return { error: { message: 'Not connected' } }
  return supabase.from('cam_hands').insert(row)
}

/** Real hands and camera hands for one night, matched by hand number. */
export async function loadComparison(sessionId) {
  const { data: s } = await supabase.from('sessions').select('id, date, seat_order').eq('id', sessionId).single()
  const seats = s?.seat_order ?? []
  const { hands } = await getHandsBySession(sessionId, seats)
  const { data: cams } = await supabase.from('cam_hands').select('*').eq('session_id', sessionId).order('created_at')
  const { data: ppl } = seats.length ? await supabase.from('players_public').select('id, first_name, last_name').in('id', seats) : { data: [] }
  return { session: s, real: hands, cam: cams ?? [], names: Object.fromEntries((ppl ?? []).map(r => [r.id, nameOf(r)])) }
}

/** Nights that have camera reads. */
export async function nightsWithCamHands() {
  const { data } = await supabase.from('cam_hands').select('session_id, created_at').not('session_id', 'is', null).order('created_at', { ascending: false }).limit(500)
  const ids = [...new Set((data ?? []).map(r => r.session_id))]
  if (!ids.length) return []
  const { data: ss } = await supabase.from('sessions').select('id, date').in('id', ids)
  return ids.map(id => ({ id, date: ss?.find(x => x.id === id)?.date ?? '', count: data.filter(r => r.session_id === id).length }))
}
