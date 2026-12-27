// EXPERIMENTAL: camera window in the lower-right corner of Game Night.
// Shows the camera phone's live video (with what it's tracking drawn on) and
// the current trick, so you can check it as you play. View only: it never
// changes the real game or scores.
import { useEffect, useRef, useState } from 'react'
import { startViewer, watchState } from './liveLink.js'

const OPEN_KEY = 'shed_cam_corner_open'
const SYM = { C: '♣', S: '♠', H: '♥', D: '♦' }
const label = c => c.slice(0, -1) + SYM[c.slice(-1)]
const red = c => /[HD]$/.test(c)

export default function CameraCorner({ noGame = false }) {
  const [open, setOpen] = useState(() => localStorage.getItem(OPEN_KEY) === '1')
  const [big, setBig] = useState(false)
  const [stream, setStream] = useState(null)
  const [status, setStatus] = useState('waiting')
  const [s, setS] = useState(null)
  const vref = useRef(null)

  useEffect(() => { localStorage.setItem(OPEN_KEY, open ? '1' : '0') }, [open])
  useEffect(() => (open ? watchState(setS) : undefined), [open])
  useEffect(() => (open ? startViewer({ onStream: setStream, onStatus: setStatus }) : undefined), [open])
  useEffect(() => { if (vref.current) vref.current.srcObject = stream }, [stream, open])

  // With a game running, sit above the Log Hand / F-Up buttons
  const pos = { position: 'fixed', right: 24, bottom: noGame ? 24 : 170, zIndex: 99 }
  if (!open) {
    return (
      <button className="btn btn-sm" style={{ ...pos, borderRadius: 999, boxShadow: '0 4px 16px rgba(0,0,0,0.4)' }} onClick={() => setOpen(true)}>
        📷 Camera
      </button>
    )
  }

  const fresh = s && Date.now() - s.at < 15000
  const nm = p => s?.names?.[p] ?? '?'
  const hand = fresh ? s.hand : null
  const trick = hand?.tricks?.[hand.tricks.length - 1]
  const done = hand?.tricks?.filter(t => t.winner) ?? []
  return (
    <div style={{ ...pos, width: big ? 'min(92vw, 820px)' : 300, background: 'var(--bg-elevated)', border: '1px solid var(--border)',
      borderRadius: 12, boxShadow: '0 8px 30px rgba(0,0,0,0.5)', overflow: 'hidden', fontSize: 13 }}>
      <div style={{ position: 'relative', background: '#000', minHeight: 60 }} onClick={() => setBig(b => !b)}>
        <video ref={vref} autoPlay playsInline muted style={{ width: '100%', display: stream ? 'block' : 'none' }} />
        {!stream && (
          <div style={{ color: '#ccc', padding: 14, fontSize: 12 }}>
            {status === 'unsupported' ? 'This browser can’t show live video.'
              : status === 'lost' ? 'Lost the camera phone. Reconnecting…'
              : status === 'connecting' ? 'Connecting…'
              : 'Waiting for the camera phone. Open /cam on it.'}
          </div>
        )}
        <button className="btn btn-sm btn-ghost" onClick={e => { e.stopPropagation(); setOpen(false) }}
          style={{ position: 'absolute', top: 4, right: 4, background: 'rgba(0,0,0,0.55)', color: '#fff', padding: '2px 8px' }}>✕</button>
        <span style={{ position: 'absolute', top: 6, left: 8, fontSize: 10, color: '#fff', background: 'rgba(0,0,0,0.55)', padding: '1px 6px', borderRadius: 6 }}>
          PRACTICE · {big ? 'tap to shrink' : 'tap to enlarge'}
        </span>
      </div>
      <div style={{ padding: '8px 10px' }}>
        {!hand ? <div style={{ color: 'var(--text-muted)' }}>No hand being tracked yet.</div> : (
          <>
            <div style={{ display: 'flex', justifyContent: 'space-between', gap: 6, color: 'var(--text-muted)' }}>
              <span>Picker <b style={{ color: 'var(--text-primary)' }}>{hand.picker ? nm(hand.picker) + (s.pickerGuessed ? '?' : '') : '…'}</b></span>
              <span>Partner <b style={{ color: 'var(--text-primary)' }}>{hand.isLoner ? 'alone' : s.partner ? nm(s.partner) : '?'}</b></span>
            </div>
            <div style={{ display: 'flex', gap: 4, margin: '6px 0', minHeight: 34 }}>
              {trick?.plays.map(p => (
                <span key={p.card} title={nm(p.pid)} style={{ background: '#fafafa', color: red(p.card) ? '#dc2626' : '#111', borderRadius: 6,
                  padding: '3px 5px', fontWeight: 700, textAlign: 'center', lineHeight: 1.05 }}>
                  {label(p.card)}<div style={{ fontSize: 9, fontWeight: 500, color: '#555' }}>{nm(p.pid).slice(0, 7)}</div>
                </span>
              ))}
            </div>
            <div style={{ color: 'var(--text-secondary)' }}>
              {s.next ? <>Next: <b>{nm(s.next)}</b> · trick {hand.tricks.length} of 6</> : 'Hand over, confirm on the phone'}
              {done.length > 0 && <> · last trick to <b>{nm(done[done.length - 1].winner)}</b></>}
            </div>
          </>
        )}
      </div>
    </div>
  )
}
