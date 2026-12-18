// Camera scoring prototype: read the cards in one hard frame with Claude.
// The phone does almost all recognition on-device; it only calls this when
// its own read is unsure. POST { image: <base64 jpeg>, expect?: 1-5, hint?: string }
import Anthropic from '@anthropic-ai/sdk'

const DECK = ['C', 'S', 'H', 'D'].flatMap(s => ['A', '10', 'K', 'Q', 'J', '9', '8', '7'].map(r => r + s))
const MAX_BYTES = 1_500_000

function client() {
  if (process.env.ANTHROPIC_API_KEY) return { c: new Anthropic(), model: 'claude-sonnet-5-5' }
  const gw = process.env.AI_GATEWAY_API_KEY || process.env.VERCEL_OIDC_TOKEN
  if (gw) return { c: new Anthropic({ apiKey: gw, baseURL: 'https://ai-gateway.vercel.sh' }), model: 'anthropic/claude-sonnet-5.5' }
  return null
}

const TOOL = {
  name: 'report_cards',
  description: 'Report the playing cards lying face up in the middle of the table.',
  input_schema: {
    type: 'object', additionalProperties: false, required: ['cards'],
    properties: {
      cards: { type: 'array', items: {
        type: 'object', additionalProperties: false, required: ['card', 'confidence'],
        properties: {
          card: { type: 'string', enum: DECK, description: 'Rank+suit, e.g. QC, 10D, 7H' },
          confidence: { type: 'number', description: '0 to 1' },
        } } },
    },
  },
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' })
  const image = req.body?.image
  if (typeof image !== 'string' || !image.length || image.length > MAX_BYTES) return res.status(400).json({ error: 'Send one JPEG under 1 MB' })
  const ai = client()
  if (!ai) return res.status(503).json({ error: 'No AI key configured' })
  const expect = Number(req.body?.expect) || null
  const hint = String(req.body?.hint ?? '').slice(0, 300)
  try {
    const resp = await ai.c.messages.create({
      model: ai.model, max_tokens: 400,
      tools: [TOOL], tool_choice: { type: 'tool', name: 'report_cards' },
      messages: [{ role: 'user', content: [
        { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: image } },
        { type: 'text', text: `Overhead photo of a Sheepshead table (32-card deck: 7 through ace). List every card face up in the middle pile (the current trick), not cards held in hands.${expect ? ` There should be ${expect}.` : ''}${hint ? ` Context: ${hint}` : ''}` },
      ] }],
    })
    const use = resp.content.find(b => b.type === 'tool_use')
    const cards = (use?.input?.cards ?? []).filter(c => DECK.includes(c.card))
    return res.status(200).json({ cards, model: ai.model })
  } catch (err) {
    return res.status(502).json({ error: err?.message ?? String(err) })
  }
}
