// /cal/<code> → an .ics file for one Shed game, so "Add to calendar" in a text
// opens the phone's calendar. Public: shows when, where and the note, never names.
import { createClient } from '@supabase/supabase-js'

const SUPABASE_URL = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL
const SUPABASE_KEY = process.env.SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_ANON_KEY

const stamp = d => d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '')
// RFC 5545 text: escape \ ; , and newlines, then fold lines at 74 octets
const esc = s => String(s ?? '').replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n')
function fold(line) {
  const out = []
  let cur = ''
  for (const ch of line) {
    if (Buffer.byteLength(cur + ch) > 74) { out.push(cur); cur = ' ' + ch } else cur += ch
  }
  out.push(cur)
  return out.join('\r\n')
}

export function buildIcs(g, now = new Date()) {
  const start = new Date(g.starts_at)
  const end = new Date(start.getTime() + 4 * 60 * 60 * 1000)
  const where = [g.venue, g.address].filter(Boolean).join(', ')
  const lines = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//The Shed//Sheepshead//EN', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH',
    'BEGIN:VEVENT',
    `UID:${g.id}@shed-sheepshead`,
    `DTSTAMP:${stamp(now)}`,
    `DTSTART:${stamp(start)}`,
    `DTEND:${stamp(end)}`,
    `SUMMARY:${esc('Sheepshead' + (g.venue ? ' at ' + g.venue : ''))}`,
    where && `LOCATION:${esc(where)}`,
    `DESCRIPTION:${esc([g.note, 'Who\'s in and RSVP: ' + (g.link || '')].filter(Boolean).join('\n'))}`,
    g.status === 'cancelled' ? 'STATUS:CANCELLED' : 'STATUS:CONFIRMED',
    'BEGIN:VALARM', 'ACTION:DISPLAY', 'DESCRIPTION:Sheepshead', 'TRIGGER:-PT2H', 'END:VALARM',
    'END:VEVENT', 'END:VCALENDAR',
  ].filter(Boolean)
  return lines.map(fold).join('\r\n') + '\r\n'
}

export default async function handler(req, res) {
  const code = String(req.query?.c || '').toLowerCase()
  if (!/^[0-9a-f]{10}$/.test(code)) return res.status(404).send('Not found')
  const db = createClient(SUPABASE_URL, SUPABASE_KEY, { auth: { persistSession: false } })
  const { data, error } = await db.rpc('ss_cal', { p_code: code })
  if (error) return res.status(500).send('Something went wrong')
  if (!data) return res.status(404).send('No such game')
  res.setHeader('Content-Type', 'text/calendar; charset=utf-8')
  res.setHeader('Content-Disposition', 'inline; filename="sheepshead.ics"')
  res.setHeader('Cache-Control', 'no-store')
  return res.status(200).send(buildIcs(data))
}
