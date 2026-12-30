// Teach mode: one person labels the deck for training, no Claude needed.
// The page asks for specific cards, the player lays them in the middle and pulls
// back, and the phone takes the photo itself. Because the page chose the cards,
// every label is right. Single cards are shot against a fresh photo of the bare
// table, so each card can be cut out later to generate training tables.
import { DECK } from './rules.js'

const shuffle = a => { const b = [...a]; for (let i = b.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [b[i], b[j]] = [b[j], b[i]] } return b }
const chunk = (a, n) => Array.from({ length: Math.floor(a.length / n) }, (_, i) => a.slice(i * n, i * n + n))

/** 32 single cards, then 16 overlapping pairs, then 6 trick-like spreads of 5. */
export function teachPlan() {
  return [
    ...shuffle(DECK).map(c => ({ cards: [c], how: 'Lay it face up anywhere in the middle, at any angle.' })),
    ...chunk(shuffle(DECK), 2).map(cards => ({ cards, how: 'Lay both face up, overlapping a little, like two cards in a trick.' })),
    ...chunk(shuffle(DECK), 5).slice(0, 6).map(cards => ({ cards, how: 'Spread these like a full trick: a rough circle in the middle, some overlap is fine.' })),
  ]
}
