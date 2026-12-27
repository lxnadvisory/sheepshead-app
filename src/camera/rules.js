// Sheepshead rules engine for camera scoring (Shed house rules, 5 play).
// Pure functions, no React, no database. The camera feeds it cards; it works out
// who must be playing, who won each trick, and the scored hand at the end.
//
// Card ids: rank + suit, e.g. 'QC', '10D', '7H'. Suits: C S H D.

export const SUITS = ['C', 'S', 'H', 'D']
export const RANKS = ['A', '10', 'K', 'Q', 'J', '9', '8', '7']
export const DECK  = SUITS.flatMap(s => RANKS.map(r => r + s))          // 32 cards

// Highest first. 14 trump: queens, jacks, then diamonds.
export const TRUMP_ORDER = ['QC', 'QS', 'QH', 'QD', 'JC', 'JS', 'JH', 'JD', 'AD', '10D', 'KD', '9D', '8D', '7D']
const FAIL_ORDER = ['A', '10', 'K', '9', '8', '7']
const POINTS = { A: 11, '10': 10, K: 4, Q: 3, J: 2, '9': 0, '8': 0, '7': 0 }
export const JACK_CALL_ORDER = ['JD', 'JH', 'JS', 'JC']

export const rankOf = c => c.slice(0, -1)
export const suitOf = c => c.slice(-1)
export const isTrump = c => TRUMP_ORDER.includes(c)
/** 'T' for trump, otherwise the fail suit letter. */
export const effSuit = c => isTrump(c) ? 'T' : suitOf(c)
export const cardPoints = c => POINTS[rankOf(c)] ?? 0
export const sumPoints = cards => cards.reduce((n, c) => n + cardPoints(c), 0)

const SUIT_SYM = { C: '♣', S: '♠', H: '♥', D: '♦' }
export const cardLabel = c => rankOf(c) + SUIT_SYM[suitOf(c)]
export const isRed = c => suitOf(c) === 'H' || suitOf(c) === 'D'

/** Index of the winning play in a complete or partial trick. */
export function trickWinnerIndex(cards) {
  if (!cards.length) return -1
  const trumps = cards.map((c, i) => [c, i]).filter(([c]) => isTrump(c))
  if (trumps.length) {
    return trumps.reduce((best, cur) =>
      TRUMP_ORDER.indexOf(cur[0]) < TRUMP_ORDER.indexOf(best[0]) ? cur : best)[1]
  }
  const led = suitOf(cards[0])
  let best = 0
  cards.forEach((c, i) => {
    if (suitOf(c) === led && FAIL_ORDER.indexOf(rankOf(c)) < FAIL_ORDER.indexOf(rankOf(cards[best]))) best = i
  })
  return best
}

/**
 * New hand. `order` = the 5 players dealt in, clockwise, starting with the
 * player on the dealer's left (who leads the first trick).
 * The partner is assumed to be J♦. If the picker turns out to hold it (plays it,
 * or it's in the bury), they went alone or called up: settle that at the end
 * with jackQuestion() + resolveJack().
 */
export function newHand({ order, picker = null, isLoner = false, calledJack = 'JD', bury = [] }) {
  return { order, picker, isLoner, calledJack, bury, tricks: [{ leader: order[0], plays: [] }] }
}

export const currentTrick = h => h.tricks[h.tricks.length - 1]
export const seenCards = h => h.tricks.flatMap(t => t.plays.map(p => p.card))
export const isHandOver = h => h.tricks.length === 6 && currentTrick(h).plays.length === h.order.length

/** Whose turn it is, or null when the hand is over. */
export function expectedPlayer(h) {
  if (isHandOver(h)) return null
  const t = currentTrick(h)
  const start = h.order.indexOf(t.leader)
  return h.order[(start + t.plays.length) % h.order.length]
}

/** Effective suits each player has shown they're out of (failed to follow). */
export function knownVoids(h) {
  const voids = Object.fromEntries(h.order.map(p => [p, new Set()]))
  for (const t of h.tricks) {
    if (!t.plays.length) continue
    const led = effSuit(t.plays[0].card)
    t.plays.slice(1).forEach(p => { if (effSuit(p.card) !== led) voids[p.pid].add(led) })
  }
  return voids
}

/**
 * Why a card can't be the next play, or null if it can.
 * 'seen'   — already played this hand (or in the confirmed bury)
 * 'void'   — the player showed earlier they have none of that suit
 */
export function impossibleReason(h, card, pid = expectedPlayer(h)) {
  if (!DECK.includes(card)) return 'unknown'
  if (seenCards(h).includes(card) || h.bury.includes(card)) return 'seen'
  if (pid && knownVoids(h)[pid]?.has(effSuit(card))) return 'void'
  return null
}

/**
 * Re-rank what the card model thinks it saw, using the rules.
 * candidates: [{ card, conf }] (conf 0–1). Impossible cards drop out; a card
 * that breaks follow-suit is kept but pushed down (people do renege).
 */
export function correctRead(h, candidates, pid = expectedPlayer(h)) {
  const t = currentTrick(h)
  const led = t.plays.length ? effSuit(t.plays[0].card) : null
  return candidates
    .map(c => {
      const why = impossibleReason(h, c.card, pid)
      let score = c.conf
      if (why === 'seen' || why === 'unknown') score = 0
      if (why === 'void') score *= 0.05
      // Not following suit is legal only when void; we can't see the hand, so just shade it
      if (led && effSuit(c.card) !== led) score *= 0.6
      return { ...c, score, why }
    })
    .filter(c => c.score > 0)
    .sort((a, b) => b.score - a.score)
}

/** Add a play. Returns a new hand state. Throws if the card is already out. */
export function playCard(h, card, pid = expectedPlayer(h)) {
  if (!pid) throw new Error('Hand is over')
  if (seenCards(h).includes(card)) throw new Error(`${cardLabel(card)} was already played`)
  const tricks = h.tricks.map(t => ({ ...t, plays: [...t.plays] }))
  const t = tricks[tricks.length - 1]
  t.plays.push({ pid, card })
  if (t.plays.length === h.order.length) {
    t.winner = t.plays[trickWinnerIndex(t.plays.map(p => p.card))].pid
    if (tricks.length < 6) tricks.push({ leader: t.winner, plays: [] })
  }
  return { ...h, tricks }
}

/** Remove the last play (fix a misread). */
export function undoPlay(h) {
  const tricks = h.tricks.map(t => ({ ...t, plays: [...t.plays] }))
  let t = tricks[tricks.length - 1]
  if (!t.plays.length && tricks.length > 1) { tricks.pop(); t = tricks[tricks.length - 1] }
  if (!t.plays.length) return h
  t.plays.pop(); delete t.winner
  return { ...h, tricks }
}

/** The partner, once the called jack has been played by someone else. */
export function partnerOf(h) {
  if (!h.picker || h.isLoner) return null
  for (const t of h.tricks) for (const p of t.plays) {
    if (p.card === h.calledJack) return p.pid === h.picker ? null : p.pid
  }
  return null
}

/** The 2 cards never played: once all 30 are out, that's the bury. */
export function inferredBury(h) {
  const seen = new Set(seenCards(h))
  return seen.size === 30 ? DECK.filter(c => !seen.has(c)) : null
}

/**
 * Scored-hand fields in the same shape the Log Hand form uses, ready for
 * calculateHandScores. Call when the hand is over and the bury is confirmed.
 */
export function handResult(h) {
  if (!h.picker) throw new Error('No picker set')
  const partner = partnerOf(h)
  // Called jack never showed (in the blind/bury) or picker went alone → loner
  const isLoner = h.isLoner || !partner
  const side = new Set([h.picker, partner].filter(Boolean))
  const done = h.tricks.filter(t => t.winner)
  const sideTricks = done.filter(t => side.has(t.winner))
  const bury = h.bury.length === 2 ? h.bury : (inferredBury(h) ?? [])
  const pickerPoints = sumPoints(sideTricks.flatMap(t => t.plays.map(p => p.card))) + sumPoints(bury)
  const pickerNoTricks = sideTricks.length === 0
  const shedClean = done.length === 6 && sideTricks.length === 6
  const pickerOwnTricks = done.filter(t => t.winner === h.picker).length
  return {
    picker: h.picker,
    partner: isLoner ? null : partner,
    isLoner,
    pickerPoints: pickerNoTricks ? 0 : pickerPoints,
    shedClean,
    pickerNoTricks,
    smith: !isLoner && pickerOwnTricks === 0,
    doublerCount: 0, crackers: [], recrackers: [], blitzes: {},
    camera: { calledJack: h.calledJack, bury, tricks: h.tricks.map(t => ({ leader: t.leader, winner: t.winner, plays: t.plays })) },
  }
}

/** Lowest jack the picker doesn't hold (they tap what they hold), per house order. */
export function jackToCall(pickerJacks = []) {
  return JACK_CALL_ORDER.find(j => !pickerJacks.includes(j)) ?? null   // null = all four: forced loner
}

/** Who played a given card this hand, or null. */
export function playedBy(h, card) {
  for (const t of h.tricks) for (const p of t.plays) if (p.card === card) return p.pid
  return null
}

/**
 * At the end of a hand where the picker held J♦ (played it, or buried it),
 * we need to ask: alone, or called up? Returns null when there's nothing to ask.
 * options: the jacks they could have called, each with who played it.
 */
export function jackQuestion(h, bury = h.bury) {
  if (!h.picker || h.isLoner || h.calledJack !== 'JD') return null
  const by = playedBy(h, 'JD')
  const why = by === h.picker ? 'played' : bury.includes('JD') ? 'buried' : null
  if (!why) return null
  const options = JACK_CALL_ORDER.slice(1)
    .filter(j => playedBy(h, j) !== h.picker)
    .map(j => ({ jack: j, by: playedBy(h, j), buried: bury.includes(j) }))
  return { why, options }
}

/** Apply the answer: 'alone' or the called-up jack ('JH', 'JS', 'JC'). */
export function resolveJack(h, answer) {
  return answer === 'alone' ? { ...h, isLoner: true } : { ...h, calledJack: answer }
}

/**
 * House rule (Jake, Dec 26): J♦ in the bury = going alone. If the picker played
 * J♦, the partner is whoever played J♥; if the picker held that too, J♠; then
 * J♣. Picker held all four = alone. A jack in the bury was the picker's, so it
 * counts as held. Returns 'alone' | 'JH' | 'JS' | 'JC', or null if J♦ was
 * played by someone else (they're the partner) or not yet played.
 */
export function autoJack(h, bury = h.bury) {
  const q = jackQuestion(h, bury)
  if (!q) return null
  if (q.why === 'buried') return 'alone'
  for (const j of JACK_CALL_ORDER.slice(1)) {
    const by = playedBy(h, j)
    if (by && by !== h.picker) return j
  }
  return 'alone'
}
