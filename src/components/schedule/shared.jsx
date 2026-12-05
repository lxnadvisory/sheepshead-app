import { useState } from 'react'

// Shed games are always in Wisconsin time, whatever time zone the phone is in.
export const TZ = 'America/Chicago'

// "2026-12-10" + "18:30" in Chicago time -> ISO string (UTC)
export function chicagoToISO(date, time) {
  const [y, m, d] = date.split('-').map(Number)
  const [hh, mm] = time.split(':').map(Number)
  const guess = Date.UTC(y, m - 1, d, hh, mm)
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: TZ, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric',
  }).formatToParts(new Date(guess)).map(p => [p.type, p.value]))
  const shown = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour % 24, +parts.minute)
  return new Date(guess + (guess - shown)).toISOString()
}

export function todayChicago(addDays = 0) {
  const d = new Date(Date.now() + addDays * 86400000)
  return new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(d) // YYYY-MM-DD
}

export function fmtWhen(iso) {
  return new Intl.DateTimeFormat('en-US', { timeZone: TZ, weekday: 'short', month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit' })
    .format(new Date(iso))
}

export function calendarUrl(game) {
  const start = new Date(game.starts_at)
  const end = new Date(start.getTime() + 4 * 3600000)
  const f = (d) => d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '')
  const q = new URLSearchParams({
    action: 'TEMPLATE',
    text: `Sheepshead at ${game.venue?.name ?? 'the Shed'}`,
    dates: `${f(start)}/${f(end)}`,
    details: `Started by ${game.started_by?.name ?? ''}. ${game.note ?? ''}`.trim(),
    location: game.venue?.address ?? '',
  })
  return `https://calendar.google.com/calendar/render?${q}`
}

export const RESP_LABEL = { yes: 'In', maybe: 'Maybe', waitlist: 'Waitlist', invited: 'Asked', no: 'Out' }
export const RESP_COLOR = { yes: 'var(--success)', maybe: 'var(--warning)', waitlist: 'var(--primary-hover)', invited: 'var(--text-secondary)', no: 'var(--danger)' }

export function StatusBadge({ status, yes, min }) {
  const map = {
    open: ['badge-warning', `Needs ${Math.max(0, min - yes)} more`],
    on: ['badge-success', 'Game on'],
    cancelled: ['badge-danger', 'Cancelled'],
    done: ['badge-muted', 'Done'],
  }
  const [cls, label] = map[status] ?? ['badge-muted', status]
  return <span className={`badge ${cls}`}>{label}</span>
}

// Groups the people on a game by their answer.
export function PeopleList({ people, onRemove, onSet }) {
  const groups = ['yes', 'waitlist', 'maybe', 'invited', 'no']
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      {groups.map(g => {
        const list = people.filter(p => p.response === g)
        if (!list.length) return null
        return (
          <div key={g} style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
            <span style={{ fontSize: 11, fontWeight: 700, color: RESP_COLOR[g], minWidth: 62, textTransform: 'uppercase' }}>
              {RESP_LABEL[g]} ({list.length})
            </span>
            {list.map(p => (
              <span key={p.id} style={{
                fontSize: 12, padding: '2px 8px', borderRadius: 999, background: 'var(--bg-elevated)',
                border: '1px solid var(--border)', display: 'inline-flex', gap: 4, alignItems: 'center',
              }}>
                {p.name}
                {onSet && (
                  <select value="" onChange={e => e.target.value && onSet(p.id, e.target.value)}
                    style={{ background: 'transparent', border: 'none', color: 'var(--text-muted)', fontSize: 11, width: 16 }}
                    title="Change answer">
                    <option value=""></option>
                    <option value="yes">In</option>
                    <option value="maybe">Maybe</option>
                    <option value="no">Out</option>
                    <option value="remove">Remove</option>
                  </select>
                )}
                {onRemove && <button onClick={() => onRemove(p.id)} style={{ background: 'none', border: 'none', color: 'var(--text-muted)', cursor: 'pointer' }}>×</button>}
              </span>
            ))}
          </div>
        )
      })}
    </div>
  )
}

// Tap names to pick a set of members.
export function MemberPicker({ members, selected, onChange, hint }) {
  const [q, setQ] = useState('')
  const sel = new Set(selected)
  const toggle = (id) => {
    const next = new Set(sel)
    next.has(id) ? next.delete(id) : next.add(id)
    onChange([...next])
  }
  const shown = members.filter(m => !q || (m.full ?? m.name).toLowerCase().includes(q.toLowerCase()))
  return (
    <div>
      {members.length > 12 && (
        <input value={q} onChange={e => setQ(e.target.value)} placeholder="Search names"
          style={inputStyle({ marginBottom: 8 })} />
      )}
      {hint && <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginBottom: 6 }}>{hint}</div>}
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
        {shown.map(m => (
          <button key={m.id} type="button" onClick={() => toggle(m.id)}
            className={`btn btn-sm ${sel.has(m.id) ? 'btn-primary' : 'btn-ghost'}`}
            style={{ border: '1px solid var(--border)' }}>
            {sel.has(m.id) ? '✓ ' : ''}{m.name}
          </button>
        ))}
      </div>
    </div>
  )
}

export function inputStyle(extra = {}) {
  return {
    width: '100%', padding: '9px 12px', background: 'var(--bg-input)', color: 'var(--text-primary)',
    border: '1px solid var(--border)', borderRadius: 'var(--radius-sm)', fontSize: 15, ...extra,
  }
}

export function Field({ label, children }) {
  return (
    <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12, color: 'var(--text-secondary)', fontWeight: 600 }}>
      {label}
      {children}
    </label>
  )
}

// Date + time + place form shared by the Schedule tab and the player page.
export function NewGameForm({ venues, members, defaultInvite, onSubmit, busy, showStarter, submitLabel = 'Start game and send invites' }) {
  const [date, setDate] = useState(todayChicago())
  const [time, setTime] = useState('18:30')
  const [venue, setVenue] = useState(venues[0]?.id ?? '')
  const [note, setNote] = useState('')
  const [starter, setStarter] = useState('')
  const [invite, setInvite] = useState(defaultInvite ?? [])
  const [useCircle, setUseCircle] = useState(true)
  const submit = (e) => {
    e.preventDefault()
    onSubmit({
      starts_at: chicagoToISO(date, time), venue, note, starter,
      invite: useCircle ? null : invite,
    })
  }
  return (
    <form onSubmit={submit} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      {showStarter && (
        <Field label="Started by">
          <select value={starter} onChange={e => setStarter(e.target.value)} style={inputStyle()} required>
            <option value="">Pick a player</option>
            {members.map(m => <option key={m.id} value={m.id}>{m.full ?? m.name}</option>)}
          </select>
        </Field>
      )}
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
        <Field label="Day"><input type="date" value={date} min={todayChicago()} onChange={e => setDate(e.target.value)} style={inputStyle()} required /></Field>
        <Field label="Time (Wisconsin)"><input type="time" value={time} onChange={e => setTime(e.target.value)} style={inputStyle()} required /></Field>
      </div>
      <Field label="Where">
        <select value={venue} onChange={e => setVenue(e.target.value)} style={inputStyle()} required>
          {venues.map(v => <option key={v.id} value={v.id}>{v.name}</option>)}
        </select>
      </Field>
      <Field label="Note (optional)">
        <input value={note} onChange={e => setNote(e.target.value)} maxLength={120} placeholder="e.g. bring cash, chili at 6" style={inputStyle()} />
      </Field>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        <div className="toggle-group">
          <button type="button" className={`toggle-btn ${useCircle ? 'active' : ''}`} onClick={() => setUseCircle(true)}>Invite circle</button>
          <button type="button" className={`toggle-btn ${!useCircle ? 'active' : ''}`} onClick={() => setUseCircle(false)}>Pick people</button>
        </div>
        {useCircle
          ? <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>Texts the starter's circle first. Reply MORE (or tap "Ask more people") to widen it later.</div>
          : <MemberPicker members={members.filter(m => m.id !== starter)} selected={invite} onChange={setInvite} />}
      </div>
      <button className="btn btn-primary" disabled={busy || !venue || (showStarter && !starter)}>{busy ? 'Working…' : submitLabel}</button>
    </form>
  )
}
