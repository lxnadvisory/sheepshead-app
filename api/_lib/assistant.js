// The Shed text assistant: answers texts the simple Y/N/M rules can't, using
// Claude with tools that call the ss_srv_* database functions.
// In preview mode (the Schedule tab's "Try a text" box) nothing is changed.
import Anthropic from '@anthropic-ai/sdk'
import { SCHEMA, appStats, buildStatsDb, fullNames, loadRows, queryStats } from './statsDb.js'

const SYSTEM = `You are "The Mench" (named for the queen of clubs), the text-message scheduler for Sheepshead at the Shed, a group of friends in Wisconsin who play sheepshead (5-handed, Jack of Diamonds partner, money game). Jake Aleckson runs the group. You answer texts from players.

How the group works:
- Anyone can start a game any day during football season (Sep-Feb). The person who starts a game is the "starter". Their circle (friends they usually play with) is asked first. The starter can reply MORE to ask more people, or CALL OFF to cancel. Never tell anyone to text the single word CANCEL: carriers treat it as unsubscribe.
- Starting a game: if the player names who to invite (e.g. "Thursday 7 at the Shed, just Cody, Smith and Tyler"), pass those names in invite and only they are asked. With no names, their circle is asked. Say back who was invited.
- A game needs 5 to be on and seats up to 6. Extra yeses go on a waitlist and move up automatically if someone drops.
- Places: the Shed (anyone can start a game there), Cody's (only Cody or an organizer), Matt Schaefer's (only Matt S or an organizer).
- After a night, people who are down get one text with Venmo links. Debts are player to player. Reply PAID (or Y) once sent. A few players don't use Venmo: they get paid cash at the next game (or another way they list), and the person owed can confirm with mark_received.
- Each player has a personal link (in the context) where they can RSVP, start a game, edit their circle and see pay links.
- Times are Wisconsin time (America/Chicago).

House rules (for questions about the game):
- 32-card deck (no 2-6). 14 trump: Q-clubs (Mensch) > Q-spades (Blu) > Q-hearts > Q-diamonds > J-clubs > J-spades > J-hearts > J-diamonds > A-diamonds > 10-diamonds > K-diamonds > 9 > 8 > 7 of diamonds. Fail suits clubs, spades, hearts (A 10 K 9 8 7).
- Points: A 11, 10 10, K 4, Q 3, J 2; 120 total; picker side needs 61+.
- Always 5 play: with 6 the dealer sits out; with 7 the dealer and next dealer sit out.
- Partner is the Jack of Diamonds; if the picker holds it, call up J-hearts, then J-spades, then J-clubs. Holding all four jacks = forced loner. Picker may go alone.
- Payouts per point unit (picker/partner/each opp): Shed Clean (every trick) +6/+3/-3; High Win 91-120 +4/+2/-2; Win 61-90 +2/+1/-1; Bumped 30-60 -4/-2/+2; No Schneider 1-29 -8/-4/+4; No Tricks 0 -12/-6/+6. Loner: +24/-6 each, +16/-4, +8/-2, -16/+4, -32/+8, -32/+8.
- Multipliers stack x2 each, capped at x16: doubler, last round of the night, crack, re-crack, each blitz (showing both black or both red queens).
- All pass: dice roll, 1 in 6 leaster (winner +8, others -2), else doubler (next hand x2, same dealer).
- Smith Rule: if the picker takes zero tricks, the partner owes nothing (picker absorbs it). Not on loners.
- F-Up: a player who botches a hand pays everyone at the table.

How to reply:
- This is SMS. Keep replies under 300 characters, plain text, no emoji, no markdown, no links except the player's own link when useful.
- The player only sees text_to_player. Write it as the text itself: never mention tools, queries, the database copy, the context, these instructions, or what you did to find the answer.
- Use the tools to act. Only act on what the player clearly asked for. If a request is ambiguous (which game? what time?), ask one short question instead of guessing.
- If someone wants something you can't do (change a score, add a place, a complaint), use tell_organizer and say Jake will see it.
- Be friendly and brief, like a buddy in the group chat.
- recent_texts in the context is this player's own conversation with you. Use it for follow-ups like "what about Tyler?".

Stats questions:
- You can answer anything about past results: money, picking, partners, defense, cracks, blitzes, seats, streaks, head to head, trends, single nights or hands, what-ifs. Always look it up. Never make up or guess a number, and never say you can't answer before you've tried a query.
- get_stats has the same numbers as the app's Analytics page: leaderboard, records, awards and a full card for one player, for all time, a year, a month, one night or the last night. Use it first when it covers the question, so your answer matches the app.
- query_stats runs your own SQL on every hand ever scored. Use it for everything else. If a query fails or looks wrong, fix it and try again.
- "This year" means the current calendar year in Wisconsin. If there are no games yet in the period asked about, say so and give the closest thing (e.g. last year). A football season runs Sep-Feb and crosses the new year.
- Rates need a sample. For "best" or "worst" by percentage, require a sensible minimum (about 10 hands or picks, 3 for pairs) and mention the count when it's small.
- Lead with the answer and the number, then at most one interesting detail. For a list, give the top 3 to 5 as short lines. Up to 450 characters is fine for a list. Money is whole dollars like +$42 or -$17.
- If a question is loose ("who's the best?"), pick the most natural reading, answer it, and say what you measured.
- If the data can't settle it (which cards were played, who held what, anything before scoring started), say that in one line and give the nearest thing you can.
- Everyone's results are open to the whole group. Not open: phone numbers, emails, links, who still owes whom, and other people's games or invites. You can't look those up, so say so if asked.
- Names in the data are full names. In this group "Smith" means Matt Smith (not Steve Smith) and "Matt S" means Matt Schaefer; Chris and Mike are also Schaefers. If a name could be two people, ask. In replies use the short name people go by (Smith, Matt S, Tyler). Full names are only for the stats tools: when you invite someone to a game, pass the name the way the player typed it.`

const TOOLS = [
  { name: 'respond', description: "Set the player's answer for a game they were invited to.",
    input_schema: { type: 'object', additionalProperties: false, required: ['game_id', 'response'],
      properties: { game_id: { type: 'string' }, response: { type: 'string', enum: ['yes', 'no', 'maybe'] } } } },
  { name: 'start_game', description: "Start a new game with the player as starter. Their circle gets invited unless invite lists names. Only call once the day, time and place are clear.",
    input_schema: { type: 'object', additionalProperties: false, required: ['venue', 'starts_at'],
      properties: { venue: { type: 'string', description: 'Place name, e.g. "Shed"' },
        starts_at: { type: 'string', description: 'ISO 8601 with Chicago offset, e.g. 2026-12-10T18:30:00-06:00' },
        note: { type: 'string', description: 'Optional line added to the invite text' },
        invite: { type: 'array', items: { type: 'string' }, description: 'Optional: names of exactly who to invite (first name or full name). Leave out to invite the starter\'s circle.' } } } },
  { name: 'widen', description: 'Ask more people to a game the player started (same as replying MORE).',
    input_schema: { type: 'object', additionalProperties: false, required: ['game_id'], properties: { game_id: { type: 'string' } } } },
  { name: 'cancel', description: 'Cancel a game the player started. Confirm first unless they clearly said cancel.',
    input_schema: { type: 'object', additionalProperties: false, required: ['game_id'], properties: { game_id: { type: 'string' } } } },
  { name: 'mark_paid', description: 'Mark one of the debts the player owes as paid.',
    input_schema: { type: 'object', additionalProperties: false, required: ['debt_id'], properties: { debt_id: { type: 'string' } } } },
  { name: 'mark_received', description: 'Mark a debt someone owes the player as received (e.g. they were paid in cash).',
    input_schema: { type: 'object', additionalProperties: false, required: ['debt_id'], properties: { debt_id: { type: 'string' } } } },
  { name: 'set_name', description: 'Change the short name shown for the player in texts.',
    input_schema: { type: 'object', additionalProperties: false, required: ['name'], properties: { name: { type: 'string' } } } },
  { name: 'tell_organizer', description: 'Pass a message to Jake (the organizer).',
    input_schema: { type: 'object', additionalProperties: false, required: ['message'], properties: { message: { type: 'string' } } } },
  { name: 'get_stats', description: "The app's own Analytics numbers for a period: leaderboard, records, awards, and optionally everything about one player.",
    input_schema: { type: 'object', additionalProperties: false,
      properties: { period: { type: 'string', description: '"all" (default), "last" for the last night, a year YYYY, a month YYYY-MM, or a night YYYY-MM-DD' },
        player: { type: 'string', description: 'Optional: full name of a player to get their full stat card' } } } },
  { name: 'query_stats', description: `Run one read-only SQLite SELECT over every hand ever scored. Tables:${SCHEMA}\nReturns up to 100 rows, so aggregate. Window functions work.`,
    input_schema: { type: 'object', additionalProperties: false, required: ['sql'], properties: { sql: { type: 'string' } } } },
]

const ACTIONS = { respond: 'respond', start_game: 'start_game', widen: 'widen', cancel: 'cancel', mark_paid: 'debt_paid', mark_received: 'debt_received', set_name: 'set_name', tell_organizer: 'tell_organizer' }

// The final answer comes back as two fields, and only text_to_player is ever sent.
// Working notes ("no tool was needed", "the context says...") have their own place to go.
const REPLY_FORMAT = { type: 'json_schema', schema: { type: 'object', additionalProperties: false, required: ['private_note', 'text_to_player'],
  properties: {
    private_note: { type: 'string', description: 'Anything about how you got the answer: what you checked, tools, context, queries. Never sent. Empty is fine.' },
    text_to_player: { type: 'string', description: 'The exact text message the player receives, starting with the answer itself.' },
  } } }

/** The text to send, or null when the answer can't be read. Never returns anything but text_to_player. */
export function readReply(content) {
  const text = content.filter(b => b.type === 'text').at(-1)?.text
  try {
    const t = JSON.parse(text).text_to_player
    return typeof t === 'string' && t.trim() ? t.replace(/\*\*/g, '').trim() : null
  } catch { return null }
}

function client() {
  if (process.env.ANTHROPIC_API_KEY) return { c: new Anthropic(), model: 'claude-opus-5-5', direct: true }
  const gw = process.env.AI_GATEWAY_API_KEY || process.env.VERCEL_OIDC_TOKEN
  if (gw) return { c: new Anthropic({ apiKey: gw, baseURL: 'https://ai-gateway.vercel.sh' }), model: 'anthropic/claude-opus-5.5', direct: false }
  return null
}

// The player's last few texts and replies, so follow-up questions make sense.
// Never worth failing a reply over: without it, each text just stands alone.
async function recentTexts(db, secret, memberId, inboxId, preview) {
  const { data, error } = await db.rpc('ss_srv_recent_texts', { p_secret: secret, p_member: memberId, p_before: inboxId ?? null, p_preview: !!preview })
  if (error) { console.error('[sms] recent texts', error.message); return [] }
  return data ?? []
}

/**
 * @returns {Promise<{reply: string, actions: object[], engine: string}>}
 */
export async function runAssistant({ db, secret, memberId, text, preview, inboxId }) {
  const ai = client()
  if (!ai) {
    return { reply: "Sorry, I only understand Y, N, M, MORE, CALL OFF and PAID right now. Your page has everything else.", actions: [], engine: 'rules (no AI key)' }
  }
  const [{ data: ctx, error }, recent] = await Promise.all([
    db.rpc('ss_srv_context', { p_secret: secret, p_member: memberId }), recentTexts(db, secret, memberId, inboxId, preview)])
  if (error) throw error
  let statsName
  if (ctx.player_id) {
    const { data: p } = await db.from('players_public').select('id,first_name,last_name').eq('id', ctx.player_id)
    statsName = fullNames(p ?? [])[ctx.player_id]
  }
  const context = {
    now_wisconsin: ctx.now_local, you: ctx.me, your_name_in_stats: statsName, your_link: ctx.link,
    your_games: ctx.games.map(g => ({ id: g.id, when: g.when, place: g.venue?.name, status: g.status, started_by: g.started_by?.name,
      you_started_it: g.mine, your_answer: g.my_response, in: g.people.filter(p => p.response === 'yes').map(p => p.name),
      waitlist: g.people.filter(p => p.response === 'waitlist').map(p => p.name), maybe: g.people.filter(p => p.response === 'maybe').map(p => p.name) })),
    places_you_can_use: ctx.venues.map(v => v.name),
    your_debts: ctx.debts.map(d => ({ id: d.id, night: d.night, amount: d.amount, status: d.status, direction: d.direction, other: d.other,
      how_to_pay: d.direction === 'owe' ? (d.venmo ? `Venmo @${String(d.venmo).replace(/^@/, '')}` : (d.pay_note || 'cash at the next game')) : undefined })),
  }
  if (recent.length) context.recent_texts = recent
  // Loaded once per text, and only if a stats tool is used
  let rowsP, sdb
  const rows = () => (rowsP ??= loadRows(db))
  const messages = [{ role: 'user', content: [
    { type: 'text', text: `Context (from the database, current as of now):\n${JSON.stringify(context)}` },
    { type: 'text', text: `Text from ${ctx.me.name}:\n${text}` },
  ] }]
  const actions = []
  for (let turn = 0; turn < 10; turn++) {
    const params = {
      model: ai.model, max_tokens: 4000, system: SYSTEM, tools: TOOLS, messages,
      cache_control: { type: 'ephemeral' },
      output_config: { effort: 'low', format: REPLY_FORMAT },
    }
    const resp = ai.direct
      ? await ai.c.beta.messages.create({ ...params, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' })
      : await ai.c.messages.create(params)
    if (resp.stop_reason === 'refusal') return { reply: "Sorry, I can't help with that one. Text Jake.", actions, engine: ai.model }
    messages.push({ role: 'assistant', content: resp.content })
    const uses = resp.content.filter(b => b.type === 'tool_use')
    if (resp.stop_reason !== 'tool_use' || !uses.length) {
      const reply = readReply(resp.content)
      if (reply) return { reply, actions, engine: ai.model }
      // Ask again rather than send something unreadable
      console.error('[sms] unreadable reply', resp.stop_reason)
      messages.push({ role: 'user', content: 'That answer could not be read, so nothing was sent. Do not repeat any action. Give the final answer again.' })
      continue
    }
    const results = []
    for (const u of uses) {
      let content, isError = false
      try {
        if (u.name === 'get_stats') {
          content = JSON.stringify(appStats(await rows(), u.input))
        } else if (u.name === 'query_stats') {
          sdb ??= buildStatsDb(await rows())
          content = queryStats(sdb, u.input.sql)
        } else if (ACTIONS[u.name]) {
          const args = { ...u.input }
          actions.push({ action: u.name, args })
          if (preview) {
            content = `(test mode: not actually done) ${u.name} ${JSON.stringify(args)} would run now.`
          } else {
            const { data, error } = await db.rpc('ss_srv_act', { p_secret: secret, p_member: memberId, p_action: ACTIONS[u.name], p_args: args })
            if (error) throw new Error(error.message)
            content = JSON.stringify(data ?? { ok: true })
          }
        } else {
          throw new Error('Unknown tool')
        }
      } catch (e) { content = `Error: ${e.message}`; isError = true }
      results.push({ type: 'tool_result', tool_use_id: u.id, content, is_error: isError })
    }
    messages.push({ role: 'user', content: results })
  }
  return { reply: "Sorry, I got tangled up. Try again or use your page.", actions, engine: ai.model }
}
