// EXPERIMENTAL (practice copy only): the camera phone's live view inside Game
// Night, under the score totals. Shows the video with what it's tracking drawn
// on, and the trick in progress. It also links the game to the camera phone:
// it tells /cam who's seated and who deals, and logs the hands the camera
// scores into this game, the same way + Log Hand does.
import { useEffect, useRef, useState } from 'react'
import { startViewer, watchState, sendGame, watchHands } from './liveLink.js'

const SYM = { C: '♣', S: '♠', H: '♥', D: '♦' }
const label = c => c.slice(0, -1) + SYM[c.slice(-1)]
const red = c => /[HD]$/.test(c)

export default function CameraPanel({ game, onHand }) {
  const [open, setOpen] = useState(true)
  const [stream, setStream] = useState(null)
  const [status, setStatus] = useState('waiting')
  const [s, setS] = useState(null)
  const [note, setNote] = useState('')
  const [frame, setFrame] = useState(null)
  const vref = useRef(null)
  const gameRef = useRef(game); gameRef.current = game
  const onHandRef = useRef(onHand); onHandRef.current = onHand

  useEffect(() => watchState(setS), [])
  useEffect(() => (open ? startViewer({ onStream: setStream, onStatus: setStatus, onFrame: setFrame }) : undefined), [open])
  useEffect(() => { if (vref.current) vref.current.srcObject = stream }, [stream, open])

  // Tell the camera phone about this game, now and every few seconds
  const gameKey = game ? JSON.stringify(game) : ''
  useEffect(() => {
    if (!game) return
    const stop = sendGame(() => gameRef.current)
    return stop
  }, [gameKey]) // eslint-disable-line react-hooks/exhaustive-deps

  // Hands scored by the camera → this game
  useEffect(() => watchHands(async msg => {
    const g = gameRef.current
    if (!g || msg.sessionId !== g.sessionId) return { ok: false, error: 'That game is not open here' }
    try {
      await onHandRef.current(msg.hand)
      setNote(`Camera logged hand #${g.handNumber}`)
      return { ok: true, handNumber: g.handNumber }
    } catch (e) { return { ok: false, error: e?.message ?? String(e) } }
  }), [])

  const fresh = s && Date.now() - s.at < 15000
  const nm = p => s?.names?.[p] ?? game?.names?.[p] ?? '?'
  const hand = fresh ? s.hand : null
  const trick = hand?.tricks?.[hand.tricks.length - 1]
  const done = hand?.tricks?.filter(t => t.winner) ?? []

  return (
    <div className="card" style={{ marginTop: 16, padding: 0, overflow: 'hidden' }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '8px 12px', fontSize: 13 }}>
        <b>📷 Live camera <span style={{ fontSize: 10, color: 'var(--warning)', fontWeight: 700 }}>PRACTICE</span></b>
        <button className="btn btn-ghost btn-sm" onClick={() => setOpen(o => !o)}>{open ? 'Hide' : 'Show'}</button>
      </div>
      {open && (
        <>
          <div style={{ background: '#000', minHeight: 60 }}>
            {status === 'live' && stream && null}
            <video ref={vref} autoPlay playsInline muted style={{ width: '100%', maxHeight: '55vh', objectFit: 'contain', display: stream ? 'block' : 'none' }} />
            {!stream && frame && <img src={frame} alt="camera" style={{ width: '100%', maxHeight: '55vh', objectFit: 'contain', display: 'block' }} />}
            {!stream && !frame && (
              <div style={{ color: '#ccc', padding: 16, fontSize: 13 }}>
                {status === 'unsupported' ? 'This browser can’t show live video.'
                  : status === 'frames' ? 'Your network blocks direct video, so switching to the backup route…'
                  : status === 'failed' ? <>Found the camera phone but the video couldn't get through. Put the phone and this screen on the <b>same Wi-Fi</b> (not cellular), then reload.</>
                  : status === 'lost' ? 'Lost the camera phone. Reconnecting…'
                  : status === 'retrying-plain' ? 'The picture came through black, so I asked the phone for its plain camera. One moment…'
                  : status === 'connecting' ? 'Found the camera phone. Connecting the video…'
                  : fresh ? 'The camera phone is running, waiting for its video…'
                  : <>No camera phone yet. On your phone open <b>{window.location.host}/cam</b>, tap <b>Start camera</b> and leave the screen on. It picks up these players by itself.</>}
              </div>
            )}
          </div>
          <div style={{ padding: '8px 12px', fontSize: 13 }}>
            {!hand ? <div style={{ color: 'var(--text-muted)' }}>No hand being tracked yet.</div> : (
              <>
                <div style={{ display: 'flex', justifyContent: 'space-between', gap: 6, color: 'var(--text-muted)' }}>
                  <span>Picker <b style={{ color: 'var(--text-primary)' }}>{hand.picker ? nm(hand.picker) + (s.pickerGuessed ? '?' : '') : '…'}</b></span>
                  <span>Partner <b style={{ color: 'var(--text-primary)' }}>{hand.isLoner ? 'alone' : s.partner ? nm(s.partner) : '?'}</b></span>
                </div>
                <div style={{ display: 'flex', gap: 6, margin: '6px 0', minHeight: 38 }}>
                  {trick?.plays.map(p => (
                    <span key={p.card} style={{ background: '#fafafa', color: red(p.card) ? '#dc2626' : '#111', borderRadius: 6,
                      padding: '3px 6px', fontWeight: 700, fontSize: 16, textAlign: 'center', lineHeight: 1.05 }}>
                      {label(p.card)}<div style={{ fontSize: 9, fontWeight: 500, color: '#555' }}>{nm(p.pid).slice(0, 8)}</div>
                    </span>
                  ))}
                </div>
                <div style={{ color: 'var(--text-secondary)' }}>
                  {s.next ? <>Next: <b>{nm(s.next)}</b> · trick {hand.tricks.length} of 6</> : 'Hand over: confirm on the camera phone'}
                  {done.length > 0 && <> · last trick to <b>{nm(done[done.length - 1].winner)}</b></>}
                </div>
              </>
            )}
            {note && <div style={{ marginTop: 4, color: 'var(--success)' }}>✓ {note}</div>}
          </div>
        </>
      )}
    </div>
  )
}
