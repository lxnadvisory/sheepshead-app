import { useCallback, useEffect, useState } from 'react'
import { supabase, getAdminToken, setAdminToken } from '../supabase'
import { NewGameForm, PeopleList, StatusBadge, MemberPicker, fmtWhen, calendarUrl } from '../components/schedule/shared'

// A player's own page, opened from the link in their texts (/p/<token>).
// No PIN: the token in the link is the key, and every call goes through an
// ss_* database function that checks it.

export const CONSENT_TEXT =
  'Yes, text me about Shed sheepshead games: invites, game changes, reminders and what I owe after a night. ' +
  'Sent by LXN Advisory for The Shed Sheepshead group. Up to about 10 texts a week. Msg & data rates may apply. ' +
  'Reply STOP to stop, HELP for help. Terms and privacy: lxnadvisory.com/terms'

export default function PlayerPage({ token }) {
  const [data, setData] = useState(null)
  const [err, setErr] = useState(null)
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState(null)
  const [tab, setTab] = useState('games')

  const load = useCallback(async () => {
    const { data, error } = await supabase.rpc('ss_me', { p_token: token })
    if (error || !data?.me?.id) setErr('This link isn\'t working. Ask Jake for a new one.')
    else {
      setData(data); setErr(null)
      // An organizer opening their own link unlocks the Schedule tab on this phone
      if (data.me.is_admin && getAdminToken() !== token) setAdminToken(token)
    }
  }, [token])
  useEffect(() => { load() }, [load])

  const call = async (name, args, done) => {
    setBusy(true)
    const { error } = await supabase.rpc(name, { p_token: token, ...args })
    setBusy(false)
    if (error) { setMsg('⚠ ' + error.message); setTimeout(() => setMsg(null), 5000); return false }
    if (done) { setMsg(done); setTimeout(() => setMsg(null), 2500) }
    await load()
    return true
  }

  if (!supabase) return <Shell><p>Not configured.</p></Shell>
  if (err) return <Shell><p style={{ color: 'var(--danger)' }}>{err}</p></Shell>
  if (!data) return <Shell><p style={{ color: 'var(--text-secondary)' }}>Loading…</p></Shell>

  const { me, games, venues, members, circle, debts } = data
  const owe = debts.filter(d => d.direction === 'owe' && ['open', 'disputed'].includes(d.status))
  return (
    <Shell>
      <div>
        <div style={{ fontSize: 12, color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.06em' }}>The Shed · Sheepshead</div>
        <h1 style={{ fontSize: 24, fontWeight: 800 }}>Hi {me.name}</h1>
      </div>
      {me.is_admin && (
        <a className="btn btn-ghost btn-sm" href="/" style={{ alignSelf: 'flex-start', border: '1px solid var(--border)' }}>
          Open the app (Schedule tab is unlocked on this phone)
        </a>
      )}
      {me.sms_status !== 'opted_in' && <TextingCard me={me} call={call} busy={busy} />}
      {owe.length > 0 && (
        <div className="card" style={{ padding: 12, border: '1px solid var(--warning)' }}>
          You owe {owe.length === 1 ? owe[0].other : `${owe.length} people`}. <a href="#" onClick={e => { e.preventDefault(); setTab('money') }}>See pay links</a>
        </div>
      )}
      <div className="toggle-group">
        {[['games', 'Games'], ['start', 'Start a game'], ['circle', 'My circle'], ['money', 'Money'], ['settings', 'Texts']].map(([id, l]) => (
          <button key={id} className={`toggle-btn ${tab === id ? 'active' : ''}`} onClick={() => setTab(id)}>{l}</button>
        ))}
      </div>

      {tab === 'games' && (
        <>
          {games.length === 0 && <p style={{ color: 'var(--text-secondary)' }}>No games you're invited to right now. Start one!</p>}
          {games.map(g => <PlayerGame key={g.id} g={g} members={members} call={call} busy={busy} />)}
        </>
      )}
      {tab === 'start' && (
        <div className="card" style={{ padding: 16 }}>
          <p style={{ fontSize: 13, color: 'var(--text-secondary)', marginBottom: 12 }}>
            Pick a time and place. Your circle gets a text first. If not enough say yes, you can ask more people.
          </p>
          <NewGameForm venues={venues} members={members} defaultInvite={circle} busy={busy}
            onSubmit={async f => { if (await call('ss_start_game', { p_starts_at: f.starts_at, p_venue: f.venue, p_note: f.note, p_invite: f.invite }, 'Game started')) setTab('games') }} />
        </div>
      )}
      {tab === 'circle' && <CircleEditor members={members} circle={circle} call={call} busy={busy} />}
      {tab === 'money' && <MoneyList debts={debts} call={call} busy={busy} />}
      {tab === 'settings' && <><TextingCard me={me} call={call} busy={busy} /><PayNoteCard me={me} call={call} busy={busy} /></>}

      {msg && (
        <div style={{ position: 'fixed', bottom: 20, left: '50%', transform: 'translateX(-50%)', background: 'var(--bg-elevated)',
          border: '1px solid var(--border)', borderRadius: 'var(--radius)', padding: '8px 14px', zIndex: 300, boxShadow: 'var(--shadow)' }}>{msg}</div>
      )}
    </Shell>
  )
}

function Shell({ children }) {
  return (
    <div style={{ minHeight: '100vh', background: 'var(--bg-base)' }}>
      <div style={{ maxWidth: 560, margin: '0 auto', padding: 16, display: 'flex', flexDirection: 'column', gap: 14 }}>{children}</div>
    </div>
  )
}

function PlayerGame({ g, members, call, busy }) {
  const [inviting, setInviting] = useState(false)
  const [pick, setPick] = useState([])
  const on = new Set(g.people.map(p => p.id))
  const r = g.my_response
  const btn = (resp, label, cls) => (
    <button className={`btn ${r === resp ? cls : 'btn-ghost'}`} style={{ flex: 1, border: '1px solid var(--border)' }} disabled={busy}
      onClick={() => call('ss_respond', { p_game: g.id, p_response: resp }, 'Got it')}>{label}</button>
  )
  return (
    <div className="card" style={{ padding: 14, display: 'flex', flexDirection: 'column', gap: 10 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
        <div>
          <div style={{ fontWeight: 800, fontSize: 17 }}>{fmtWhen(g.starts_at)}</div>
          <div style={{ fontSize: 13, color: 'var(--text-secondary)' }}>
            {g.venue?.name}{g.venue?.address ? ` · ${g.venue.address}` : ''} · started by {g.started_by?.name}
          </div>
          {g.note && <div style={{ fontSize: 13, marginTop: 2 }}>{g.note}</div>}
        </div>
        <StatusBadge status={g.status} yes={g.yes} min={g.min} />
      </div>
      {r === 'waitlist' && <div style={{ fontSize: 13, color: 'var(--primary-hover)' }}>The table's full. You're on the waitlist and will get a text if a seat opens.</div>}
      <div style={{ display: 'flex', gap: 6 }}>
        {btn('yes', "I'm in", 'btn-success')}
        {btn('maybe', 'Maybe', 'btn-primary')}
        {btn('no', "Can't", 'btn-danger')}
      </div>
      <PeopleList people={g.people} />
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
        <a className="btn btn-ghost btn-sm" href={calendarUrl(g)} target="_blank" rel="noreferrer">Add to calendar</a>
        {g.mine && <button className="btn btn-ghost btn-sm" onClick={() => setInviting(i => !i)}>{inviting ? 'Close' : 'Invite people'}</button>}
        {g.mine && <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => call('ss_widen', { p_game: g.id }, 'Asked more people')}>Ask more people</button>}
        {g.mine && <button className="btn btn-danger btn-sm" disabled={busy}
          onClick={() => window.confirm('Cancel this game? Everyone who said yes gets a text.') && call('ss_cancel_game', { p_game: g.id }, 'Cancelled')}>Cancel game</button>}
      </div>
      {inviting && (
        <>
          <MemberPicker members={members.filter(m => !on.has(m.id))} selected={pick} onChange={setPick} hint="Tap people to invite" />
          <button className="btn btn-primary btn-sm" disabled={!pick.length || busy}
            onClick={async () => { if (await call('ss_invite_more', { p_game: g.id, p_members: pick }, 'Invited')) { setPick([]); setInviting(false) } }}>
            Invite {pick.length || ''}
          </button>
        </>
      )}
    </div>
  )
}

function CircleEditor({ members, circle, call, busy }) {
  const [sel, setSel] = useState(circle)
  return (
    <div className="card" style={{ padding: 14, display: 'flex', flexDirection: 'column', gap: 10 }}>
      <p style={{ fontSize: 13, color: 'var(--text-secondary)' }}>
        Your circle is who gets asked first when you start a game. It started as the people you've played with most. Tap to change it.
      </p>
      <MemberPicker members={members} selected={sel} onChange={setSel} />
      <button className="btn btn-primary" disabled={busy} onClick={() => call('ss_set_circle', { p_members: sel }, 'Circle saved')}>Save circle ({sel.length})</button>
    </div>
  )
}

function venmoLink(d) {
  if (!d.venmo) return null
  const md = d.night.slice(5).replace('-', '/')
  const q = new URLSearchParams({ txn: 'pay', recipients: d.venmo.replace(/^@/, ''), amount: Number(d.amount).toFixed(2), note: `Shed ${md} ${d.code}` })
  return `https://venmo.com/?${q}`
}

function MoneyList({ debts, call, busy }) {
  if (!debts.length) return <p style={{ color: 'var(--text-secondary)' }}>You're square with everyone.</p>
  return debts.map(d => (
    <div key={d.id} className="card" style={{ padding: 12, display: 'flex', flexDirection: 'column', gap: 8 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between' }}>
        <span>{d.direction === 'owe' ? <>You owe <strong>{d.other}</strong></> : <><strong>{d.other}</strong> owes you</>}</span>
        <strong>${Number(d.amount).toFixed(2)}</strong>
      </div>
      <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>Night of {d.night} · {d.status === 'claimed' ? 'marked paid' : d.status}</div>
      {d.direction === 'owe' && ['open', 'disputed'].includes(d.status) && (
        <div style={{ display: 'flex', gap: 6 }}>
          {venmoLink(d)
            ? <a className="btn btn-primary btn-sm" href={venmoLink(d)}>Pay with Venmo</a>
            : <span style={{ fontSize: 12, color: 'var(--text-secondary)', alignSelf: 'center' }}>
                {d.other} doesn't use Venmo: {d.pay_note ? d.pay_note : 'pay cash at the next game'}.
              </span>}
          <button className="btn btn-success btn-sm" disabled={busy} onClick={() => call('ss_debt_paid', { p_debt: d.id }, 'Marked paid')}>I paid</button>
        </div>
      )}
      {d.direction === 'owed' && ['open', 'claimed', 'disputed'].includes(d.status) && (
        <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
          {d.status === 'claimed' && <span style={{ fontSize: 12 }}>{d.other} says they paid.</span>}
          <button className="btn btn-success btn-sm" disabled={busy} onClick={() => call('ss_debt_received', { p_debt: d.id }, 'Marked received')}>Got it</button>
          {d.status === 'claimed' && <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => call('ss_debt_dispute', { p_debt: d.id }, "Noted, we'll ask them again")}>I didn't get it</button>}
        </div>
      )}
    </div>
  ))
}

function PayNoteCard({ me, call, busy }) {
  const [note, setNote] = useState(me.pay_note ?? '')
  return (
    <div className="card" style={{ padding: 14, display: 'flex', flexDirection: 'column', gap: 8 }}>
      <strong>How people pay you</strong>
      <div style={{ fontSize: 13, color: 'var(--text-secondary)' }}>
        {me.has_venmo
          ? 'People who owe you get a Venmo link. If you\'d rather get paid another way, say how here.'
          : "We don't have a Venmo for you, so people are told to pay you cash at the next game unless you say otherwise here."}
      </div>
      <input value={note} onChange={e => setNote(e.target.value)} maxLength={60} placeholder="e.g. cash, or Zelle 608-555-1234"
        style={{ width: '100%', padding: '9px 12px', background: 'var(--bg-input)', color: 'var(--text-primary)', border: '1px solid var(--border)', borderRadius: 'var(--radius-sm)', fontSize: 15 }} />
      <button className="btn btn-primary btn-sm" disabled={busy} onClick={() => call('ss_set_pay_note', { p_note: note }, 'Saved')}>Save</button>
    </div>
  )
}

function TextingCard({ me, call, busy }) {
  const [agree, setAgree] = useState(false)
  if (me.sms_status === 'opted_in') {
    return (
      <div className="card" style={{ padding: 14, display: 'flex', flexDirection: 'column', gap: 8 }}>
        <div>Texts are on. You can reply Y, N or M to invites, PAID after paying, or just ask a question.</div>
        <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => call('ss_set_texting', { p_on: false, p_consent: '', p_url: '' }, 'Texts off')}>Turn texts off</button>
      </div>
    )
  }
  return (
    <div className="card" style={{ padding: 14, display: 'flex', flexDirection: 'column', gap: 10 }}>
      <strong>Get game invites by text?</strong>
      {!me.has_phone && <div style={{ fontSize: 13, color: 'var(--warning)' }}>We don't have your mobile number yet. Ask Jake to add it.</div>}
      <label style={{ display: 'flex', gap: 8, fontSize: 13, alignItems: 'flex-start', textTransform: 'none', letterSpacing: 'normal', fontWeight: 400, color: 'var(--text-primary)' }}>
        <input type="checkbox" checked={agree} onChange={e => setAgree(e.target.checked)} style={{ marginTop: 3 }} />
        <span>{CONSENT_TEXT}</span>
      </label>
      <button className="btn btn-primary" disabled={!agree || busy || !me.has_phone}
        onClick={() => call('ss_set_texting', { p_on: true, p_consent: CONSENT_TEXT, p_url: window.location.origin + '/p' }, 'Texts on')}>
        Turn on texts
      </button>
    </div>
  )
}
