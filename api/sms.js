// /api/sms — everything texting for the Shed.
//   POST (Twilio webhook)    a player texted the Shed number
//   POST ?preview=1          the Schedule tab's "Try a text" box (signed-in Shed account only; changes nothing)
//   GET|POST ?send=1         send queued texts (called by the database every 10 min, header x-ss-secret)
// Texts only go out when texting_mode is 'live' in ss_settings. In test mode
// nothing is sent, and inbound texts are logged but not answered.
import { createClient } from '@supabase/supabase-js'
import { parseIntent, twilioSignature, toGsm } from '../src/lib/smsRules.js'
import { runAssistant } from './_lib/assistant.js'

const SUPABASE_URL = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL
const SUPABASE_KEY = process.env.SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_ANON_KEY
const SECRET = process.env.SS_SERVER_SECRET

const db = () => createClient(SUPABASE_URL, SUPABASE_KEY, { auth: { persistSession: false } })

async function rpc(c, name, args) {
  const { data, error } = await c.rpc(name, args)
  if (error) throw new Error(`${name}: ${error.message}`)
  return data
}

async function twilioSend(to, body) {
  const sid = process.env.TWILIO_ACCOUNT_SID, token = process.env.TWILIO_AUTH_TOKEN
  if (!sid || !token) throw new Error('Twilio is not set up (TWILIO_ACCOUNT_SID / TWILIO_AUTH_TOKEN)')
  const form = new URLSearchParams({ To: to, Body: toGsm(body) })
  // Always send From the Shed's own number when it's set: the shared messaging service also
  // holds the pickleball number, and Twilio would otherwise pick either one.
  if (process.env.TWILIO_FROM) form.set('From', process.env.TWILIO_FROM)
  if (process.env.TWILIO_MESSAGING_SERVICE_SID) form.set('MessagingServiceSid', process.env.TWILIO_MESSAGING_SERVICE_SID)
  if (!form.has('From') && !form.has('MessagingServiceSid')) throw new Error('Set TWILIO_FROM (the Shed number)')
  const r = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
    method: 'POST',
    headers: { authorization: 'Basic ' + Buffer.from(`${sid}:${token}`).toString('base64'), 'content-type': 'application/x-www-form-urlencoded' },
    body: form,
  })
  const j = await r.json().catch(() => ({}))
  if (!r.ok) throw new Error(j.message || `Twilio ${r.status}`)
  return j.sid
}

async function sendQueued(c) {
  const claim = await rpc(c, 'ss_srv_claim_outbox', { p_secret: SECRET, p_limit: 25 })
  let sent = 0, failed = 0
  for (const m of claim.messages ?? []) {
    try {
      const sid = await twilioSend(m.to_phone, m.body)
      await rpc(c, 'ss_srv_outbox_done', { p_secret: SECRET, p_id: m.id, p_ok: true, p_sid: sid, p_error: null })
      sent++
    } catch (e) {
      await rpc(c, 'ss_srv_outbox_done', { p_secret: SECRET, p_id: m.id, p_ok: false, p_sid: null, p_error: String(e.message).slice(0, 300) })
      failed++
    }
  }
  let calendar = null
  if (claim.mode === 'live') {
    try { calendar = await syncCalendar(c) } catch (e) { console.error('[sms] calendar sync failed', e); calendar = { error: e.message } }
  }
  return { mode: claim.mode, sent, failed, calendar }
}

// Calendar invites: confirmed players become guests on the Shed Google Calendar event.
// The Apps Script (supabase/migrations/20261230_calendar_invites.sql explains the rules)
// emails only newly added guests, once; removals and everything else are silent.
async function syncCalendar(c) {
  const p = await rpc(c, 'ss_srv_cal_pending', { p_secret: SECRET })
  if (!p?.ready || !p.games?.length) return { games: 0 }
  let done = 0
  for (const g of p.games) {
    const r = await fetch(p.url, {
      method: 'POST', headers: { 'content-type': 'text/plain' }, redirect: 'follow',
      body: JSON.stringify({
        secret: p.secret, calendarId: p.calendar_id, eventId: g.event_id || null,
        title: g.title, location: g.location, description: g.description,
        start: new Date(g.start).toISOString(), end: new Date(g.end).toISOString(),
        add: g.add.map(x => x.email), remove: g.remove.map(x => x.email),
      }),
    })
    const txt = await r.text()
    let j
    try { j = JSON.parse(txt) } catch { throw new Error(`Google replied ${r.status}: ${txt.slice(0, 120)}`) }
    if (!j.ok) throw new Error(`calendar: ${j.error}`)
    await rpc(c, 'ss_srv_cal_done', {
      p_secret: SECRET, p_game: g.game_id, p_event_id: j.eventId,
      p_added: g.add.map(x => x.member_id), p_removed: g.remove.map(x => x.member_id),
    })
    done++
  }
  return { games: done }
}

// One inbound text: simple replies first, then the assistant.
async function handleText(c, { phone, body, memberId, preview }) {
  const intent = parseIntent(body)
  const res = await rpc(c, 'ss_srv_inbound', { p_secret: SECRET, p_phone: phone, p_body: body, p_intent: intent, p_preview: !!preview, p_member: memberId ?? null })
  let reply = res.reply, actions = [], engine = 'rules'
  if (!res.handled && res.member_id) {
    try {
      ;({ reply, actions, engine } = await runAssistant({ db: c, secret: SECRET, memberId: res.member_id, text: body, preview }))
    } catch (e) {
      console.error('[sms] assistant failed', e)
      reply = 'Sorry, something went wrong on my end. Reply Y, N or M to an invite, or use your page.'
      engine = 'error: ' + String(e.message).slice(0, 120)
    }
  }
  if (reply) reply = toGsm(reply).slice(0, 600)
  await rpc(c, 'ss_srv_log_reply', { p_secret: SECRET, p_inbox: res.inbox_id, p_reply: reply ?? null, p_actions: actions })
  return { reply, actions, engine, intent }
}

function publicUrl(req) {
  const base = process.env.SS_PUBLIC_URL || `https://${req.headers['x-forwarded-host'] || req.headers.host}`
  return base.replace(/\/$/, '') + req.url
}

export default async function handler(req, res) {
  if (!SECRET || !SUPABASE_URL || !SUPABASE_KEY) return res.status(500).json({ error: 'Server is missing SS_SERVER_SECRET or Supabase settings' })
  const c = db()
  const q = req.query ?? {}
  try {
    // ── Send queued texts ──
    if (q.send) {
      const auth = req.headers['x-ss-secret'] || (req.headers.authorization || '').replace(/^Bearer /, '')
      if (auth !== SECRET && !(process.env.CRON_SECRET && auth === process.env.CRON_SECRET)) return res.status(401).json({ error: 'denied' })
      return res.status(200).json(await sendQueued(c))
    }
    if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' })

    // ── Preview from the Schedule tab ──
    if (q.preview) {
      const adminToken = String(req.headers['x-ss-admin'] || '')
      const ac = createClient(SUPABASE_URL, SUPABASE_KEY, { auth: { persistSession: false }, global: { headers: { 'x-ss-admin': adminToken } } })
      const { data: who, error: whoErr } = await ac.rpc('ss_admin_whoami')
      if (whoErr || !who) return res.status(401).json({ error: 'Open your personal link on this phone first' })
      const { member_id, text } = req.body ?? {}
      if (!member_id || !String(text ?? '').trim()) return res.status(400).json({ error: 'member_id and text required' })
      const out = await handleText(c, { phone: 'preview', body: String(text).slice(0, 500), memberId: member_id, preview: true })
      return res.status(200).json(out)
    }

    // ── Twilio webhook ──
    const token = process.env.TWILIO_AUTH_TOKEN
    if (!token) return res.status(403).send('Twilio not configured')
    const params = req.body ?? {}
    const expected = await twilioSignature(token, publicUrl(req), params)
    if (req.headers['x-twilio-signature'] !== expected) return res.status(403).send('Bad signature')

    const mode = await rpc(c, 'ss_srv_mode', { p_secret: SECRET })
    const out = await handleText(c, { phone: params.From, body: String(params.Body ?? '').slice(0, 1000), preview: false })
    if (mode === 'live') {
      if (out.reply) { try { await twilioSend(params.From, out.reply) } catch (e) { console.error('[sms] reply failed', e) } }
      await sendQueued(c)
    }
    res.setHeader('content-type', 'text/xml')
    return res.status(200).send('<?xml version="1.0" encoding="UTF-8"?><Response></Response>')
  } catch (e) {
    console.error('[sms]', e)
    return res.status(500).json({ error: e.message })
  }
}
