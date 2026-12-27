// /cam?compare — the camera's read (cam_hands) next to what was really logged
// (hands), hand by hand, with every difference called out.
import { useEffect, useState } from 'react'
import { loadComparison, nightsWithCamHands } from './shadow.js'
import { cardLabel, isRed } from './rules.js'

const pts = h => (h ? h.pickerPoints : null)

export default function ComparePage({ sessionId }) {
  const [nights, setNights] = useState(null)
  const [data, setData] = useState(null)
  const [err, setErr] = useState('')
  const [open, setOpen] = useState(null)

  useEffect(() => {
    if (sessionId) loadComparison(sessionId).then(setData).catch(e => setErr(e?.message ?? String(e)))
    else nightsWithCamHands().then(setNights).catch(e => setErr(e?.message ?? String(e)))
  }, [sessionId])

  if (err) return <Shell><div style={card}>Couldn't load: {err}</div></Shell>
  if (!sessionId) {
    return (
      <Shell>
        <div style={card}>
          <div style={h2}>Nights the camera shadowed</div>
          {nights === null ? 'Loading…' : !nights.length ? 'None yet. On /cam, pick "Shadow a real game" during a real night.' : nights.map(n => (
            <div key={n.id}><a href={`/cam?compare=${n.id}`} style={{ color: 'var(--primary)' }}>{n.date}</a> · {n.count} camera hands</div>
          ))}
        </div>
      </Shell>
    )
  }
  if (!data) return <Shell><div style={card}>Loading…</div></Shell>

  const nm = p => (p ? data.names[p] ?? '?' : '—')
  const real = data.real.filter(h => h.handType !== 'pass' && h.handType !== 'fup')
  // newest camera read per hand number
  const camBy = {}
  for (const c of data.cam) camBy[c.hand_number] = c
  const nums = [...new Set([...real.map(h => h.handNumber), ...Object.keys(camBy).map(Number)])].filter(n => n != null).sort((a, b) => a - b)

  let checked = 0, exact = 0
  const rows = nums.map(n => {
    const r = real.find(h => h.handNumber === n), c = camBy[n]
    const diffs = []
    if (r && c) {
      if (r.handType === 'leaster') diffs.push('real hand was a leaster')
      else {
        if (r.picker !== c.picker_pid) diffs.push(`picker: real ${nm(r.picker)}, camera ${nm(c.picker_pid)}`)
        if ((r.isLoner ? null : r.partner) !== (c.is_alone ? null : c.partner_pid)) diffs.push(`partner: real ${r.isLoner ? 'alone' : nm(r.partner)}, camera ${c.is_alone ? 'alone' : nm(c.partner_pid)}`)
        if (pts(r) !== c.picker_points) diffs.push(`points: real ${pts(r)}, camera ${c.picker_points}`)
        const bad = Object.keys({ ...r.scores, ...c.scores }).filter(p => (r.scores?.[p] ?? 0) !== (c.scores?.[p] ?? 0))
        if (bad.length) diffs.push('scores: ' + bad.map(p => `${nm(p)} ${r.scores?.[p] ?? 0} vs ${c.scores?.[p] ?? 0}`).join(', '))
      }
      checked++; if (!diffs.length) exact++
    }
    return { n, r, c, diffs }
  })

  return (
    <Shell>
      <div style={card}>
        <div style={h2}>{data.session?.date}: camera vs real</div>
        <div style={{ fontSize: 14 }}>{checked ? <><b>{exact} of {checked}</b> hands the camera got exactly right.</> : 'No hands to compare yet.'}</div>
        <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>All-pass hands and F-Ups aren't camera-scored, so they're left out.</div>
      </div>
      {rows.map(({ n, r, c, diffs }) => (
        <div key={n} style={{ ...card, borderColor: !r || !c ? 'var(--border)' : diffs.length ? 'var(--danger)' : 'var(--success)' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', fontWeight: 700 }}>
            <span>Hand #{n}</span>
            <span style={{ color: !r || !c ? 'var(--text-muted)' : diffs.length ? 'var(--danger)' : 'var(--success)' }}>
              {!c ? 'no camera read' : !r ? 'no real hand' : diffs.length ? `${diffs.length} difference${diffs.length > 1 ? 's' : ''}` : '✓ match'}
            </span>
          </div>
          <div style={{ fontSize: 13, color: 'var(--text-secondary)', marginTop: 4 }}>
            {r && r.handType !== 'leaster' && <div>Real: {nm(r.picker)} picked, {r.isLoner ? 'alone' : `partner ${nm(r.partner)}`}, {pts(r)} pts</div>}
            {c && <div>Camera: {nm(c.picker_pid)}{c.picker_source === 'camera' ? ' (guessed)' : ''} picked, {c.is_alone ? 'alone' : `partner ${nm(c.partner_pid)}`}, {c.picker_points} pts{c.flags?.length ? ` · ${c.flags.length} flag${c.flags.length > 1 ? 's' : ''}` : ''}</div>}
          </div>
          {diffs.map(d => <div key={d} style={{ fontSize: 13, color: 'var(--danger)' }}>• {d}</div>)}
          {c && <button className="btn btn-sm btn-ghost" style={{ marginTop: 4 }} onClick={() => setOpen(open === n ? null : n)}>{open === n ? 'Hide' : 'Show'} every card</button>}
          {c && open === n && (
            <div style={{ marginTop: 6, fontSize: 13 }}>
              {(c.tricks ?? []).map(t => (
                <div key={t.n} style={{ display: 'flex', gap: 4, alignItems: 'center', flexWrap: 'wrap', marginBottom: 4 }}>
                  <span style={{ width: 54, color: 'var(--text-muted)' }}>Trick {t.n}</span>
                  {t.plays.map(p => (
                    <span key={p.card} title={`${p.source ?? ''}${p.conf ? ' ' + Math.round(p.conf * 100) + '%' : ''}`}
                      style={{ background: '#fafafa', color: isRed(p.card) ? '#dc2626' : '#111', borderRadius: 5, padding: '1px 5px', fontWeight: 700 }}>
                      {cardLabel(p.card)} <span style={{ fontSize: 10, color: '#555', fontWeight: 500 }}>{nm(p.pid).slice(0, 6)}</span>
                    </span>
                  ))}
                  <span>→ <b>{nm(t.winner)}</b> ({t.points})</span>
                </div>
              ))}
              <div>Bury: {(c.bury ?? []).map(cardLabel).join(' ')}{c.video ? ` · video ${c.video.file} at ${c.video.start_s}s` : ''}</div>
            </div>
          )}
        </div>
      ))}
      <a href="/cam?compare" style={{ color: 'var(--primary)', fontSize: 13 }}>← All nights</a>
    </Shell>
  )
}

function Shell({ children }) {
  return (
    <div style={{ minHeight: '100vh', background: 'var(--bg-base)', color: 'var(--text-primary)', padding: 14, display: 'flex', flexDirection: 'column', gap: 12, maxWidth: 820, margin: '0 auto' }}>
      <div style={{ fontSize: 20, fontWeight: 800 }}>📷 Camera vs real</div>
      {children}
    </div>
  )
}
const card = { background: 'var(--bg-surface)', border: '1px solid var(--border)', borderRadius: 12, padding: 12 }
const h2 = { fontWeight: 700, marginBottom: 6 }
