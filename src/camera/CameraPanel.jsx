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
const PTS = { A: 11, '10': 10, K: 4, Q: 3, J: 2 }

export default function CameraPanel({ game, onHand }) {
  const [open, setOpen] = useState(true)
  const [big, setBig] = useState(false)
  const [ar, setAr] = useState(4 / 3)          // camera width ÷ height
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

  const media = big
    ? { width: '100%', height: 'auto', display: 'block' }
    : { width: '100%', height: 'auto', display: 'block' }
  // Box is the camera's own shape, as tall as allowed but never wider than the card
  const tall = big ? 'min(78vh, 900px)' : 'min(38vh, 320px)'
  const boxW = `min(100%, calc(${tall} * ${ar}))`
  const fresh = s && Date.now() - s.at < 15000
  const nm = p => s?.names?.[p] ?? game?.names?.[p] ?? '?'
  const hand = fresh ? s.hand : null
  const trick = hand?.tricks?.[hand.tricks.length - 1]
  const pickerId = hand?.picker ?? s?.pickerGuess ?? null
  // Running points by side, once we know who's on the picker's side
  const side = hand && pickerId && (hand.isLoner || s.partner) ? hand.tricks.filter(t => t.winner).reduce((acc, t) => {
    const pts = t.plays.reduce((n, p) => n + (PTS[p.card.slice(0, -1)] ?? 0), 0)
    const mine = t.winner === pickerId || t.winner === s.partner
    return { picker: acc.picker + (mine ? pts : 0), def: acc.def + (mine ? 0 : pts) }
  }, { picker: 0, def: 0 }) : null

  return (
    <div className="card" style={{ marginTop: 16, padding: 0, overflow: 'hidden' }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '8px 12px', fontSize: 13 }}>
        <b>📷 Live camera <span style={{ fontSize: 10, color: 'var(--warning)', fontWeight: 700 }}>MODEL TRAINING ONLY</span></b>
        <button className="btn btn-ghost btn-sm" onClick={() => setOpen(o => !o)}>{open ? 'Hide' : 'Show'}</button>
      </div>
      {open && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12, padding: '0 12px 12px', alignItems: 'flex-start' }}>
          <div onClick={() => (stream || frame) && setBig(b => !b)} title={stream || frame ? 'Tap to make bigger or smaller' : ''}
            style={{ background: '#000', borderRadius: 8, overflow: 'hidden', flex: stream || frame ? '1 1 48%' : '1 1 260px', maxWidth: stream || frame ? boxW : '100%', cursor: stream || frame ? 'zoom-in' : 'default', lineHeight: 0 }}>
            <video ref={vref} autoPlay playsInline muted onLoadedMetadata={e => e.target.videoWidth && setAr(e.target.videoWidth / e.target.videoHeight)}
              style={{ ...media, display: stream ? 'block' : 'none' }} />
            {!stream && frame && <img src={frame} alt="camera" onLoad={e => e.target.naturalWidth && setAr(e.target.naturalWidth / e.target.naturalHeight)} style={media} />}
            {!stream && !frame && (
              <div style={{ color: '#ccc', padding: 16, fontSize: 13, lineHeight: 1.4 }}>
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
          <div style={{ flex: '1 1 360px', minWidth: 0, fontSize: 14 }}>
            {!hand ? <div style={{ color: 'var(--text-muted)', padding: '6px 0' }}>No hand being tracked yet. Tricks show up here as the cards are played.</div> : (
              <>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px 16px', marginBottom: 8, color: 'var(--text-muted)', fontSize: 13 }}>
                  <span>Picker <b style={{ color: 'var(--text-primary)' }}>{pickerId ? nm(pickerId) + (s.pickerGuessed ? '?' : '') : '…'}</b></span>
                  <span>Partner <b style={{ color: 'var(--text-primary)' }}>{hand.isLoner ? 'alone' : s.partner ? nm(s.partner) : '?'}</b></span>
                  {side && <span>Points <b style={{ color: 'var(--accent, #a78bfa)' }}>{side.picker}</b> picker side · <b style={{ color: 'var(--text-primary)' }}>{side.def}</b> defenders <span style={{ fontSize: 11 }}>(+ bury)</span></span>}
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  {hand.tricks.map((t, i) => {
                    const live = i === hand.tricks.length - 1 && !t.winner
                    const pts = t.plays.reduce((n, p) => n + (PTS[p.card.slice(0, -1)] ?? 0), 0)
                    return (
                      <div key={i} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '6px 8px', borderRadius: 8,
                        background: live ? 'rgba(167,139,250,0.10)' : 'var(--bg-base, rgba(0,0,0,0.2))', border: `1px solid ${live ? 'rgba(167,139,250,0.5)' : 'var(--border)'}` }}>
                        <span style={{ width: 22, fontSize: 12, color: 'var(--text-muted)', fontWeight: 700 }}>{i + 1}</span>
                        <div style={{ display: 'flex', gap: 4, flex: 1, minHeight: 44, minWidth: 0 }}>
                          {t.plays.map(p => {
                            const won = t.winner === p.pid
                            return (
                              <span key={p.card} style={{ width: 46, flex: '0 0 46px', textAlign: 'center', background: '#fafafa', color: red(p.card) ? '#dc2626' : '#111', borderRadius: 6,
                                padding: '4px 2px 3px', fontWeight: 800, fontSize: 17, lineHeight: 1.05, boxShadow: won ? '0 0 0 3px #facc15' : 'none' }}>
                                {label(p.card)}
                                <div style={{ fontSize: 10, fontWeight: 600, color: '#555', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{nm(p.pid).split(' ')[0]}</div>
                              </span>
                            )
                          })}
                          {live && s.next && <span style={{ alignSelf: 'center', fontSize: 12, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', minWidth: 0, color: 'var(--text-muted)' }}>waiting on <b style={{ color: 'var(--text-primary)' }}>{nm(s.next)}</b>…</span>}
                        </div>
                        <div style={{ textAlign: 'right', minWidth: 70, fontSize: 12, flex: '0 0 auto' }}>
                          {t.winner ? <><div>🏆 <b>{nm(t.winner).split(' ')[0]}</b></div><div style={{ color: 'var(--text-muted)' }}>{pts} pts</div></>
                            : t.plays.length ? <span style={{ color: 'var(--text-muted)' }}>{pts} pts so far</span> : null}
                        </div>
                      </div>
                    )
                  })}
                </div>
                {!s.next && <div style={{ marginTop: 8, color: 'var(--text-secondary)' }}>Hand over: confirm the bury on the camera phone.</div>}
              </>
            )}
            {note && <div style={{ marginTop: 4, color: 'var(--success)' }}>✓ {note}</div>}
          </div>
        </div>
      )}
    </div>
  )
}
