// Camera scoring prototype: Claude reads the face-up cards in one photo of the table.
// The camera page calls this each time a card lands (motion in the middle settles).
// POST { image: <base64 jpeg>, expect?: 1-5, hint?: string, tier?: 'sonnet' | 'haiku' }
// → { cards: [{ card, confidence, x, y }], model, usage: { input_tokens, output_tokens } }
import Anthropic from '@anthropic-ai/sdk'

const DECK = ['C', 'S', 'H', 'D'].flatMap(s => ['A', '10', 'K', 'Q', 'J', '9', '8', '7'].map(r => r + s))
const MAX_BYTES = 1_500_000

// Direct key first, else Vercel AI Gateway. Sonnet reads best; Haiku is ~20x cheaper.
const MODELS = {
  sonnet: { direct: 'claude-sonnet-5-5', gateway: 'anthropic/claude-sonnet-5.5' },
  haiku: { direct: 'claude-haiku-5-5', gateway: 'anthropic/claude-haiku-5.5' },
}

function client(tier) {
  const m = MODELS[tier] ?? MODELS.sonnet
  if (process.env.ANTHROPIC_API_KEY) return { c: new Anthropic(), model: m.direct }
  const gw = process.env.AI_GATEWAY_API_KEY || process.env.VERCEL_OIDC_TOKEN
  if (gw) return { c: new Anthropic({ apiKey: gw, baseURL: 'https://ai-gateway.vercel.sh' }), model: m.gateway }
  return null
}

const SCHEMA = {
  type: 'object', additionalProperties: false, required: ['cards'],
  properties: {
    cards: { type: 'array', items: {
      type: 'object', additionalProperties: false, required: ['card', 'confidence', 'x', 'y'],
      properties: {
        card: { type: 'string', enum: DECK, description: 'Rank+suit, e.g. QC, 10D, 7H' },
        confidence: { type: 'number', description: '0 to 1' },
        x: { type: 'number', description: 'Card centre, 0 = left edge of the photo, 1 = right edge' },
        y: { type: 'number', description: 'Card centre, 0 = top edge of the photo, 1 = bottom edge' },
      } } },
  },
}

export default async function handler(req, res) {
  // GET: is Claude set up? (no AI call, costs nothing)
  if (req.method === 'GET') { const ai = client(req.query?.tier); return res.status(200).json({ ready: !!ai, model: ai?.model ?? null, via: process.env.ANTHROPIC_API_KEY ? 'key' : ai ? 'gateway' : null }) }
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' })
  const image = req.body?.image
  if (typeof image !== 'string' || !image.length || image.length > MAX_BYTES) return res.status(400).json({ error: 'Send one JPEG under 1 MB' })
  const ai = client(req.body?.tier)
  if (!ai) return res.status(503).json({ error: 'No AI key configured', code: 'no_key' })
  const expect = Number(req.body?.expect) || null
  const hint = String(req.body?.hint ?? '').slice(0, 300)
  try {
    const resp = await ai.c.messages.create({
      model: ai.model, max_tokens: 2000,
      output_config: { effort: 'low', format: { type: 'json_schema', schema: SCHEMA } },
      messages: [{ role: 'user', content: [
        { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: image } },
        { type: 'text', text: `Overhead photo of the middle of a Sheepshead table (32-card deck: 7 through ace, four suits). List every card lying FACE UP and flat on the table in the middle pile (the current trick). Leave out face-down cards, and leave out every card a player is holding: overhead you will see fans of cards in players' hands near the edges of the photo, and those must NOT be listed. If a card is partly covered, still list it when you can read its rank and suit.${expect ? ` About ${expect} should be showing.` : ''}${hint ? ` Context: ${hint}` : ''} Reply with an empty list if no card is face up.` },
      ] }],
    })
    const usage = { input_tokens: resp.usage?.input_tokens ?? 0, output_tokens: resp.usage?.output_tokens ?? 0 }
    if (resp.stop_reason !== 'end_turn') return res.status(502).json({ error: `Claude stopped early (${resp.stop_reason})`, usage, model: ai.model })
    const text = resp.content.find(b => b.type === 'text')?.text ?? '{}'
    let parsed
    try { parsed = JSON.parse(text) } catch { return res.status(502).json({ error: 'Unreadable reply', usage, model: ai.model }) }
    const cards = (parsed.cards ?? []).filter(c => DECK.includes(c.card))
    return res.status(200).json({ cards, model: ai.model, usage })
  } catch (err) {
    return res.status(502).json({ error: err?.message ?? String(err) })
  }
}
