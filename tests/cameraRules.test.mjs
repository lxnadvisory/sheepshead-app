// node tests/cameraRules.test.mjs
import assert from 'node:assert/strict'
import {
  DECK, trickWinnerIndex, newHand, playCard, expectedPlayer, correctRead, impossibleReason,
  partnerOf, inferredBury, jackQuestion, resolveJack, autoJack, handResult, isHandOver, jackToCall, sumPoints, undoPlay,
} from '../src/camera/rules.js'
import { calculateHandScores, verifyConservation } from '../src/utils/scoring.js'

let n = 0
const test = (name, fn) => { fn(); n++; console.log('ok -', name) }

test('deck is 32 cards, 120 points', () => {
  assert.equal(DECK.length, 32)
  assert.equal(sumPoints(DECK), 120)
})

test('trick winner: trump beats fail, queens over jacks over diamonds', () => {
  assert.equal(trickWinnerIndex(['AC', '10C', '7D', 'KC', '9C']), 2)
  assert.equal(trickWinnerIndex(['JD', 'QD', 'AD', 'JC', '7D']), 1)
  assert.equal(trickWinnerIndex(['KH', 'AS', '10H', '7H', 'AC']), 2)   // off-suit ace loses
  assert.equal(trickWinnerIndex(['QC', 'QS']), 0)
})

const order = ['a', 'b', 'c', 'd', 'e']

test('play order follows the trick winner', () => {
  let h = newHand({ order, picker: 'c' })
  assert.equal(expectedPlayer(h), 'a')
  for (const c of ['7C', 'AC', '9C', '8C', 'KC']) h = playCard(h, c)
  assert.equal(h.tricks[0].winner, 'b')
  assert.equal(expectedPlayer(h), 'b')
  h = undoPlay(undoPlay(h))
  assert.equal(h.tricks.length, 1)
  assert.equal(expectedPlayer(h), 'd')
})

test('rules correct misreads: seen cards drop, voids shaded', () => {
  let h = newHand({ order, picker: 'c' })
  for (const c of ['7C', 'QH', '9C', '8C', 'KC']) h = playCard(h, c)   // b trumped clubs: void in clubs
  // b leads next; reader is unsure between AC and 10C, but b has no clubs and 7C is gone
  assert.equal(impossibleReason(h, '7C'), 'seen')
  assert.equal(impossibleReason(h, 'AC'), 'void')
  const ranked = correctRead(h, [{ card: 'AC', conf: 0.6 }, { card: 'AD', conf: 0.4 }, { card: '7C', conf: 0.9 }])
  assert.equal(ranked[0].card, 'AD')
  assert.ok(!ranked.find(r => r.card === '7C'))
})

test('full hand: partner by J♦, bury inferred, scores balance', () => {
  // Fixed deal; c picks. Cards in play order per trick.
  const tricks = [
    ['QC', 'JD', '7D', '8D', '9D'],      // a leads; a wins (QC)
    ['AC', '10C', 'KC', '9C', '8C'],     // a leads; a wins
    ['AS', '10S', 'KS', '9S', '8S'],     // a; a wins
    ['AH', '10H', 'KH', '9H', '8H'],     // a; a wins
    ['QS', 'QH', 'QD', 'JC', 'JS'],      // a; a wins
    ['JH', 'AD', '10D', 'KD', '7C'],     // a; a wins
  ]
  let h = newHand({ order, picker: 'b' })
  for (const t of tricks) for (const c of t) h = playCard(h, c)
  assert.ok(isHandOver(h))
  assert.equal(partnerOf(h), null)             // picker b played J♦ himself → no partner
  assert.deepEqual(inferredBury(h).sort(), ['7H', '7S'])
  const r = handResult(h)
  assert.equal(r.isLoner, true)                // picker held the called jack → plays alone
  assert.equal(r.pickerNoTricks, true)
  const s = calculateHandScores({ ...r, players: order })
  assert.ok(verifyConservation(s))
  assert.equal(s.b, -32)
})

test('partner hand: picker side points incl. bury, smith when picker took none', () => {
  let h = newHand({ order, picker: 'c', bury: ['AH', '10H'] })   // 21 in the bury
  const tricks = [
    ['JD', '7C', 'KC', '8C', '9C'],      // a leads JD → a is partner, wins
    ['QC', 'AC', '10C', '7S', '8S'],     // a wins 24
    ['QS', '9S', 'KS', 'AS', '10S'],     // a wins 32
    ['QH', 'KH', '9H', '8H', '7H'],      // a wins 7
    ['QD', 'JC', 'JS', 'JH', 'AD'],      // a wins
    ['10D', 'KD', '9D', '8D', '7D'],     // a wins
  ]
  for (const t of tricks) for (const c of t) h = playCard(h, c)
  const r = handResult(h)
  assert.equal(r.partner, 'a')
  assert.equal(r.shedClean, true)
  assert.equal(r.smith, true)                  // picker c won no trick himself
  assert.equal(r.pickerPoints, 120)
  const s = calculateHandScores({ ...r, players: order })
  assert.ok(verifyConservation(s))
})

test('picker holds J♦: ask alone vs called up, partner follows the called jack', () => {
  let h = newHand({ order, picker: 'b' })
  const tricks = [
    ['QC', 'JD', 'JH', '8D', '9D'],      // b (picker) plays J♦, c plays J♥
    ['AC', '10C', 'KC', '9C', '8C'],
    ['AS', '10S', 'KS', '9S', '8S'],
    ['AH', '10H', 'KH', '9H', '8H'],
    ['QS', 'QH', 'QD', 'JC', 'JS'],
    ['7D', 'AD', '10D', 'KD', '7C'],
  ]
  for (const t of tricks) for (const c of t) h = playCard(h, c)
  const q = jackQuestion(h, inferredBury(h))
  assert.equal(q.why, 'played')
  assert.deepEqual(q.options.map(o => o.jack), ['JH', 'JS', 'JC'])
  assert.equal(q.options[0].by, 'c')
  assert.equal(autoJack(h, inferredBury(h)), 'JH')
  const up = handResult({ ...resolveJack(h, 'JH'), bury: inferredBury(h) })
  assert.equal(up.partner, 'c'); assert.equal(up.isLoner, false)
  const alone = handResult({ ...resolveJack(h, 'alone'), bury: inferredBury(h) })
  assert.equal(alone.isLoner, true); assert.equal(alone.partner, null)
  // someone else plays J♦ → nothing to ask
  let g = newHand({ order, picker: 'a' }); g = playCard(g, 'QC'); g = playCard(g, 'JD')
  assert.equal(jackQuestion(g, []), null)
  assert.equal(partnerOf(g), 'b')
})

test('auto call-up: next jack the picker did not play; J♦ buried = alone', () => {
  const play = (picker, tricks) => { let h = newHand({ order, picker }); for (const t of tricks) for (const c of t) h = playCard(h, c); return h }
  // picker a plays J♦ and J♥ (leads them), c plays J♠ → c is partner
  const h = play('a', [['JD','7C','KC','8C','9C'],['JH','AC','10C','7S','8S'],['QS','9S','JS','AS','10S'],['QH','KH','9H','8H','7H'],['QD','JC','KS','10H','AD'],['10D','KD','9D','8D','7D']])
  assert.equal(autoJack(h, inferredBury(h)), 'JS')
  assert.equal(handResult({ ...resolveJack(h, 'JS'), bury: inferredBury(h) }).partner, 'c')
  // J♦ never played (buried) → alone
  const g = play('a', [['JH','7C','KC','8C','9C'],['QC','AC','10C','7S','8S'],['QS','9S','JS','AS','10S'],['QH','KH','9H','8H','7H'],['QD','JC','KS','10H','AD'],['10D','KD','9D','8D','7D']])
  assert.ok(inferredBury(g).includes('JD'))
  assert.equal(autoJack(g, inferredBury(g)), 'alone')
})

test('jack to call', () => {
  assert.equal(jackToCall([]), 'JD')
  assert.equal(jackToCall(['JD']), 'JH')
  assert.equal(jackToCall(['JD', 'JH', 'JS', 'JC']), null)
})

console.log(`\n${n} camera rules tests passed`)

import { createPickerWatcher } from '../src/camera/pickerGuess.js'
{
  const w = createPickerWatcher()
  w.reach('e', 0); w.reach('c', 2000); w.reach('c', 2500); w.reach('c', 5000); w.reach('a', 8000)
  assert.deepEqual(w.guess({ order, dealer: 'e' }), { pid: 'c', strong: false })
  w.reset()
  w.backs(2, null); w.backs(2, 'd'); w.backs(0, 'd'); w.backs(2, 'd'); w.reach('b', 100)
  assert.deepEqual(w.guess({ order, dealer: 'e' }), { pid: 'd', strong: true })
  w.reset(); assert.equal(w.guess({ order, dealer: 'e' }), null)
  console.log('ok - picker guess from reaches and the blind')
}
