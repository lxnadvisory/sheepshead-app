// Guess the picker from what the camera sees before the first card is played:
// the picker reaches in and takes the blind, then lays 2 cards face down.
// Evidence, strongest first:
//  - face-down cards (model class 'BACK') leaving the middle while one seat's
//    hand is there: that seat took the blind
//  - 2 face-down cards appearing next to one seat's hand: the bury
//  - plain reaches into the middle by one seat (hand tracking only)
// Always a suggestion: the page shows it with a one-tap fix.

const REACH_GAP_MS = 1200

export function createPickerWatcher() {
  let reaches = [], blind = {}, bury = {}, lastBacks = 0, lastReachAt = {}

  return {
    reset() { reaches = []; blind = {}; bury = {}; lastBacks = 0; lastReachAt = {} },

    /** A tracked hand is in the middle and looks like it belongs to `seat`. */
    reach(seat, t) {
      if (!seat) return
      if (t - (lastReachAt[seat] ?? -Infinity) > REACH_GAP_MS) reaches.push({ seat, t })
      lastReachAt[seat] = t
    },

    /** Face-down cards in the middle this frame, and whose hand is nearest. */
    backs(count, nearSeat) {
      if (nearSeat && lastBacks >= 2 && count < 2) blind[nearSeat] = (blind[nearSeat] ?? 0) + 1
      if (nearSeat && lastBacks < 2 && count >= 2 && Object.keys(blind).length) bury[nearSeat] = (bury[nearSeat] ?? 0) + 1
      lastBacks = count
    },

    /**
     * order: the 5 dealt in (order[0] leads). dealer: who dealt (may be one of
     * the 5). Returns { pid, strong } or null.
     */
    guess({ order, dealer }) {
      const score = {}
      const add = (p, w) => { if (order.includes(p)) score[p] = (score[p] ?? 0) + w }
      const rs = [...reaches]
      // The last reach by the leader is probably the opening lead, not the blind
      if (rs.length && rs[rs.length - 1].seat === order[0]) rs.pop()
      for (const r of rs) add(r.seat, r.seat === dealer ? 0.3 : 1)   // the dealer reaches in to deal
      for (const [p, n] of Object.entries(blind)) add(p, 5 * n)
      for (const [p, n] of Object.entries(bury)) add(p, 3 * n)
      const ranked = Object.entries(score).sort((a, b) => b[1] - a[1])
      if (!ranked.length || ranked[0][1] < 1) return null
      const [pid, top] = ranked[0], second = ranked[1]?.[1] ?? 0
      return { pid, strong: Boolean(blind[pid] || bury[pid]) && top >= 2 * second }
    },
  }
}
