import { useEffect, useState, useCallback } from 'react'
import { adminClient, getAdminToken } from '../supabase'
import { NewGameForm, PeopleList, StatusBadge, MemberPicker, fmtWhen, calendarUrl, inputStyle, Field } from '../components/schedule/shared'

// Organizer view: every game, who's in, people and their circles, places,
// money owed, and the text log. All reads and writes go through ss_admin_*
// database functions, which only work with an organizer's personal-link token
// (saved on this phone when they open their /p/ link).

const SECTIONS = [
  { id: 'games', label: 'Games' },
  { id: 'intro', label: 'Intro' },
  { id: 'people', label: 'People' },
  { id: 'money', label: 'Money' },
  { id: 'texts', label: 'Texts' },
  { id: 'places', label: 'Places' },
]

async function rpc(name, args) {
  const c = adminClient()
  if (!c) throw new Error('Open your personal link on this phone first')
  const { data, error } = await c.rpc(name, args)
  if (error) throw new Error(error.message)
  return data
}

export default function SchedulePage() {
  const [state, setState] = useState(null)
  const [err, setErr] = useState(null)
  const [section, setSection] = useState('games')
  const [busy, setBusy] = useState(false)
  const [toast, setToast] = useState(null)

  const load = useCallback(async () => {
    try { setState(await rpc('ss_admin_state')); setErr(null) } catch (e) { setErr(e.message) }
  }, [])
  useEffect(() => { load() }, [load])

  const run = async (name, args, msg) => {
    setBusy(true)
    try {
      await rpc(name, args)
      if (msg) { setToast(msg); setTimeout(() => setToast(null), 2500) }
      await load()
    } catch (e) { alertBox(e.message) } finally { setBusy(false) }
  }
  const alertBox = (m) => { setToast('⚠ ' + m); setTimeout(() => setToast(null), 5000) }

  if (!adminClient()) return <Wrap><p>Open your personal link on this phone to use the Schedule tab.</p></Wrap>
  if (err) return <Wrap><p style={{ color: 'var(--danger)' }}>Couldn't load: {err}</p><button className="btn btn-ghost" onClick={load}>Retry</button></Wrap>
  if (!state) return <Wrap><p style={{ color: 'var(--text-secondary)' }}>Loading…</p></Wrap>

  const mode = state.settings?.texting_mode
  return (
    <Wrap>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
        <h1 style={{ fontSize: 22, fontWeight: 800 }}>Schedule</h1>
        <span className={`badge ${mode === 'live' ? 'badge-success' : 'badge-warning'}`} title="Texting mode">
          {mode === 'live' ? 'Texts: LIVE' : 'Texts: test mode (nothing sent)'}
        </span>
      </div>
      <div className="toggle-group" style={{ flexWrap: 'wrap' }}>
        {SECTIONS.map(s => (
          <button key={s.id} className={`toggle-btn ${section === s.id ? 'active' : ''}`} onClick={() => setSection(s.id)}>{s.label}</button>
        ))}
      </div>
      {section === 'games' && <Games state={state} run={run} busy={busy} />}
      {section === 'intro' && <Intro state={state} reload={load} />}
      {section === 'people' && <People state={state} run={run} busy={busy} />}
      {section === 'money' && <Money state={state} run={run} />}
      {section === 'texts' && <Texts state={state} reload={load} />}
      {section === 'places' && <Places state={state} run={run} />}
      {toast && (
        <div style={{ position: 'fixed', bottom: 84, left: '50%', transform: 'translateX(-50%)', background: 'var(--bg-elevated)',
          border: '1px solid var(--border)', borderRadius: 'var(--radius)', padding: '8px 14px', zIndex: 300, boxShadow: 'var(--shadow)' }}>
          {toast}
        </div>
      )}
    </Wrap>
  )
}

function Wrap({ children }) {
  return <div style={{ maxWidth: 720, margin: '0 auto', padding: 16, display: 'flex', flexDirection: 'column', gap: 14 }}>{children}</div>
}

function Games({ state, run, busy }) {
  const [creating, setCreating] = useState(false)
  const members = state.members.filter(m => m.active)
  const upcoming = state.games.filter(g => ['open', 'on'].includes(g.status))
  const past = state.games.filter(g => !['open', 'on'].includes(g.status)).slice(0, 15)
  return (
    <>
      {creating ? (
        <div className="card" style={{ padding: 16 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 12 }}>
            <strong>New game</strong>
            <button className="btn btn-ghost btn-sm" onClick={() => setCreating(false)}>Cancel</button>
          </div>
          <NewGameForm venues={state.venues} members={members} showStarter busy={busy}
            onSubmit={async (f) => {
              await run('ss_admin_start_game', { p_member: f.starter, p_starts_at: f.starts_at, p_venue: f.venue, p_note: f.note, p_invite: f.invite, p_max: 7 }, 'Game started')
              setCreating(false)
            }} />
        </div>
      ) : (
        <button className="btn btn-primary" onClick={() => setCreating(true)}>+ Start a game</button>
      )}
      {upcoming.length === 0 && <p style={{ color: 'var(--text-secondary)' }}>No games on the books.</p>}
      {upcoming.map(g => <AdminGame key={g.id} g={g} members={members} run={run} busy={busy} />)}
      {past.length > 0 && <h3 style={{ fontSize: 13, color: 'var(--text-muted)', textTransform: 'uppercase', marginTop: 8 }}>Past and cancelled</h3>}
      {past.map(g => (
        <div key={g.id} className="card" style={{ padding: 12, opacity: 0.7, display: 'flex', justifyContent: 'space-between' }}>
          <span>{fmtWhen(g.starts_at)} · {g.venue?.name} · {g.yes} in</span>
          <StatusBadge status={g.status} yes={g.yes} min={g.min} />
        </div>
      ))}
    </>
  )
}

function AdminGame({ g, members, run, busy }) {
  const [adding, setAdding] = useState(false)
  const [pick, setPick] = useState([])
  const onGame = new Set(g.people.map(p => p.id))
  return (
    <div className="card" style={{ padding: 14, display: 'flex', flexDirection: 'column', gap: 10 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, alignItems: 'flex-start' }}>
        <div>
          <div style={{ fontWeight: 800, fontSize: 16 }}>{fmtWhen(g.starts_at)} · {g.venue?.name}</div>
          <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
            Started by {g.started_by?.name} · {g.yes}/{g.max} in · invite round {g.wave}{g.note ? ` · ${g.note}` : ''}
          </div>
        </div>
        <StatusBadge status={g.status} yes={g.yes} min={g.min} />
      </div>
      <PeopleList people={g.people} onSet={(mid, r) => run('ss_admin_respond', { p_game: g.id, p_member: mid, p_response: r }, 'Updated')} />
      {adding && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <MemberPicker members={members.filter(m => !onGame.has(m.id))} selected={pick} onChange={setPick} hint="Tap people to invite" />
          <button className="btn btn-primary btn-sm" disabled={!pick.length || busy}
            onClick={async () => { await run('ss_admin_invite', { p_game: g.id, p_members: pick }, 'Invited'); setPick([]); setAdding(false) }}>
            Invite {pick.length || ''}
          </button>
        </div>
      )}
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
        <button className="btn btn-ghost btn-sm" onClick={() => setAdding(a => !a)}>{adding ? 'Close' : '+ Invite people'}</button>
        <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => run('ss_admin_widen', { p_game: g.id }, 'Asked the next group')}>Ask more people</button>
        <a className="btn btn-ghost btn-sm" href={calendarUrl(g)} target="_blank" rel="noreferrer">Calendar</a>
        <button className="btn btn-danger btn-sm" disabled={busy}
          onClick={() => window.confirm('Cancel this game and text everyone who said yes?') && run('ss_admin_cancel', { p_game: g.id }, 'Cancelled')}>
          Cancel game
        </button>
      </div>
    </div>
  )
}

function People({ state, run, busy }) {
  const [open, setOpen] = useState(null)
  const [newName, setNewName] = useState('')
  const [newPhone, setNewPhone] = useState('')
  const site = state.settings?.site_url ?? window.location.origin
  const counts = state.members.reduce((a, m) => { a[m.sms_status] = (a[m.sms_status] ?? 0) + 1; return a }, {})
  return (
    <>
      <div style={{ fontSize: 13, color: 'var(--text-secondary)' }}>
        {state.members.filter(m => m.active).length} active · {counts.opted_in ?? 0} said yes to texts · {state.members.filter(m => !m.phone).length} missing a phone.
        Phones come from the Players tab. Each person's link lets them answer, start games and edit their circle without the PIN.
      </div>
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
        <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => run('ss_admin_sync_members', {}, 'Synced from Players')}>Sync from Players</button>
      </div>
      {state.members.map(m => (
        <div key={m.id} className="card" style={{ padding: 12, opacity: m.active ? 1 : 0.5 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, cursor: 'pointer' }} onClick={() => setOpen(open === m.id ? null : m.id)}>
            <div>
              <strong>{m.name}</strong> <span style={{ color: 'var(--text-muted)', fontSize: 12 }}>{m.full !== m.name ? m.full : ''}</span>
              {m.is_admin && <span className="badge badge-primary" style={{ marginLeft: 6 }}>organizer</span>}
              <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                {m.phone ?? 'no phone'} · circle {m.circle.length}{m.venmo ? '' : ` · no Venmo${m.pay_note ? ` (${m.pay_note})` : ' (cash)'}`}
              </div>
            </div>
            <span className={`badge ${m.sms_status === 'opted_in' ? 'badge-success' : m.sms_status === 'opted_out' ? 'badge-danger' : 'badge-muted'}`}>
              {m.sms_status === 'opted_in' ? 'Texts on' : m.sms_status === 'opted_out' ? 'Stopped' : 'Not signed up'}
            </span>
          </div>
          {open === m.id && <MemberEditor m={m} state={state} run={run} busy={busy} site={site} />}
        </div>
      ))}
      <div className="card" style={{ padding: 12, display: 'flex', flexDirection: 'column', gap: 8 }}>
        <strong>Add someone who isn't on the Players list</strong>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
          <input value={newName} onChange={e => setNewName(e.target.value)} placeholder="Name" style={inputStyle()} />
          <input value={newPhone} onChange={e => setNewPhone(e.target.value)} placeholder="Mobile" inputMode="tel" style={inputStyle()} />
        </div>
        <button className="btn btn-primary btn-sm" disabled={!newName.trim() || busy}
          onClick={async () => { await run('ss_admin_add_member', { p_name: newName.trim(), p_phone: newPhone }, 'Added'); setNewName(''); setNewPhone('') }}>
          Add
        </button>
      </div>
    </>
  )
}

function MemberEditor({ m, state, run, busy, site }) {
  const [circle, setCircle] = useState(m.circle)
  const [name, setName] = useState(m.name)
  const [phone, setPhone] = useState(m.own_phone ?? '')
  const [payNote, setPayNote] = useState(m.pay_note ?? '')
  const link = `${site.replace(/\/$/, '')}/p/${m.token}`
  const others = state.members.filter(x => x.id !== m.id && x.active)
  return (
    <div style={{ marginTop: 12, display: 'flex', flexDirection: 'column', gap: 10 }}>
      <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
        <input readOnly value={link} style={inputStyle({ fontSize: 12 })} onFocus={e => e.target.select()} />
        <button className="btn btn-ghost btn-sm" onClick={() => navigator.clipboard?.writeText(link)}>Copy</button>
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
        <Field label="Short name (used in texts)"><input value={name} onChange={e => setName(e.target.value)} style={inputStyle()} /></Field>
        <Field label="Mobile override (Players tab wins)"><input value={phone} onChange={e => setPhone(e.target.value)} inputMode="tel" style={inputStyle()} /></Field>
      </div>
      <Field label={m.venmo ? `Venmo ${m.venmo} (from Players). Other way to pay them (optional)` : 'No Venmo on file. How should people pay them? (blank = cash at the next game)'}>
        <input value={payNote} onChange={e => setPayNote(e.target.value)} maxLength={60} placeholder="e.g. cash, or Zelle 608-555-1234" style={inputStyle()} />
      </Field>
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
        <button className="btn btn-primary btn-sm" disabled={busy} onClick={() => run('ss_admin_member_update', { p_member: m.id, p_patch: { name, phone, pay_note: payNote } }, 'Saved')}>Save</button>
        <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => run('ss_admin_member_update', { p_member: m.id, p_patch: { is_admin: !m.is_admin } }, 'Saved')}>
          {m.is_admin ? 'Remove organizer' : 'Make organizer'}
        </button>
        <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => run('ss_admin_member_update', { p_member: m.id, p_patch: { active: !m.active } }, 'Saved')}>
          {m.active ? 'Mark inactive' : 'Mark active'}
        </button>
        {m.sms_status === 'opted_out' && (
          <span style={{ fontSize: 12, color: 'var(--text-secondary)', alignSelf: 'center' }}>They texted STOP. Only they can turn texts back on (reply START).</span>
        )}
      </div>
      <div>
        <div style={{ fontSize: 12, fontWeight: 700, color: 'var(--text-secondary)', marginBottom: 6 }}>{m.name}'s circle (asked first when they start a game)</div>
        <MemberPicker members={others} selected={circle} onChange={setCircle} />
        <button className="btn btn-primary btn-sm" style={{ marginTop: 8 }} disabled={busy}
          onClick={() => run('ss_admin_member_update', { p_member: m.id, p_patch: { circle } }, 'Circle saved')}>Save circle</button>
      </div>
    </div>
  )
}

// The welcome text from the Shed number: Jake words it and picks who gets it.
function Intro({ state, reload }) {
  const saved = String(state.settings?.intro_text ?? '')
  const [body, setBody] = useState(saved)
  const [picked, setPicked] = useState([])
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState(null)
  const live = state.settings?.texting_mode === 'live'
  const me = state.members.find(m => m.is_admin && m.token === getAdminToken())
  const textable = state.members.filter(m => m.active && m.phone && m.sms_status !== 'opted_out')
  const cant = state.members.filter(m => m.active && (!m.phone || m.sms_status === 'opted_out'))
  const got = state.members.filter(m => m.intro_sent_at)
  const segments = Math.ceil(body.length / 153) || 1

  const go = async (members) => {
    setBusy(true); setResult(null)
    try {
      const r = await rpc('ss_admin_send_intro', { p_members: members, p_body: body, p_resend: false })
      const bits = []
      bits.push(r.mode === 'live' ? `Sent to ${r.sent}.` : `Test mode: ${r.sent} would get it (see Texts).`)
      if (r.already_had_it?.length) bits.push(`Already had it: ${r.already_had_it.join(', ')}.`)
      if (r.cant_text?.length) bits.push(`Can't text (no phone or opted out): ${r.cant_text.join(', ')}.`)
      setResult(bits.join(' ')); setPicked([]); await reload()
    } catch (e) { setResult('⚠ ' + e.message) } finally { setBusy(false) }
  }
  const save = async () => {
    setBusy(true)
    try { await rpc('ss_admin_set_intro', { p_body: body }); setResult('Saved.'); await reload() }
    catch (e) { setResult('⚠ ' + e.message) } finally { setBusy(false) }
  }

  return (
    <>
      <div style={{ fontSize: 13, color: 'var(--text-secondary)' }}>
        The first text people get from The Mench (the Shed's texting number). {'{name}'} becomes each person's name. A second text follows with their own link.
        Each person gets it once. {live ? '' : 'Texting is in test mode, so nothing actually goes out yet.'}
      </div>
      <Field label="Intro text">
        <textarea value={body} onChange={e => setBody(e.target.value)} rows={12} style={inputStyle({ fontFamily: 'inherit' })} />
        <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
          {body.length} characters, about {segments} text segment{segments === 1 ? '' : 's'}. Keep "Reply STOP to opt out." at the end.
          {body !== saved && <> · <button className="btn btn-ghost btn-sm" disabled={busy} onClick={save}>Save wording</button></>}
        </div>
      </Field>
      {me && (
        <button className="btn btn-primary" disabled={busy || !body.trim()} onClick={() => go([me.id])}>
          {me.intro_sent_at ? 'You already got it' : 'Send it to me first'}
        </button>
      )}
      <Field label="Send to">
        <MemberPicker members={textable} selected={picked} onChange={setPicked}
          hint={`Only people with a phone who haven't opted out. ${got.length} of ${textable.length} have it.`} />
      </Field>
      <button className="btn btn-primary" disabled={busy || !picked.length || !body.trim()} onClick={() => go(picked)}>
        Send intro to {picked.length || 'the'} {picked.length === 1 ? 'person' : 'people'} picked
      </button>
      {result && <div className="card" style={{ padding: 10, fontSize: 13 }}>{result}</div>}
      {got.length > 0 && <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>Have it: {got.map(m => m.name).join(', ')}</div>}
      {cant.length > 0 && <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>Can't text yet: {cant.map(m => m.name + (m.sms_status === 'opted_out' ? ' (opted out)' : ' (no phone)')).join(', ')}</div>}
    </>
  )
}

const DEBT_LABEL = { open: 'not paid yet', claimed: 'says paid', paid: 'confirmed paid', disputed: 'payee says not received', forgiven: 'forgiven' }

function Money({ state, run }) {
  const open = state.debts.filter(d => d.status !== 'paid' && d.status !== 'forgiven')
  const done = state.debts.filter(d => d.status === 'paid' || d.status === 'forgiven')
  const Row = ({ d }) => (
    <div className="card" style={{ padding: 10, display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
      <div>
        <strong>{d.from}</strong> owes <strong>{d.to}</strong> ${Number(d.amount).toFixed(2)}
        <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>{d.night} · {DEBT_LABEL[d.status] ?? d.status}{d.asked ? ` · asked ${d.asked}x` : ''}</div>
      </div>
      <select value={d.status} onChange={e => run('ss_admin_debt_set', { p_debt: d.id, p_status: e.target.value }, 'Updated')} style={inputStyle({ width: 'auto', fontSize: 13 })}>
        {['open', 'claimed', 'paid', 'disputed', 'forgiven'].map(s => <option key={s} value={s}>{DEBT_LABEL[s]}</option>)}
      </select>
    </div>
  )
  return (
    <>
      <div style={{ fontSize: 13, color: 'var(--text-secondary)' }}>
        After a night ends, each person who's down gets one text with Venmo links, and each winner gets what they won and who's paying them.
        Everyone gets the night's recap link. People who owe are asked "Did you pay?" the next day at noon and again 3 days later; a Y marks it paid
        and tells the winner, who can reply NOTPAID if it never came.
        Counting starts with nights on or after {String(state.settings?.settle_from ?? '').replace(/"/g, '')}.
      </div>
      {open.length === 0 && <p style={{ color: 'var(--text-secondary)' }}>Nobody owes anybody.</p>}
      {open.map(d => <Row key={d.id} d={d} />)}
      {done.length > 0 && <h3 style={{ fontSize: 13, color: 'var(--text-muted)', textTransform: 'uppercase' }}>Settled</h3>}
      {done.slice(0, 30).map(d => <Row key={d.id} d={d} />)}
    </>
  )
}

function Texts({ state, reload }) {
  const [view, setView] = useState('out')
  return (
    <>
      <AssistantTester members={state.members} onDone={reload} />
      <div className="toggle-group">
        <button className={`toggle-btn ${view === 'out' ? 'active' : ''}`} onClick={() => setView('out')}>Sent / queued</button>
        <button className={`toggle-btn ${view === 'in' ? 'active' : ''}`} onClick={() => setView('in')}>Received</button>
      </div>
      {view === 'out' && state.outbox.map(o => (
        <div key={o.id} className="card" style={{ padding: 10 }}>
          <div style={{ fontSize: 12, color: 'var(--text-secondary)', display: 'flex', justifyContent: 'space-between' }}>
            <span>To {o.to} · {o.kind}</span>
            <span>{o.status}{o.skip_reason ? ` (${o.skip_reason})` : ''} · {fmtWhen(o.created_at)}</span>
          </div>
          <div style={{ whiteSpace: 'pre-wrap', fontSize: 13, marginTop: 4 }}>{o.body}</div>
          {o.error && <div style={{ color: 'var(--danger)', fontSize: 12 }}>{o.error}</div>}
        </div>
      ))}
      {view === 'in' && state.inbox.map(i => (
        <div key={i.id} className="card" style={{ padding: 10 }}>
          <div style={{ fontSize: 12, color: 'var(--text-secondary)', display: 'flex', justifyContent: 'space-between' }}>
            <span>From {i.from}{i.preview ? ' (test)' : ''} · {i.intent ?? 'assistant'}</span><span>{fmtWhen(i.at)}</span>
          </div>
          <div style={{ fontSize: 13, marginTop: 4 }}>“{i.body}”</div>
          {i.reply && <div style={{ fontSize: 13, marginTop: 4, color: 'var(--primary-hover)', whiteSpace: 'pre-wrap' }}>↳ {i.reply}</div>}
        </div>
      ))}
    </>
  )
}

// Try the text assistant as any player. Nothing is changed or sent: the
// server runs in preview mode and only says what it would do.
function AssistantTester({ members, onDone }) {
  const [who, setWho] = useState(members.find(m => m.is_admin)?.id ?? '')
  const [text, setText] = useState('')
  const [reply, setReply] = useState(null)
  const [busy, setBusy] = useState(false)
  const send = async (e) => {
    e.preventDefault()
    setBusy(true); setReply(null)
    try {
      const r = await fetch('/api/sms?preview=1', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-ss-admin': getAdminToken() ?? '' },
        body: JSON.stringify({ member_id: who, text }),
      })
      const j = await r.json().catch(() => ({}))
      setReply(r.ok ? j : { reply: `Error: ${j.error ?? r.status}` })
      onDone?.()
    } catch (err) { setReply({ reply: `Error: ${err.message}` }) } finally { setBusy(false) }
  }
  return (
    <form onSubmit={send} className="card" style={{ padding: 12, display: 'flex', flexDirection: 'column', gap: 8 }}>
      <strong>Try a text (test only, nothing is sent or changed)</strong>
      <select value={who} onChange={e => setWho(e.target.value)} style={inputStyle()}>
        {members.filter(m => m.active).map(m => <option key={m.id} value={m.id}>As {m.name}</option>)}
      </select>
      <div style={{ display: 'flex', gap: 6 }}>
        <input value={text} onChange={e => setText(e.target.value)} placeholder='e.g. "Y", "who is in thursday?", "who won the most this year?"' style={inputStyle()} />
        <button className="btn btn-primary" disabled={!text.trim() || !who || busy}>{busy ? '…' : 'Send'}</button>
      </div>
      {reply && (
        <div style={{ fontSize: 13, whiteSpace: 'pre-wrap' }}>
          <div style={{ color: 'var(--primary-hover)' }}>{reply.reply ?? '(no reply)'}</div>
          {reply.actions?.length > 0 && <div style={{ color: 'var(--text-secondary)', fontSize: 12, marginTop: 4 }}>Would do: {reply.actions.map(a => a.action ?? a).join(', ')}</div>}
          {reply.engine && <div style={{ color: 'var(--text-muted)', fontSize: 11, marginTop: 4 }}>Answered by: {reply.engine}</div>}
        </div>
      )}
    </form>
  )
}

function Places({ state, run }) {
  const members = state.members.filter(m => m.active)
  return (
    <>
      <div style={{ fontSize: 13, color: 'var(--text-secondary)' }}>
        Anyone can start a game at a place with no host. A place with a host can only be picked by that host or an organizer.
      </div>
      {state.venues.map(v => <PlaceRow key={v.id} v={v} members={members} run={run} />)}
      <PlaceRow v={{ id: '', name: '', address: '', owner_member_id: null }} members={members} run={run} isNew />
    </>
  )
}

function PlaceRow({ v, members, run, isNew }) {
  const [name, setName] = useState(v.name)
  const [address, setAddress] = useState(v.address ?? '')
  const [owner, setOwner] = useState(v.owner_member_id ?? '')
  return (
    <div className="card" style={{ padding: 12, display: 'flex', flexDirection: 'column', gap: 8 }}>
      {isNew && <strong>Add a place</strong>}
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
        <Field label="Name"><input value={name} onChange={e => setName(e.target.value)} style={inputStyle()} /></Field>
        <Field label="Host (who can book it)">
          <select value={owner} onChange={e => setOwner(e.target.value)} style={inputStyle()}>
            <option value="">Anyone</option>
            {members.map(m => <option key={m.id} value={m.id}>{m.name}</option>)}
          </select>
        </Field>
      </div>
      <Field label="Address (goes on calendar invites)"><input value={address} onChange={e => setAddress(e.target.value)} style={inputStyle()} /></Field>
      <button className="btn btn-primary btn-sm" disabled={!name.trim()}
        onClick={() => run('ss_admin_venue_save', { p_venue: { id: v.id, name: name.trim(), address, owner_member_id: owner } }, 'Saved')}>
        {isNew ? 'Add place' : 'Save'}
      </button>
    </div>
  )
}
