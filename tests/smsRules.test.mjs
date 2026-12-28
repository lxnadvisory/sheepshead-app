import assert from 'node:assert/strict'
import { parseIntent, toGsm, twilioSignature } from '../src/lib/smsRules.js'
const cases = { 'Y': 'yes', 'yes!': 'yes', "I'm in": 'yes', 'im in': 'yes', 'N': 'no', "can't": 'no', 'M': 'maybe', 'STOP': 'stop', 'Paid': 'paid',
  'MORE': 'more', 'cancel': 'stop', 'CALL OFF': 'cancel', 'cancel game': 'cancel', 'not paid': 'notpaid', 'who is in thursday?': null, 'START': 'start', 'help': 'help', '': null }
for (const [k, v] of Object.entries(cases)) assert.equal(parseIntent(k), v, k)
assert.equal(toGsm('You’re in — 🃏 great'), "You're in -  great")
// Twilio's documented example
const sig = await twilioSignature('12345', 'https://mycompany.com/myapp.php?foo=1&bar=2',
  { CallSid: 'CA1234567890ABCDE', Caller: '+12349013030', Digits: '1234', From: '+12349013030', To: '+18005551212' })
assert.equal(sig, '0/KCTR6DLpKmkAf8muzZqo1nDgQ=')
console.log('ok')
