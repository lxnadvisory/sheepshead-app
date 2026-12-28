// Plain-text reply parsing for Shed texts. Pure functions so they can be
// tested without a network. Anything not matched here goes to the assistant.

const WORDS = {
  // CANCEL alone is a carrier opt-out keyword (Twilio unsubscribes the sender), so it means stop here too.
  stop: ['stop', 'stopall', 'unsubscribe', 'cancel', 'cancel all', 'end', 'quit', 'optout', 'opt out', 'revoke'],
  start: ['start', 'unstop', 'subscribe', 'opt in', 'optin'],
  help: ['help', 'info'],
  yes: ['y', 'yes', 'yep', 'yeah', 'yea', 'yup', 'in', 'im in', "i'm in", 'count me in', 'sure', 'ok', 'okay', '👍', 'si'],
  no: ['n', 'no', 'nope', 'out', 'im out', "i'm out", 'cant', "can't", 'pass', 'not this time', '👎'],
  maybe: ['m', 'maybe', 'possibly', 'prob', 'probably', 'not sure', 'tbd', '?'],
  more: ['more', 'widen', 'ask more', 'invite more'],
  cancel: ['call off', 'calloff', 'cancel game', 'cancel the game', 'call it off'],
  paid: ['paid', 'i paid', 'sent', 'done', 'venmoed', 'paid it', 'sent it'],
  notpaid: ['not paid', 'didnt get it', "didn't get it", 'never got it', 'not received', 'no payment'],
}

const LOOKUP = new Map()
for (const [intent, words] of Object.entries(WORDS)) for (const w of words) LOOKUP.set(w, intent)

export function normalize(body) {
  return String(body ?? '')
    .toLowerCase()
    .replace(/[’‘]/g, "'")
    .replace(/[.!,]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/** Returns an intent string, or null when the assistant should handle it. */
export function parseIntent(body) {
  const t = normalize(body)
  if (!t) return null
  if (LOOKUP.has(t)) return LOOKUP.get(t)
  const noApos = t.replace(/'/g, '')
  if (LOOKUP.has(noApos)) return LOOKUP.get(noApos)
  return null
}

// Twilio's request signature: base64(HMAC-SHA1(authToken, url + sorted key+value pairs))
export async function twilioSignature(authToken, url, params) {
  const { createHmac } = await import('node:crypto')
  const data = url + Object.keys(params).sort().map(k => k + params[k]).join('')
  return createHmac('sha1', authToken).update(Buffer.from(data, 'utf-8')).digest('base64')
}

// Keep replies plain GSM-7 text so a text is one segment's worth of cost and never garbles.
export function toGsm(text) {
  return String(text ?? '')
    .replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[–—]/g, '-').replace(/…/g, '...')
    .replace(/[^\n\r -~£¥èéùìòÇØøÅå_ÆæßÉ¡ÄÖÑÜ§¿äöñüà]/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .trim()
}
