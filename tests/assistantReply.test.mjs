import assert from 'node:assert/strict'
import { readReply } from '../api/_lib/assistant.js'
const t = o => ({ type: 'text', text: typeof o === 'string' ? o : JSON.stringify(o) })
// Only the player's text gets out, whatever else is in the answer
assert.equal(readReply([t({ private_note: 'No tool was needed.', text_to_player: '**Jake** and Smith are in.' })]), 'Jake and Smith are in.')
assert.equal(readReply([t('I checked the context.'), t({ private_note: '', text_to_player: 'Yes' })]), 'Yes')
// Unreadable, cut off or empty answers are never sent as they are
for (const bad of [[], [t('I checked the game in your context.')], [t('{"private_note":"x","text_to_pl')], [t({ private_note: 'x', text_to_player: ' ' })]]) assert.equal(readReply(bad), null)
console.log('ok')
