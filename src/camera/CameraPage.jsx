// /cam — EXPERIMENTAL camera scoring (practice mode).
// A phone looks down at the table, shows the live video, records it, tracks
// hands, and reads cards (on-device model when trained, else tap entry). The
// rules engine works out who plays next and scores the hand. Results go to a
// practice scoreboard kept on this phone only: nothing is written to the
// database or the real game.
import { useEffect, useMemo, useRef, useState, useCallback } from 'react'
import { supabase } from '../supabase.js'
import { getSitOuts } from '../utils/dealer.js'
import { calculateHandScores, getTierLabel, getMultiplier } from '../utils/scoring.js'
import {
  DECK, TRUMP_ORDER, cardLabel, isRed, newHand, playCard, undoPlay, expectedPlayer, currentTrick,
  correctRead, impossibleReason, partnerOf, inferredBury, handResult, isHandOver, sumPoints, seenCards,
  effSuit, jackQuestion, resolveJack, playedBy, autoJack,
} from './rules.js'
import { createPickerWatcher } from './pickerGuess.js'
import { createHandTracker, armAngle, seatForAngle, defaultSeatAngles } from './handTracker.js'
import { createCardDetector } from './cardDetector.js'
import { createMotionWatch, SETTLE_MS, cropJpeg, loadCost, addCost, saveCost, putExample, patchExamples, countExamples, exportExamples } from './autoRead.js'
import { startPublisher, startViewer, watchState, STATE, watchGame, sendHand } from './liveLink.js'
import { activeRealNights, realGameLink, saveCamHand } from './shadow.js'
import { teachPlan } from './teach.js'
import TeachPrompt from './TeachPrompt.jsx'
import ComparePage from './ComparePage.jsx'

const STORE = 'shed_cam_practice_v1'
const LENS_KEY = 'shed_cam_lens'
const WIDE = /ultra ?wide|0[.,]5|wide.?angle/i
const FRONT = /front|user|facetime|selfie/i
const APP_VERSION = 'cam-proto-5'
const CENTER_R = 0.22          // a hand this close to frame centre is "reaching in"
const STABLE_RUNS = 3          // detector must see a new card this many runs in a row
const AUTO_SCORE = 0.6         // auto-accept a corrected read above this
const CLAUDE_SURE = 0.8        // auto-play a Claude read at or above this confidence
const MAX_READS = 70           // automatic Claude reads per hand, at most
const WHITE_GAIN = 0.0025      // share of the middle that must turn card-face white before a photo
const load = () => { try { return JSON.parse(localStorage.getItem(STORE)) ?? {} } catch { return {} } }

export default function CameraPage() {
  const q = new URLSearchParams(window.location.search)
  if (q.has('compare')) return <ComparePage sessionId={q.get('compare') || null} />
  return q.has('watch') ? <WatchView /> : <CameraScorer />
}

// ─────────────────────────────────────────────────────────────────────────────
function CameraScorer() {
  const saved = useMemo(load, [])
  const [roster, setRoster] = useState([])
  const [seats, setSeats] = useState(saved.seats ?? [])           // clockwise seat order (player ids or typed names)
  const [names, setNames] = useState(saved.names ?? {})           // id → display name
  const [dealerIdx, setDealerIdx] = useState(saved.dealerIdx ?? 0)
  const [practice, setPractice] = useState(saved.practice ?? [])  // scored practice hands
  const [seatAngles, setSeatAngles] = useState(saved.seatAngles ?? null)
  const [phase, setPhase] = useState('setup')

  useEffect(() => {
    localStorage.setItem(STORE, JSON.stringify({ seats, names, dealerIdx, practice, seatAngles }))
  }, [seats, names, dealerIdx, practice, seatAngles])

  useEffect(() => {
    if (!supabase) return
    supabase.from('players_public').select('id, first_name, last_name').then(({ data }) => {
      if (data) setRoster(data.map(r => ({ id: r.id, name: [r.first_name, r.last_name?.[0]].filter(Boolean).join(' ') }))
        .sort((a, b) => a.name.localeCompare(b.name)))
    })
  }, [])

  // A game open in the practice app (Game Night) on any screen: use its players,
  // dealer and multipliers, and log scored hands into it. Sticky once seen, so a
  // missed update never reshuffles a hand in progress.
  const [link, setLink] = useState(null), [useLink, setUseLink] = useState(true), [now, setNow] = useState(Date.now())
  const useLinkRef = useRef(useLink); useLinkRef.current = useLink
  const [nights, setNights] = useState([]), [shadow, setShadow] = useState(null)
  const shadowRef = useRef(null); shadowRef.current = shadow
  useEffect(() => watchGame(g => { if (useLinkRef.current && !shadowRef.current) setLink(prev => (prev && JSON.stringify({ ...prev, at: 0 }) === JSON.stringify({ ...g, at: 0 }) ? { ...prev, at: g.at } : g)) }), [])
  useEffect(() => { const id = setInterval(() => setNow(Date.now()), 2000); return () => clearInterval(id) }, [])
  // Shadow a REAL night (read-only): follow its players and dealer as hands are
  // logged in the real app; the camera's reads go to cam_hands for comparison
  useEffect(() => { activeRealNights().then(setNights).catch(() => {}) }, [])
  useEffect(() => {
    if (!shadow) return
    let stop = false
    const pull = () => realGameLink(shadow).then(g => { if (!stop) setLink(prev => (prev && JSON.stringify({ ...prev, at: 0 }) === JSON.stringify({ ...g, at: 0 }) ? { ...prev, at: g.at } : g)) }).catch(() => {})
    pull(); const id = setInterval(pull, 8000)
    return () => { stop = true; clearInterval(id) }
  }, [shadow])
  const linked = useLink ? link : null
  const linkStale = linked && now - linked.at > (linked.shadow ? 30000 : 12000)

  const nameOf = id => linked?.names?.[id] ?? names[id] ?? id
  const sitOuts = getSitOuts(seats, [], dealerIdx)
  // Clockwise from the dealer's left, skipping anyone sitting out: the 5 dealt in
  const order = linked ? linked.order
    : seats.length ? seats.map((_, i) => seats[(dealerIdx + 1 + i) % seats.length]).filter(p => !sitOuts.includes(p)) : []

  if (phase === 'setup') {
    return <Setup {...{ roster, seats, setSeats, names, setNames, dealerIdx, setDealerIdx, nameOf, practice, setPractice, linked, linkStale, nights }}
      onShadow={n => { setShadow(n); setUseLink(true); setLink(null) }}
      onUnlink={() => { setUseLink(false); setLink(null); setShadow(null) }} onRelink={() => setUseLink(true)} canRelink={!useLink}
      onStart={() => setPhase('live')} />
  }
  return <Live {...{ order, seats: linked ? linked.players : seats, dealerIdx, nameOf, seatAngles, setSeatAngles, practice, linked, linkStale }}
    onBack={() => setPhase('setup')}
    onScored={hand => { setPractice(p => [...p, hand]); setDealerIdx(i => (i + 1) % seats.length) }} />
}

// ─────────────────────────────────────────────────────────────────────────────
function Setup({ roster, seats, setSeats, names, setNames, dealerIdx, setDealerIdx, nameOf, practice, setPractice, onStart, linked, linkStale, onUnlink, onRelink, canRelink, nights, onShadow }) {
  const [typed, setTyped] = useState('')
  const add = (id, name) => {
    if (seats.includes(id) || seats.length >= 7) return
    setSeats([...seats, id]); setNames({ ...names, [id]: name })
  }
  const move = (i, d) => {
    const j = i + d; if (j < 0 || j >= seats.length) return
    const s = [...seats]; [s[i], s[j]] = [s[j], s[i]]; setSeats(s)
  }
  const totals = practiceTotals(practice)
  if (linked) {
    return (
      <div style={page}>
        <Header />
        <div style={{ ...card, borderColor: 'var(--success)' }}>
          <div style={h2}>{linked.shadow ? <>Shadowing the REAL game of {linked.date}</> : <>Linked to tonight's practice game</>}{linkStale ? ' (not heard from it lately)' : ''}</div>
          <div style={{ fontSize: 14, marginBottom: 6 }}>Dealer <b>{nameOf(linked.dealer)}</b>, next up is hand #{linked.handNumber}.</div>
          <div style={{ fontSize: 14 }}>Dealt in, in play order: {linked.order.map(nameOf).join(', ')}{linked.sitOuts.length ? ` · sitting out: ${linked.sitOuts.map(nameOf).join(', ')}` : ''}</div>
          <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 6 }}>
            {linked.shadow
              ? 'Keep logging hands in the real app as usual. The camera only keeps its own copy (cam_hands) to compare. It follows the dealer as you log hands.'
              : 'Scored hands go straight into that game\'s ledger. Change players or the dealer there.'}
          </div>
        </div>
        <button className="btn btn-primary btn-lg" onClick={onStart} style={{ width: '100%' }}>Start camera</button>
        <button className="btn btn-sm btn-ghost" onClick={onUnlink}>Use my own seats instead</button>
      </div>
    )
  }
  return (
    <div style={page}>
      <Header />
      {nights?.length > 0 && (
        <div style={{ ...card, borderColor: 'var(--primary)' }}>
          <div style={h2}>Shadow a real game</div>
          <div style={{ fontSize: 13, color: 'var(--text-muted)', marginBottom: 8 }}>Score along with tonight's real game. Nothing changes in it: the camera keeps its own copy to compare.</div>
          {nights.map(n => (
            <button key={n.id} className="btn btn-sm" style={{ marginRight: 6, marginBottom: 6 }} onClick={() => onShadow(n)}>
              {n.date}: {(n.seat_order ?? []).map(p => n.names[p] ?? '?').join(', ')}
            </button>
          ))}
        </div>
      )}
      {canRelink && <button className="btn btn-sm" onClick={onRelink}>Link to the practice game again</button>}
      <a href="/cam?compare" style={{ fontSize: 13, color: 'var(--primary)' }}>Compare camera vs real →</a>
      <div style={{ fontSize: 13, color: 'var(--text-muted)' }}>Tip: start a game in the practice app's Game Night and this page picks up the players by itself.</div>
      <div style={card}>
        <div style={h2}>1. Seats, clockwise round the table</div>
        <div style={{ fontSize: 13, color: 'var(--text-muted)', marginBottom: 8 }}>5 to 7 players. Tap 🍆 to set the dealer.</div>
        {seats.map((id, i) => (
          <div key={id} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '4px 0' }}>
            <span style={{ width: 22, color: 'var(--text-muted)' }}>{i + 1}</span>
            <span style={{ flex: 1, fontWeight: 600 }}>{nameOf(id)}</span>
            <button className="btn btn-sm btn-ghost" onClick={() => setDealerIdx(i)} style={{ opacity: i === dealerIdx ? 1 : 0.3 }}>🍆</button>
            <button className="btn btn-sm btn-ghost" onClick={() => move(i, -1)}>↑</button>
            <button className="btn btn-sm btn-ghost" onClick={() => move(i, 1)}>↓</button>
            <button className="btn btn-sm btn-ghost" onClick={() => { setSeats(seats.filter(s => s !== id)); if (dealerIdx >= seats.length - 1) setDealerIdx(0) }}>✕</button>
          </div>
        ))}
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 10 }}>
          {roster.filter(p => !seats.includes(p.id)).map(p => (
            <button key={p.id} className="btn btn-sm" onClick={() => add(p.id, p.name)}>{p.name}</button>
          ))}
        </div>
        <div style={{ display: 'flex', gap: 6, marginTop: 10 }}>
          <input value={typed} onChange={e => setTyped(e.target.value)} placeholder="Or type a name"
            style={{ flex: 1, padding: 8, borderRadius: 8, border: '1px solid var(--border)', background: 'var(--bg-input)', color: 'var(--text-primary)' }} />
          <button className="btn btn-sm" onClick={() => { if (typed.trim()) { add('n:' + typed.trim(), typed.trim()); setTyped('') } }}>Add</button>
        </div>
      </div>
      <button className="btn btn-primary btn-lg" disabled={seats.length < 5} onClick={onStart} style={{ width: '100%' }}>
        {seats.length < 5 ? `Add ${5 - seats.length} more` : 'Start camera'}
      </button>
      {practice.length > 0 && (
        <div style={card}>
          <div style={h2}>Practice scoreboard ({practice.length} hands)</div>
          {Object.entries(totals).sort((a, b) => b[1] - a[1]).map(([pid, v]) => (
            <div key={pid} style={{ display: 'flex', justifyContent: 'space-between' }}><span>{nameOf(pid)}</span><b style={{ color: v >= 0 ? 'var(--success)' : 'var(--danger)' }}>{v > 0 ? '+' : ''}{v}</b></div>
          ))}
          <button className="btn btn-sm btn-ghost" style={{ marginTop: 8 }} onClick={() => { if (window.confirm('Clear the practice scoreboard?')) setPractice([]) }}>Clear practice hands</button>
        </div>
      )}
    </div>
  )
}

// ─────────────────────────────────────────────────────────────────────────────
function Live({ order, seats, dealerIdx, nameOf, seatAngles, setSeatAngles, practice, linked, linkStale, onBack, onScored }) {
  const videoRef = useRef(null), canvasRef = useRef(null), streamRef = useRef(null)
  const trackerRef = useRef(null), detectorRef = useRef(null)
  const recorderRef = useRef(null), chunksRef = useRef([])
  const lastArmRef = useRef(null), stableRef = useRef({})
  const handRef = useRef(null)
  const mixRef = useRef(null), mixStreamRef = useRef(null), publisherRef = useRef(null)
  const [aspect, setAspect] = useState('16 / 9')
  const [screens, setScreens] = useState(0)           // other screens showing this camera
  const screensRef = useRef(0); screensRef.current = screens
  const [saver, setSaver] = useState(false)           // black screen: much cooler, saves battery
  const saverRef = useRef(false); saverRef.current = saver

  const [status, setStatus] = useState({ cam: 'starting', hands: 'loading', cards: 'loading' })
  const [hand, setHand] = useState(() => newHand({ order }))
  const [guess, setGuess] = useState(null)              // camera's picker guess { pid, strong }
  const [jackAnswer, setJackAnswer] = useState(null)    // 'alone' | 'JH' | 'JS' | 'JC' when the picker held J♦
  const [lenses, setLenses] = useState([])              // back cameras the phone offers
  const [lens, setLens] = useState(() => localStorage.getItem(LENS_KEY) || '')
  const [zoom, setZoom] = useState(null)                // { min, max, value } when the camera supports zoom
  const watcherRef = useRef(createPickerWatcher())
  const [suggest, setSuggest] = useState([])            // unsure reads to tap
  const [flag, setFlag] = useState(null)                // out-of-turn warning
  const [recording, setRecording] = useState(false)
  const [videoUrl, setVideoUrl] = useState(null)
  const [calib, setCalib] = useState(null)              // { i, angles } while calibrating
  const [cloud, setCloud] = useState({ busy: false, note: '' })
  const [bury, setBury] = useState(null)
  const [send, setSend] = useState({ busy: false, error: '', done: '' })
  const [resetN, setResetN] = useState(0)
  const [extras, setExtras] = useState({ blitzes: {}, crackers: [], recrackers: [] })
  const [blitzHint, setBlitzHint] = useState(null)      // { pid, color } when the model sees two queens shown
  // Claude reads each card as it lands; every photo is kept as a training example
  const [auto, setAuto] = useState(() => localStorage.getItem('shed_cam_auto') !== '0')
  const [tier, setTier] = useState(() => localStorage.getItem('shed_cam_tier') || 'sonnet')
  const [cost, setCost] = useState(loadCost)
  const [exCount, setExCount] = useState(0)
  const autoRef = useRef(auto); autoRef.current = auto
  const guessRef = useRef(guess); guessRef.current = guess
  const whiteBaseRef = useRef(1), whiteNowRef = useRef(0)
  const [autoStatus, setAutoStatus] = useState('')
  const autoStatusRef = useRef('')
  const showAuto = v => { if (autoStatusRef.current !== v) { autoStatusRef.current = v; setAutoStatus(v) } }
  const tierRef = useRef(tier); tierRef.current = tier
  const motionRef = useRef(null), cloudBusyRef = useRef(false), lastReadRef = useRef(0), readsRef = useRef(0)
  const handKeyRef = useRef(crypto.randomUUID())   // ties this hand's photos (cam_photos) to its cam_hands row
  // Teach mode: { key, plan, i, phase: 'bg' | 'place' | 'clear' | 'done', bgWhite, saved, since }
  const [teach, setTeach] = useState(null)
  const teachRef = useRef(null); teachRef.current = teach
  const pendingExRef = useRef(null), handExRef = useRef([]), readCardsRef = useRef(null)
  useEffect(() => { countExamples().then(n => setExCount(n || 0)) }, [])
  const metaRef = useRef({}), flagsRef = useRef([]), startedRef = useRef(null), recStartRef = useRef(null)
  handRef.current = hand
  const calibRef = useRef(calib); calibRef.current = calib

  const angles = seatAngles ?? defaultSeatAngles(seats)
  const anglesRef = useRef(angles); anglesRef.current = angles
  const calibratedRef = useRef(false); calibratedRef.current = Boolean(seatAngles)
  const orderRef = useRef(order); orderRef.current = order
  const nameRef = useRef(nameOf); nameRef.current = nameOf
  const dealer = seats[dealerIdx]
  const dealerRef = useRef(dealer); dealerRef.current = dealer

  // New dealer after a saved hand → fresh hand with the new order (camera keeps running)
  const orderKey = order.join()
  useEffect(() => {
    setHand(newHand({ order })); setBury(null); setFlag(null); setSuggest([]); setGuess(null); setJackAnswer(null)
    setExtras({ blitzes: {}, crackers: [], recrackers: [] }); setBlitzHint(null); metaRef.current = {}; flagsRef.current = []; startedRef.current = new Date()
    readsRef.current = 0; handExRef.current = []; pendingExRef.current = null; handKeyRef.current = crypto.randomUUID()
    watcherRef.current.reset()
  }, [orderKey, practice.length, resetN]) // eslint-disable-line react-hooks/exhaustive-deps

  // Refresh the picker guess until the first card is played
  useEffect(() => {
    const id = setInterval(() => {
      if (seenCards(handRef.current).length) return
      const g = watcherRef.current.guess({ order: orderRef.current, dealer: dealerRef.current })
      setGuess(prev => (prev?.pid === g?.pid && prev?.strong === g?.strong ? prev : g))
    }, 500)
    return () => clearInterval(id)
  }, [])

  // Live feed for other screens (Supabase broadcast: no tables, nothing stored)
  const channelRef = useRef(null), cmdRef = useRef(null)
  useEffect(() => {
    if (!supabase) return
    const ch = supabase.channel(STATE)
    ch.on('broadcast', { event: 'cmd' }, ({ payload }) => cmdRef.current?.(payload))   // remote controls from Game Night
    ch.subscribe(); channelRef.current = ch
    // Video + overlay to the app's camera window and /cam?watch
    // Small JPEG of what's on screen, for screens whose network blocks direct video
    const shot = document.createElement('canvas')
    const getFrame = () => {
      const src = mixRef.current
      if (!src?.width) return null
      shot.width = 480; shot.height = Math.round(480 * src.height / src.width)
      shot.getContext('2d').drawImage(src, 0, 0, shot.width, shot.height)
      return shot.toDataURL('image/jpeg', 0.55)
    }
    const pub = startPublisher(raw => (raw ? streamRef.current : mixStreamRef.current ?? streamRef.current), getFrame)
    publisherRef.current = pub
    const cid = setInterval(() => setScreens(pub.count?.() ?? 0), 2000)
    const id = setInterval(() => sendStateRef.current?.(), 3000)   // so screens that join late catch up
    return () => { clearInterval(id); clearInterval(cid); pub.stop(); supabase.removeChannel(ch) }
  }, [])
  const sendState = () => channelRef.current?.send({ type: 'broadcast', event: 'state', payload: {
    names: Object.fromEntries(order.map(p => [p, nameOf(p)])), hand: { ...hand, picker: hand.picker ?? guess?.pid ?? null },
    pickerGuessed: !hand.picker && Boolean(guess), next: expectedPlayer(hand), partner: hand.isLoner ? null : partnerOf({ ...hand, picker: hand.picker ?? guess?.pid }) ?? (!hand.picker && !guess ? playedBy(hand, 'JD') : null),
    practice: practice.length, at: Date.now(),
    ctl: ctlRef.current?.() ?? null,
  } })
  const sendStateRef = useRef(sendState); sendStateRef.current = sendState
  const ctlRef = useRef(null)
  useEffect(() => { sendState() }, [hand, guess, suggest, cloud, autoStatus, cost, saver, auto, tier, bury, jackAnswer, send, calib, status, seatAngles, teach]) // eslint-disable-line react-hooks/exhaustive-deps

  // Keep the phone awake: if its screen locks, the camera and the video to other screens stop
  useEffect(() => {
    let lock = null
    const get = () => { if (document.visibilityState === 'visible') navigator.wakeLock?.request('screen').then(l => { lock = l }).catch(() => {}) }
    get(); document.addEventListener('visibilitychange', get)
    return () => { document.removeEventListener('visibilitychange', get); lock?.release?.().catch(() => {}) }
  }, [])

  // Camera + models
  useEffect(() => {
    let stop = false, raf = 0, lastDet = 0, lastMotion = 0, lastTick = 0
    ;(async () => {
      try {
        await openCamera(lens)
        if (stop) { streamRef.current?.getTracks().forEach(t => t.stop()); return }
        // Labels show only after permission. Prefer the ultra-wide (0.5x) lens the first time.
        const cams = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'videoinput')
        setLenses(cams)
        const wide = cams.find(d => WIDE.test(d.label) && !FRONT.test(d.label))
        if (!lens && wide && wide.deviceId !== currentDeviceId()) await openCamera(wide.deviceId)
      } catch (e) { setStatus(s => ({ ...s, cam: 'error: ' + (e?.message ?? e) })); return }
      createHandTracker().then(t => { trackerRef.current = t; setStatus(s => ({ ...s, hands: 'on' })) })
        .catch(e => setStatus(s => ({ ...s, hands: 'off (' + (e?.message ?? 'could not load') + ')' })))
      createCardDetector().then(d => { detectorRef.current = d; setStatus(s => ({ ...s, cards: d ? 'model on' : 'tap entry (no model yet)' })) })
        .catch(e => setStatus(s => ({ ...s, cards: 'tap entry (' + (e?.message ?? e) + ')' })))

      const loop = async ts => {
        if (stop) return
        const v = videoRef.current, c = canvasRef.current
        // Cool + battery: work ~10×/s (5×/s in saver mode), not every screen refresh
        if (ts - lastTick < (saverRef.current ? 200 : 100)) { raf = requestAnimationFrame(loop); return }
        lastTick = ts
        if (v?.videoWidth && c) {
          if (c.width !== v.clientWidth || c.height !== v.clientHeight) { c.width = v.clientWidth || 640; c.height = v.clientHeight || 360 }
          const g = c.getContext('2d'); g.clearRect(0, 0, c.width, c.height)
          // centre zone
          g.strokeStyle = 'rgba(255,255,255,0.25)'; g.setLineDash([6, 6]); g.beginPath()
          g.arc(c.width / 2, c.height / 2, CENTER_R * Math.min(c.width, c.height) * 1.6, 0, Math.PI * 2); g.stroke(); g.setLineDash([])
          // Who sits where: each player's name on their side of the table (calibrated = green, guessed = grey)
          {
            const angs = anglesRef.current, cal = calibratedRef.current, R = Math.min(c.width, c.height) * 0.44
            g.font = 'bold 14px system-ui'; g.textAlign = 'center'; g.textBaseline = 'middle'
            for (const pid of orderRef.current) {
              const a = (angs[pid] ?? 0) * Math.PI / 180
              const x = c.width / 2 + Math.cos(a) * R * (c.width / Math.min(c.width, c.height)) * 0.95, y = c.height / 2 + Math.sin(a) * R
              const txt = nameRef.current(pid), w = g.measureText(txt).width + 12
              g.fillStyle = 'rgba(0,0,0,0.6)'; g.fillRect(x - w / 2, y - 11, w, 22)
              g.fillStyle = cal ? '#4ade80' : '#d4d4d8'; g.fillText(txt, x, y)
            }
            g.textAlign = 'start'; g.textBaseline = 'alphabetic'
          }
          const hands = trackerRef.current?.detect(v, ts) ?? []
          for (const h of hands) {
            const near = Math.hypot(h.center.x - 0.5, h.center.y - 0.5) < CENTER_R
            const ang = armAngle(h), who = seatForAngle(ang, anglesRef.current)
            if (near) lastArmRef.current = { angle: ang, who, t: performance.now() }
            // Before the first card: reaches into the middle hint at who took the blind
            if (near && who && !seenCards(handRef.current).length) watcherRef.current.reach(who, performance.now())
            g.fillStyle = near ? '#facc15' : '#38bdf8'
            for (const p of h.points) { g.beginPath(); g.arc(p.x * c.width, p.y * c.height, 3, 0, 7); g.fill() }
            if (who) { g.font = 'bold 15px system-ui'; g.fillText(nameRef.current(who), h.wrist.x * c.width + 6, h.wrist.y * c.height) }
            // calibration: first hand that reaches in belongs to the seat being asked
            const cb = calibRef.current
            if (near && cb && performance.now() - cb.since > 700) {
              const ord = orderRef.current, pid = ord[cb.i], angs = { ...cb.angles, [pid]: ang }
              if (cb.i + 1 >= ord.length) { setSeatAngles(angs); setCalib(null) }
              else setCalib({ i: cb.i + 1, angles: angs, since: performance.now() + 1500 })
            }
          }
          // Movement in the middle, then stillness with no arm reaching in → a card landed: Claude reads it
          if (ts - lastMotion > 125) {
            lastMotion = ts
            const mw = motionRef.current ?? (motionRef.current = createMotionWatch())
            const m = mw.step(v, performance.now()), now = performance.now()
            const arm = lastArmRef.current, armAway = !arm || now - arm.t > SETTLE_MS
            const hh = handRef.current
            // Only spend a photo when more white card face shows than at the last photo (a card landed face up).
            // Face-down dealing and the blind don't add white, so they cost nothing. The baseline drops when a trick is swept.
            if (!m.moving) whiteBaseRef.current = Math.min(whiteBaseRef.current, m.white)
            whiteNowRef.current = m.white
            const newFace = m.white - whiteBaseRef.current > WHITE_GAIN
            showAuto(!autoRef.current ? 'off' : isHandOver(hh) ? 'over' : cloudBusyRef.current ? 'reading'
              : m.moving ? 'moving' : !armAway ? 'arm' : m.pending && newFace ? 'settling' : 'watching')
            const tc = teachRef.current
            if (tc && tc.phase !== 'done') {
              const still = !m.moving && now - m.lastMove > SETTLE_MS && armAway && now > tc.since
              const over = m.white - tc.bgWhite
              if (tc.phase === 'bg' && still) teachShotRef.current?.('bg', m.white)
              else if (tc.phase === 'place' && still && m.pending && over > WHITE_GAIN) teachShotRef.current?.('card', m.white)
              else if (tc.phase === 'clear' && still && over < WHITE_GAIN / 2) teachShotRef.current?.('cleared', m.white)
            }
            if (!tc && autoRef.current && !detectorRef.current && m.pending && newFace && !m.moving && now - m.lastMove > SETTLE_MS && armAway
              && now - lastReadRef.current > 1200 && !cloudBusyRef.current) readCardsRef.current?.('auto')
          }
          // card model, ~3×/s
          const det = detectorRef.current
          if (det && ts - lastDet > 330 && !isHandOver(handRef.current)) {
            lastDet = ts
            const all = await det.detect(v)
            const found = all.filter(f => f.card !== 'BACK')
            drawBoxes(g, all, c)
            if (!seenCards(handRef.current).length) {
              // face-down cards (blind / bury) in the middle, and whose arm is there
              const backs = all.filter(f => f.card === 'BACK' && Math.hypot(f.box.x + f.box.w / 2 - 0.5, f.box.y + f.box.h / 2 - 0.5) < CENTER_R * 1.5).length
              const arm = lastArmRef.current
              watcherRef.current.backs(backs, arm && performance.now() - arm.t < 800 ? arm.who : null)
            }
            onDetections(found)
          }
          // Composite video + overlay for other screens (~800px wide), only while one is watching
          let mix = mixRef.current
          if (!mix) {
            mix = mixRef.current = document.createElement('canvas')
            mix.width = 800; mix.height = Math.round(800 * v.videoHeight / v.videoWidth)
            mixStreamRef.current = mix.captureStream?.(10) ?? null
            publisherRef.current?.refresh()
          }
          if (publisherRef.current?.watching?.() || screensRef.current > 0 || !mix.drawn) {
            const m = mix.getContext('2d')
            m.drawImage(v, 0, 0, mix.width, mix.height)
            m.drawImage(c, 0, 0, mix.width, mix.height)
            mix.drawn = true
          }
        }
        raf = requestAnimationFrame(loop)
      }
      raf = requestAnimationFrame(loop)
    })()
    return () => {
      stop = true; cancelAnimationFrame(raf)
      streamRef.current?.getTracks().forEach(t => t.stop())
      trackerRef.current?.close?.()
    }
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  const currentDeviceId = () => streamRef.current?.getVideoTracks()[0]?.getSettings?.().deviceId ?? ''

  // Start (or switch) the back camera. deviceId '' = the phone's default back camera.
  async function openCamera(deviceId) {
    streamRef.current?.getTracks().forEach(t => t.stop())
    const video = deviceId === 'front' ? { facingMode: 'user', width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 15, max: 20 } }
      : deviceId
      ? { deviceId: { exact: deviceId }, width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 15, max: 20 } }
      : { facingMode: 'environment', width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 15, max: 20 } }
    const stream = await navigator.mediaDevices.getUserMedia({ video, audio: false })
    streamRef.current = stream
    videoRef.current.srcObject = stream
    await videoRef.current.play()
    const track = stream.getVideoTracks()[0]
    const cap = track.getCapabilities?.().zoom
    // Some phones expose 0.5x as zoom below 1 on one combined back camera
    if (cap && cap.min < 1) { await track.applyConstraints({ advanced: [{ zoom: cap.min }] }).catch(() => {}) }
    setZoom(cap && cap.max > cap.min ? { min: cap.min, max: cap.max, value: cap.min < 1 ? cap.min : (track.getSettings().zoom ?? 1) } : null)
    setLens(deviceId === 'front' ? 'front' : track.getSettings?.().deviceId ?? deviceId)
    const vw = videoRef.current.videoWidth, vh = videoRef.current.videoHeight
    if (vw && vh) setAspect(`${vw} / ${vh}`)
    setStatus(s => ({ ...s, cam: 'on' }))
  }

  const pickLens = async id => {
    if (recording) return
    localStorage.setItem(LENS_KEY, id)
    try { await openCamera(id) } catch (e) { setStatus(s => ({ ...s, cam: 'error: ' + (e?.message ?? e) })) }
  }
  const setZoomLevel = async z => {
    const track = streamRef.current?.getVideoTracks()[0]
    await track?.applyConstraints({ advanced: [{ zoom: z }] }).catch(() => {})
    setZoom(v => v && { ...v, value: z })
  }

  const commit = useCallback((card, source = 'tap', conf = null) => {
    const h = handRef.current, pid = expectedPlayer(h)
    if (!pid) return
    const px = pendingExRef.current
    metaRef.current[card] = { source, conf, at: new Date().toISOString(), ...(px && performance.now() - px.t < 30000 ? { read: px.id } : {}) }
    const arm = lastArmRef.current
    const armWho = arm && performance.now() - arm.t < 2500 ? arm.who : null
    const renege = impossibleReason(h, card, pid) === 'void'
    setFlag(renege ? { card, expected: pid, renege: true }
      : armWho && armWho !== pid ? { card, expected: pid, arm: armWho } : null)
    if (renege) flagsRef.current.push({ type: 'renege', card, pid })
    else if (armWho && armWho !== pid) flagsRef.current.push({ type: 'out_of_turn', card, pid, arm: armWho })
    const nh = playCard(h, card, pid); handRef.current = nh   // so a second card in the same read sees this one
    // Several cards from one photo: keep the rest up for the next players to tap
    setHand(nh); setSuggest(prev => prev.filter(x => x.multi && x.card !== card)); stableRef.current = {}
    navigator.vibrate?.(40)
  }, [])

  // Detector output → stable new cards → rules correction → auto-play or ask
  const onDetections = found => {
    const h = handRef.current
    if (!seenCards(h).length) {
      const has = c => found.some(f => f.card === c && f.conf > 0.5)
      const color = has('QC') && has('QS') ? 'black' : has('QH') && has('QD') ? 'red' : null
      const arm = lastArmRef.current
      if (color) setBlitzHint(b => b?.color === color ? b : { color, pid: arm && performance.now() - arm.t < 3000 ? arm.who : null })
    }
    const fresh = found.filter(f => !seenCards(h).includes(f.card))
    const st = {}
    for (const f of fresh) st[f.card] = (stableRef.current[f.card] ?? 0) + 1
    stableRef.current = st
    const steady = fresh.filter(f => st[f.card] >= STABLE_RUNS).map(f => ({ card: f.card, conf: f.conf }))
    if (!steady.length) return
    const ranked = correctRead(h, steady)
    if (!ranked.length) return
    const [top, second] = ranked
    if (top.score >= AUTO_SCORE && (!second || top.score - second.score > 0.2)) commit(top.card, 'model', top.conf)
    else setSuggest(ranked.slice(0, 3))
  }

  // Teach mode steps (called from the camera loop)
  const teachShotRef = useRef(null)
  teachShotRef.current = (what, white) => {
    const tc = teachRef.current, v = videoRef.current
    if (!tc || !v?.videoWidth) return
    motionRef.current?.consumed()
    const step = tc.plan[tc.i]
    const save = (kind, final) => { const { image, crop } = cropJpeg(v)
      supabase?.from('cam_photos').insert({ id: crypto.randomUUID(), hand_key: tc.key, practice: true, kind, model: null, image, crop,
        read: null, final, trick: tc.i, before: null, app_version: APP_VERSION }).then(({ error }) => { if (error) setTeach(t => t && { ...t, error: error.message }) }, () => {}) }
    if (what === 'bg') { if (step?.cards.length === 1) save('teach_bg', []); setTeach({ ...tc, phase: 'place', bgWhite: white, since: performance.now() + 300 }) }
    else if (what === 'card') { save('teach', step.cards); navigator.vibrate?.(60); setTeach({ ...tc, phase: 'clear', saved: tc.saved + 1, since: performance.now() + 600 }) }
    else if (what === 'cleared') {
      const i = tc.i + 1
      setTeach(i >= tc.plan.length ? { ...tc, i, phase: 'done' } : { ...tc, i, phase: 'bg', since: performance.now() + 300 })
    }
  }
  const startTeach = () => { setAuto(false); setTeach({ key: crypto.randomUUID(), plan: teachPlan(), i: 0, phase: 'bg', bgWhite: 0, saved: 0, since: performance.now() + 1500 }) }
  const teachSkip = () => setTeach(t => t && (t.i + 1 >= t.plan.length ? { ...t, i: t.i + 1, phase: 'done' } : { ...t, i: t.i + 1, phase: 'bg', since: performance.now() + 500 }))
  const teachRedo = () => setTeach(t => t && { ...t, phase: 'bg', since: performance.now() + 500 })
  const teachView = teach && { i: teach.i, n: teach.plan.length, phase: teach.phase, saved: teach.saved, error: teach.error ?? null,
    cards: teach.plan[teach.i]?.cards ?? [], how: teach.plan[teach.i]?.how ?? '' }

  // One photo → Claude → the rules engine decides which card is new and whose it is
  const readCards = async kind => {
    const v = videoRef.current, h = handRef.current
    if (!v?.videoWidth || cloudBusyRef.current || isHandOver(h) || !expectedPlayer(h)) return
    motionRef.current?.consumed(); lastReadRef.current = performance.now()
    whiteBaseRef.current = whiteNowRef.current
    if (kind === 'auto' && readsRef.current >= MAX_READS) { setCloud({ busy: false, note: `Paused automatic reads after ${MAX_READS} this hand. Tap ☁ Read now if needed.` }); return }
    readsRef.current++; cloudBusyRef.current = true
    setCloud(c => ({ ...c, busy: true }))
    const t = currentTrick(h), tierNow = tierRef.current
    const { image, crop } = cropJpeg(v)
    try {
      const r = await fetch('/api/read-cards', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ image, tier: tierNow, expect: t.plays.length + 1,
          hint: t.plays.length ? `Already recorded in this trick: ${t.plays.map(p => p.card).join(', ')}. One more card may have just landed.` : 'A new trick may have just been led.' }) })
      const j = await r.json().catch(() => ({}))
      if (j.usage) setCost(c => addCost(c, tierNow, j.usage))
      if (j.code === 'no_key') { setAuto(false); setCloud({ busy: false, note: 'Claude isn\'t set up yet: the AI key still needs adding in Vercel. Tap the cards for now.' }); return }
      if (!r.ok) throw new Error(j.error ?? r.status)
      const cards = (j.cards ?? []).map(c => ({ card: c.card, conf: c.confidence, x: crop.x + c.x * crop.w, y: crop.y + c.y * crop.h }))
      const info = { id: crypto.randomUUID(), t: performance.now(), trick: h.tricks.length - 1, before: t.plays.length, top: null }
      putExample({ id: info.id, at: new Date().toISOString(), kind, image, crop, model: j.model, read: cards,
        order: h.order, trick: info.trick, before: info.before, final: null })
      handExRef.current.push(info); pendingExRef.current = info; setExCount(n => n + 1)
      // Also keep it in the database (cam_photos) so the run can be reviewed and the photo used for training
      supabase?.from('cam_photos').insert({ id: info.id, hand_key: handKeyRef.current, practice: !linked?.shadow, kind, model: j.model,
        image, crop, read: cards, trick: info.trick, before: info.before, usage: j.usage ?? null, app_version: APP_VERSION }).then(() => {}, () => {})

      const now = handRef.current
      // Overhead, the camera also sees cards in players' hands. Played cards sit near the middle, so prefer those.
      const vmin = Math.min(v.videoWidth, v.videoHeight)
      const dist = c => Math.hypot((c.x - 0.5) * v.videoWidth / vmin, (c.y - 0.5) * v.videoHeight / vmin)
      const all = correctRead(now, cards).map(c => ({ ...c, dist: dist(c) }))
      const near = all.filter(c => c.dist < 0.3)
      const ranked = near.length ? near : all
      if (!ranked.length) {
        setCloud({ busy: false, note: cards.length ? `Last photo: Claude saw ${cards.map(c => cardLabel(c.card)).join(', ')}, nothing new.` : 'Last photo: Claude saw no face-up cards.' })
        return
      }
      info.top = ranked[0].card
      const sure = ranked.filter(c => c.conf >= CLAUDE_SURE && c.why !== 'void')
      const order = sure.length > 1 ? bySeat(now, sure) : null
      if (sure.length === 1 && ranked.filter(c => c.conf >= 0.5).length === 1) commit(sure[0].card, 'claude', sure[0].conf)
      else if (order) for (const c of order) commit(c.card, 'claude', c.conf)
      else if (sure.length > 1) setSuggest(sure.map(x => ({ ...x, cloud: true, multi: true })))
      else setSuggest(ranked.slice(0, 3).map(x => ({ ...x, cloud: true })))
      setCloud({ busy: false, note: '' })
    } catch (e) { setCloud({ busy: false, note: 'Claude read failed: ' + (e?.message ?? e) }) }
    finally { cloudBusyRef.current = false }
  }
  readCardsRef.current = readCards

  // Two or more new cards in one photo: play them in turn order if each sits on its player's side
  const bySeat = (h, cards) => {
    const turn = [], ord = h.order, start = ord.indexOf(expectedPlayer(h))
    for (let i = 0; i < cards.length; i++) turn.push(ord[(start + i) % ord.length])
    const seatOf = c => seatForAngle((Math.atan2(c.y - 0.5, c.x - 0.5) * 180 / Math.PI + 360) % 360, anglesRef.current, 50)
    const out = turn.map(pid => cards.find(c => seatOf(c) === pid))
    return out.every(Boolean) && new Set(out).size === out.length ? out : null
  }

  // End of hand: label each photo with the cards that were really face up, and score Claude
  const labelExamples = () => {
    const list = handExRef.current; handExRef.current = []
    if (!list.length) return
    const h = handRef.current, meta = { ...metaRef.current }
    let right = 0, checked = 0
    const final = {}
    for (const ex of list) {
      const t = h.tricks[ex.trick]
      const mine = t ? t.plays.filter(p => meta[p.card]?.read === ex.id) : []
      final[ex.id] = t ? { shown: [...t.plays.slice(0, ex.before), ...mine].map(p => ({ card: p.card, pid: p.pid })), unsure: ex.before === 0 && !mine.length } : null
      if (mine.length && ex.top) { checked++; if (mine[0].card === ex.top) right++ }
    }
    patchExamples(list.map(e => e.id), ex => ({ ...ex, final: final[ex.id]?.shown ?? null, unsure: final[ex.id]?.unsure ?? true, labeled_at: new Date().toISOString() }))
    if (checked) setCost(c => { const n = { ...c, right: c.right + right, checked: c.checked + checked }; saveCost(n); return n })
  }

  const toggleRecord = () => {
    if (recording) { recorderRef.current?.stop(); setRecording(false); return }
    const type = ['video/mp4', 'video/webm;codecs=vp9', 'video/webm'].find(t => window.MediaRecorder?.isTypeSupported?.(t))
    const rec = new MediaRecorder(streamRef.current, type ? { mimeType: type, videoBitsPerSecond: 2_500_000 } : undefined)
    chunksRef.current = []
    rec.ondataavailable = e => e.data.size && chunksRef.current.push(e.data)
    rec.onstop = () => setVideoUrl({ url: URL.createObjectURL(new Blob(chunksRef.current, { type: rec.mimeType })), ext: rec.mimeType.includes('mp4') ? 'mp4' : 'webm' })
    rec.start(1000); recorderRef.current = rec; setRecording(true); recStartRef.current = { at: Date.now(), file: `shed-${new Date().toISOString().slice(0, 16).replace(':', '')}` }
  }

  const over = isHandOver(hand)
  useEffect(() => { if (over && !bury) setBury(inferredBury(hand) ?? []) }, [over]) // eslint-disable-line react-hooks/exhaustive-deps

  const picker = hand.picker ?? guess?.pid ?? null
  const withPicker = { ...hand, picker }
  const jq = over && bury?.length === 2 ? jackQuestion(withPicker, bury) : null
  const jackPick = jq ? (jackAnswer ?? autoJack(withPicker, bury)) : null   // house rule, one tap to change
  const settled = jq ? resolveJack(withPicker, jackPick) : withPicker

  // Linked: score with the game's sit-outs and doublers, exactly as + Log Hand would
  const withExtras = r => ({ ...r, ...extras, doublerCount: linked?.doublerCount ?? 0 })
  const scoreFor = r => linked
    ? calculateHandScores({ ...withExtras(r), players: linked.players, dealerPid: linked.dealerPid, sitOutPids: linked.sitOuts })
    : calculateHandScores({ ...withExtras(r), players: order })

  // The camera's full read of the hand, for cam_hands
  const camRow = (r, scores) => {
    const sideOf = new Set([r.picker, r.partner].filter(Boolean))
    const rec = recStartRef.current
    return {
      session_id: linked?.shadow ? linked.sessionId : null,
      hand_number: linked?.handNumber ?? null,
      started_at: startedRef.current?.toISOString() ?? null, ended_at: new Date().toISOString(),
      dealer_pid: linked?.dealer ?? seats[dealerIdx] ?? null,
      seat_order: order, sit_outs: linked?.sitOuts ?? [],
      picker_pid: r.picker, picker_source: hand.picker ? 'tap' : 'camera',
      partner_pid: r.partner, called_jack: settled?.calledJack ?? 'JD', is_alone: r.isLoner,
      blind: null, bury,
      tricks: hand.tricks.map((t, i) => ({ n: i + 1, leader: t.leader, winner: t.winner, points: sumPoints(t.plays.map(p => p.card)),
        plays: t.plays.map(p => ({ pid: p.pid, card: p.card, ...(metaRef.current[p.card] ?? {}) })) })),
      picker_points: r.pickerPoints, defender_points: 120 - r.pickerPoints,
      picker_side_tricks: hand.tricks.filter(t => sideOf.has(t.winner)).length,
      tier: getTierLabel(r), shed_clean: r.shedClean, no_tricks: r.pickerNoTricks, smith_rule: r.smith,
      blitzes: extras.blitzes, crackers: extras.crackers, recrackers: extras.recrackers,
      doubler_count: linked?.doublerCount ?? 0, mult: getMultiplier(withExtras(r)), scores,
      flags: flagsRef.current,
      video: rec && startedRef.current ? { file: rec.file, start_s: Math.max(0, Math.round((startedRef.current - rec.at) / 1000)), end_s: Math.round((Date.now() - rec.at) / 1000) } : null,
      app_version: APP_VERSION, practice: !linked?.shadow, hand_key: handKeyRef.current,
    }
  }

  const finish = async () => {
    const r = handResult({ ...settled, bury })
    const scores = scoreFor(r)
    labelExamples()
    setSend({ busy: true, error: '', done: '' })
    const { error: camErr } = await saveCamHand(camRow(r, scores)).catch(e => ({ error: e }))
    const camNote = camErr ? ` (camera copy not saved: ${camErr.message ?? camErr})` : ''
    if (!linked) {
      setSend({ busy: false, error: '', done: 'Saved to the practice scoreboard' + camNote })
      onScored({ ...r, scores, players: order, dealer: seats[dealerIdx], at: new Date().toISOString() })
      return
    }
    if (linked.shadow) {
      if (camErr) { setSend({ busy: false, error: camErr.message ?? String(camErr), done: '' }); return }
      setSend({ busy: false, error: '', done: `Camera copy of hand #${linked.handNumber} saved. Log the real hand in the app as usual` })
      setResetN(n => n + 1)
      return
    }
    const { camera: _trickLog, ...core } = r
    const reply = await sendHand({ id: crypto.randomUUID(), sessionId: linked.sessionId, hand: { ...core, ...extras, doublerCount: linked.doublerCount, scores } })
    if (reply.ok) { setSend({ busy: false, error: '', done: `Logged as hand #${reply.handNumber}${camNote}` }); setResetN(n => n + 1) }
    else setSend({ busy: false, error: reply.error ?? 'Not saved', done: '' })
  }

  const next = expectedPlayer(hand)
  const trick = currentTrick(hand)
  const restartHand = () => { handKeyRef.current = crypto.randomUUID(); setHand(newHand({ order })); setBury(null); setFlag(null); setGuess(null); setJackAnswer(null); setSuggest([]); watcherRef.current.reset() }
  // What Game Night needs to drive this phone from across the table
  ctlRef.current = () => ({
    suggest: suggest.map(x => ({ card: x.card, score: x.score, multi: !!x.multi })), note: cloud.note, busy: cloud.busy, autoStatus,
    cost: { reads: cost.reads, usd: cost.usd, right: cost.right, checked: cost.checked }, saver, auto, tier, flag,
    over, bury, jq: jq ? { why: jq.why, options: jq.options } : null, jackPick,
    result: result ? { pickerPoints: result.pickerPoints, tier: getTierLabel(result), isLoner: result.isLoner, scores: preview } : null,
    send, canFinish: Boolean(result) && !send.busy,
    hands: status.hands, calib: calib ? { who: order[calib.i] } : null, calibrated: Boolean(seatAngles), teach: teachView,
  })
  cmdRef.current = c => {
    const h = handRef.current
    switch (c?.type) {
      case 'read': readCards('manual'); break
      case 'card': if (expectedPlayer(h) && !seenCards(h).includes(c.card)) commit(c.card, 'remote-tap'); break
      case 'undo': if (seenCards(h).length) { setHand(undoPlay(h)); setFlag(null); setBury(null); flagsRef.current.push({ type: 'undo' }) } break
      case 'picker': setHand(x => ({ ...x, picker: x.picker === c.pid ? null : c.pid })); break
      case 'alone': setHand(x => ({ ...x, isLoner: !x.isLoner })); break
      case 'restart': restartHand(); break
      case 'saver': setSaver(!!c.on); break
      case 'auto': setAuto(!!c.on); localStorage.setItem('shed_cam_auto', c.on ? '1' : '0'); break
      case 'tier': if (['sonnet', 'haiku'].includes(c.tier)) { setTier(c.tier); localStorage.setItem('shed_cam_tier', c.tier) } break
      case 'bury': setBury(b => (b ?? []).includes(c.card) ? b.filter(x => x !== c.card) : [...(b ?? []), c.card].slice(-2)); break
      case 'jack': setJackAnswer(c.answer); break
      case 'finish': if (result && !send.busy) finish(); break
      case 'teach': if (c.on) startTeach(); else setTeach(null); break
      case 'teach_skip': teachSkip(); break
      case 'teach_redo': teachRedo(); break
      case 'calibrate': if (status.hands === 'on') setCalib({ i: 0, angles: {}, since: performance.now() + 1000 }); break
      default:
    }
  }
  const partner = partnerOf(settled ?? withPicker)
  const result = over && bury?.length === 2 && picker && settled ? handResult({ ...settled, bury }) : null
  const preview = result ? scoreFor(result) : null

  return (
    <div style={{ ...page, padding: 0, gap: 0 }}>
      {saver && (
        <div onClick={() => setSaver(false)} style={{ position: 'fixed', inset: 0, zIndex: 50, background: '#000', color: '#555', display: 'flex',
          flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 8, fontSize: 15, textAlign: 'center', padding: 20 }}>
          <div>🔋 Saver on: still watching and reading cards</div>
          <div style={{ fontSize: 13 }}>{next ? `Next: ${nameOf(next)} · trick ${hand.tricks.length} of 6` : over ? 'Hand over: tap to confirm the bury' : ''}</div>
          <div style={{ fontSize: 13 }}>{cost.reads} reads today · ${cost.usd.toFixed(2)}</div>
          <div style={{ fontSize: 12, marginTop: 12 }}>Tap anywhere to wake</div>
        </div>
      )}
      <div style={{ position: 'relative', background: '#000', aspectRatio: aspect, margin: '0 auto',
        // keep the box exactly the camera's shape, so the overlay (and what other screens see) isn't squashed
        width: `min(100%, calc(58vh * ${aspect.replace(' / ', ' / ')}))` }}>
        <video ref={videoRef} playsInline muted style={{ width: '100%', height: '100%', objectFit: 'fill' }} />
        <canvas ref={canvasRef} style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', pointerEvents: 'none' }} />
        <div style={{ position: 'absolute', top: 8, left: 8, right: 8, display: 'flex', justifyContent: 'space-between', gap: 6, fontSize: 12 }}>
          <span style={pill}>📷 {status.cam} · ✋ {status.hands} · 🃏 {detectorRef.current ? status.cards : auto ? (cloud.busy ? 'Claude reading…' : 'Claude reads') : 'tap entry'} · 📡 {screens ? `on ${screens} screen${screens > 1 ? 's' : ''}` : 'no screens yet'}</span>
          <span style={{ ...pill, background: recording ? '#dc2626' : pill.background }}>{recording ? '● REC' : ''}</span>
        </div>
        {teachView && <div style={banner}><TeachPrompt t={teachView} /></div>}
        {calib && <div style={banner}>Calibrating: <b>{nameOf(order[calib.i])}</b>, reach to the middle</div>}
        {!calib && !teach && next && <div style={banner}>Next: <b>{nameOf(next)}</b> · trick {hand.tricks.length} of 6</div>}
      </div>

      <div style={{ padding: 12, display: 'flex', flexDirection: 'column', gap: 10 }}>
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          <button className="btn btn-sm" onClick={onBack}>← Seats</button>
          <button className={`btn btn-sm ${recording ? 'btn-danger' : ''}`} onClick={toggleRecord} disabled={status.cam !== 'on'}>{recording ? '■ Stop recording' : '● Record'}</button>
          {videoUrl && <a className="btn btn-sm btn-success" href={videoUrl.url} download={`shed-${new Date().toISOString().slice(0, 16).replace(':', '')}.${videoUrl.ext}`}>⬇ Save video</a>}
          <button className="btn btn-sm" onClick={() => setCalib({ i: 0, angles: {}, since: performance.now() + 1000 })} disabled={status.hands !== 'on'}>✋ Calibrate seats{seatAngles ? ' ✓' : ''}</button>
          <button className={`btn btn-sm ${teach ? 'btn-primary' : ''}`} onClick={() => teach ? setTeach(null) : startTeach()}>🎓 {teach ? 'Stop teaching' : 'Teach cards'}</button>
          <button className="btn btn-sm" onClick={() => setSaver(true)}>🔋 Saver</button>
          <button className="btn btn-sm" onClick={() => readCards('manual')} disabled={cloud.busy || over}>{cloud.busy ? 'Reading…' : '☁ Read now'}</button>
        </div>
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center', fontSize: 13 }}>
          <span style={{ color: 'var(--text-muted)' }}>Claude reads cards</span>
          <button className={`btn btn-sm ${auto ? 'btn-primary' : ''}`} onClick={() => { const v = !auto; setAuto(v); localStorage.setItem('shed_cam_auto', v ? '1' : '0') }}>{auto ? 'Auto ✓' : 'Off'}</button>
          {[['sonnet', 'Sonnet (sharper)'], ['haiku', 'Haiku (cheaper)']].map(([t, label]) => (
            <button key={t} className={`btn btn-sm ${tier === t ? 'btn-primary' : ''}`} onClick={() => { setTier(t); localStorage.setItem('shed_cam_tier', t) }}>{label}</button>
          ))}
          <span style={{ color: 'var(--text-secondary)' }}>
            {cost.reads} read{cost.reads === 1 ? '' : 's'} today · ${cost.usd.toFixed(2)}{cost.checked ? ` · right ${cost.right} of ${cost.checked}` : ''}
          </span>
        </div>
        {auto && autoStatus && (
          <div style={{ fontSize: 14, padding: '6px 10px', borderRadius: 8, background: 'var(--bg-surface)', border: '1px solid var(--border)' }}>
            {{ picker: '⏸ Tap who picked to start Claude reading the cards.',
               moving: '👀 Movement in the middle… waiting for it to stop.',
               arm: '✋ Hand in the middle… waiting for it to pull back.',
               settling: '⏳ Holding still… photo in a moment.',
               watching: '🟢 Watching for the next card.',
               reading: '☁ Claude is reading the photo…',
               over: '✓ Hand over.' }[autoStatus] ?? ''}
            {autoStatus === 'moving' && <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>If this never stops, the phone itself is moving. It needs to sit still, propped up or on the stand.</div>}
          </div>
        )}
        <div style={{ display: 'flex', gap: 6, alignItems: 'center', fontSize: 13, color: 'var(--text-secondary)' }}>
          📚 {exCount} training photo{exCount === 1 ? '' : 's'} saved on this phone
          {exCount > 0 && <button className="btn btn-sm" onClick={() => exportExamples()}>⬇ Export</button>}
        </div>
        {cloud.note && <div style={{ fontSize: 13, color: 'var(--text-secondary)' }}>{cloud.note}</div>}

        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center', fontSize: 13 }}>
          <span style={{ color: 'var(--text-muted)' }}>Camera</span>
          {lenses.map((d, i) => (
            <button key={d.deviceId || i} className={`btn btn-sm ${d.deviceId && d.deviceId === lens ? 'btn-primary' : ''}`} disabled={recording}
              onClick={() => pickLens(d.deviceId)}>{lensName(d, i)}</button>
          ))}
          {!lenses.some(d => FRONT.test(d.label)) && (
            <button className={`btn btn-sm ${lens === 'front' ? 'btn-primary' : ''}`} disabled={recording} onClick={() => pickLens('front')}>Front</button>
          )}
        </div>
        {zoom && (
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center', fontSize: 13 }}>
            <span style={{ color: 'var(--text-muted)' }}>Zoom</span>
            {[...new Set([Math.round(zoom.min * 10) / 10, 1, 2])].filter(z => z >= zoom.min - 0.01 && z <= zoom.max).map(z => (
              <button key={z} className={`btn btn-sm ${Math.abs(zoom.value - z) < 0.05 ? 'btn-primary' : ''}`} onClick={() => setZoomLevel(Math.max(z, zoom.min))}>{z}x</button>
            ))}
            <input type="range" min={zoom.min} max={Math.min(zoom.max, 4)} step={0.1} value={zoom.value} onChange={e => setZoomLevel(Number(e.target.value))} style={{ flex: '1 1 120px' }} />
          </div>
        )}
        {zoom && zoom.min >= 1 && <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
          This lens can't zoom out past 1x. Try the other buttons in the Camera row: on many phones the 0.5x lens shows up as its own camera.
        </div>}

        <>
            <div style={card}>
              <div style={{ fontSize: 13, color: 'var(--text-muted)', marginBottom: 6 }}>
                Picker{!hand.picker && guess ? <> · camera thinks <b style={{ color: 'var(--text-primary)' }}>{nameOf(guess.pid)}</b>{guess.strong ? '' : '?'} (tap to fix)</> : !hand.picker ? ' · tap who picked (any time before the end)' : ''}
              </div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 8 }}>
                {order.map(p => (
                  <button key={p} className={`btn btn-sm ${hand.picker === p ? 'btn-primary' : !hand.picker && guess?.pid === p ? 'btn-success' : ''}`}
                    onClick={() => setHand(h => ({ ...h, picker: h.picker === p ? null : p }))}>{nameOf(p)}</button>
                ))}
              </div>
              <button className={`btn btn-sm ${hand.isLoner ? 'btn-danger' : 'btn-ghost'}`} style={{ marginBottom: 6 }}
                onClick={() => setHand(h => ({ ...h, isLoner: !h.isLoner }))}>{hand.isLoner ? '★ Going alone (tap to undo)' : 'Picker going alone'}</button>
              <div style={{ fontSize: 13, color: 'var(--text-muted)' }}>
                Partner <b style={{ color: 'var(--text-primary)' }}>{hand.isLoner ? 'none, going alone' : partner ? nameOf(partner) : playedBy(hand, 'JD') && playedBy(hand, 'JD') === picker ? 'picker has J♦: next jack down decides' : 'whoever plays J♦'}</b>
              </div>
              <div style={{ display: 'flex', gap: 6, marginTop: 8, minHeight: 56 }}>
                {trick.plays.map(p => <CardChip key={p.card} card={p.card} sub={nameOf(p.pid)} />)}
              </div>
              <TrickLog hand={hand} nameOf={nameOf} />
            </div>

            <Extras order={order} nameOf={nameOf} extras={extras} setExtras={setExtras} picker={picker} partner={partner}
              blitzHint={blitzHint} clearHint={() => setBlitzHint(null)} />

            {flag && (
              <div style={{ ...card, borderColor: 'var(--warning)', fontSize: 14 }}>
                {flag.renege
                  ? <>⚠ {nameOf(flag.expected)} didn't follow that suit earlier, so {cardLabel(flag.card)} means a misread or a renege (F-Up). If it was a misread, tap Undo.</>
                  : <>⚠ {cardLabel(flag.card)} was {nameOf(flag.expected)}'s turn, but the arm looked like <b>{nameOf(flag.arm)}</b>'s. If it was a misread, tap Undo.</>}
              </div>
            )}

            {suggest.length > 0 && (
              <div style={card}>
                <div style={h2}>{suggest[0]?.multi ? `Claude sees ${suggest.length} new cards. Tap ${nameOf(next)}'s card first, then the next player's.` : suggest[0]?.cloud ? 'Claude isn\'t sure.' : 'Not sure.'}{suggest[0]?.multi ? '' : ` Which card did ${nameOf(next)} play?`}</div>
                <div style={{ display: 'flex', gap: 8 }}>{suggest.map(s => <CardChip key={s.card} card={s.card} sub={`${Math.round(s.score * 100)}%`} onClick={() => commit(s.card, s.cloud ? 'claude' : 'model-confirmed', s.conf)} />)}</div>
              </div>
            )}

            {!over && <CardGrid hand={hand} onPick={commit} who={nameOf(next)} />}

            <div style={{ display: 'flex', gap: 6 }}>
              <button className="btn btn-sm" onClick={() => { setHand(undoPlay(hand)); setFlag(null); setBury(null); flagsRef.current.push({ type: 'undo' }) }} disabled={!seenCards(hand).length}>↶ Undo last card</button>
              <button className="btn btn-sm btn-ghost" onClick={restartHand}>Restart hand</button>
            </div>

            {over && (
              <div style={{ ...card, borderColor: 'var(--primary)' }}>
                {!picker && <div style={{ ...h2, color: 'var(--warning)' }}>Tap who picked (above) to score this hand.</div>}
                <div style={h2}>Hand over. {picker ? nameOf(picker) + ', confirm' : 'Confirm'} the bury:</div>
                <div style={{ display: 'flex', gap: 8, marginBottom: 8 }}>
                  {DECK.filter(c => !seenCards(hand).includes(c)).map(c => (
                    <CardChip key={c} card={c} selected={bury?.includes(c)}
                      onClick={() => setBury(b => b.includes(c) ? b.filter(x => x !== c) : [...b, c].slice(-2))} />
                  ))}
                </div>
                {jq && (
                  <div style={{ marginBottom: 10 }}>
                    <div style={h2}>{nameOf(picker)} {jq.why === 'played' ? 'played' : 'buried'} J♦, so {jackPick === 'alone' ? <>they went <b>alone</b></> : <>the partner is <b>{nameOf(playedBy(hand, jackPick))}</b> ({cardLabel(jackPick)})</>}. Tap to fix:</div>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                      <button className={`btn btn-sm ${jackPick === 'alone' ? 'btn-danger' : ''}`} onClick={() => setJackAnswer('alone')}>Alone</button>
                      {jq.options.map(o => (
                        <button key={o.jack} className={`btn btn-sm ${jackPick === o.jack ? 'btn-primary' : ''}`} onClick={() => setJackAnswer(o.jack)}>
                          Called {cardLabel(o.jack)} · {o.by ? nameOf(o.by) : o.buried ? 'buried (alone)' : '?'}
                        </button>
                      ))}
                    </div>
                  </div>
                )}
                {result && (
                  <>
                    <div style={{ fontSize: 14, marginBottom: 6 }}>
                      Picker side <b>{result.pickerPoints}</b> ({getTierLabel(result)}){result.isLoner ? ' · alone' : ''}{result.smith ? ' · Smith' : ''} · ×{getMultiplier(withExtras(result))}
                      <span style={{ color: 'var(--text-muted)' }}> (bury {sumPoints(bury)})</span>
                    </div>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, fontSize: 14 }}>
                      {order.map(p => <span key={p}>{nameOf(p)} <b style={{ color: preview[p] >= 0 ? 'var(--success)' : 'var(--danger)' }}>{preview[p] > 0 ? '+' : ''}{preview[p]}</b></span>)}
                    </div>
                    <div style={{ fontSize: 12, color: 'var(--text-muted)', margin: '6px 0' }}>
                      {linked?.shadow ? 'This only saves the camera’s copy. The real game is untouched.' : linked ? 'Logged like + Log Hand; fix it in the ledger if needed.' : 'Saves to the practice scoreboard on this phone.'}
                    </div>
                    {send.error && <div style={{ fontSize: 13, color: 'var(--danger)', marginBottom: 6 }}>Not logged: {send.error}</div>}
                    <button className="btn btn-primary" style={{ width: '100%' }} disabled={send.busy}
                      onClick={finish}>{send.busy ? 'Saving…' : linked?.shadow ? 'Save camera copy & next hand' : linked ? 'Log this hand in the game & next hand' : 'Save to practice scoreboard & next hand'}</button>
                  </>
                )}
              </div>
            )}
        </>
        {send.done && <div style={{ fontSize: 13, color: 'var(--success)' }}>✓ {send.done}.</div>}
        {linked && linkStale && <div style={{ fontSize: 13, color: 'var(--warning)' }}>Not hearing from the practice game. Is Game Night still open?</div>}
        <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
          {linked ? 'Linked to the practice game. ' : ''}Practice mode: {practice.length} {practice.length === 1 ? "hand" : "hands"} saved on this phone. Nothing goes to the real scoreboard. Live view for another screen: <a href="/cam?watch" style={{ color: 'var(--primary)' }}>/cam?watch</a>
        </div>
      </div>
    </div>
  )
}

function Extras({ order, nameOf, extras, setExtras, picker, partner, blitzHint, clearHint }) {
  const [open, setOpen] = useState(false)
  const toggle = (key, p) => setExtras(e => ({ ...e, [key]: e[key].includes(p) ? e[key].filter(x => x !== p) : [...e[key], p] }))
  const blitz = (p, color) => setExtras(e => {
    const b = { ...(e.blitzes[p] ?? { black: false, red: false }) }; b[color] = !b[color]
    const blitzes = { ...e.blitzes, [p]: b }; if (!b.black && !b.red) delete blitzes[p]
    return { ...e, blitzes }
  })
  const n = Object.keys(extras.blitzes).length + extras.crackers.length + extras.recrackers.length
  return (
    <div style={card}>
      {blitzHint && (
        <div style={{ marginBottom: 8, fontSize: 14 }}>
          👑 Looks like a {blitzHint.color} blitz{blitzHint.pid ? <> by <b>{nameOf(blitzHint.pid)}</b></> : ''}.{' '}
          {blitzHint.pid && <button className="btn btn-sm btn-success" onClick={() => { blitz(blitzHint.pid, blitzHint.color); clearHint() }}>Yes</button>}{' '}
          <button className="btn btn-sm btn-ghost" onClick={() => { setOpen(true); clearHint() }}>{blitzHint.pid ? 'Someone else' : 'Pick who'}</button>
        </div>
      )}
      <button className="btn btn-sm btn-ghost" onClick={() => setOpen(o => !o)}>Blitz · crack · re-crack{n ? ` (${n})` : ''} {open ? '▲' : '▼'}</button>
      {open && (
        <div style={{ marginTop: 8, display: 'flex', flexDirection: 'column', gap: 8, fontSize: 13 }}>
          {order.map(p => {
            const b = extras.blitzes[p] ?? {}
            const onSide = p === picker || p === partner
            return (
              <div key={p} style={{ display: 'flex', gap: 4, alignItems: 'center', flexWrap: 'wrap' }}>
                <span style={{ width: 70, fontWeight: 600 }}>{nameOf(p)}</span>
                <button className={`btn btn-sm ${b.black ? 'btn-primary' : ''}`} onClick={() => blitz(p, 'black')}>Q♣Q♠</button>
                <button className={`btn btn-sm ${b.red ? 'btn-danger' : ''}`} onClick={() => blitz(p, 'red')}>Q♥Q♦</button>
                {!onSide && <button className={`btn btn-sm ${extras.crackers.includes(p) ? 'btn-primary' : ''}`} onClick={() => toggle('crackers', p)}>Crack</button>}
                {onSide && <button className={`btn btn-sm ${extras.recrackers.includes(p) ? 'btn-primary' : ''}`} onClick={() => toggle('recrackers', p)}>Re-crack</button>}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

function CardGrid({ hand, onPick, who }) {
  const seen = new Set(seenCards(hand))
  const t = currentTrick(hand)
  const led = t.plays.length ? effSuit(t.plays[0].card) : null
  const groups = [['Trump', TRUMP_ORDER], ...['C', 'S', 'H'].map(s => [{ C: '♣ Clubs', S: '♠ Spades', H: '♥ Hearts' }[s], ['A', '10', 'K', '9', '8', '7'].map(r => r + s)])]
  return (
    <div style={card}>
      <div style={h2}>Tap the card {who} played</div>
      {groups.map(([label, cards]) => (
        <div key={label} style={{ display: 'flex', flexWrap: 'wrap', gap: 4, marginBottom: 6, alignItems: 'center' }}>
          <span style={{ width: 62, fontSize: 11, color: 'var(--text-muted)' }}>{label}</span>
          {cards.filter(c => !seen.has(c)).map(c => {
            const why = impossibleReason(hand, c)
            const off = led && effSuit(c) !== led
            return <CardChip key={c} small card={c} dim={why || off} onClick={() => (!why || why === 'void') && onPick(c)} />
          })}
        </div>
      ))}
    </div>
  )
}

function TrickLog({ hand, nameOf }) {
  const done = hand.tricks.filter(t => t.winner)
  if (!done.length) return null
  return (
    <div style={{ marginTop: 8, fontSize: 12, color: 'var(--text-secondary)' }}>
      {done.map((t, i) => (
        <div key={i}>Trick {i + 1}: {t.plays.map(p => cardLabel(p.card)).join(' ')} → <b>{nameOf(t.winner)}</b> ({sumPoints(t.plays.map(p => p.card))})</div>
      ))}
    </div>
  )
}

function CardChip({ card: c, sub, onClick, dim, small, selected }) {
  return (
    <button onClick={onClick} disabled={!onClick} style={{
      minWidth: small ? 40 : 52, padding: small ? '6px 4px' : '8px 6px', borderRadius: 8,
      border: `2px solid ${selected ? 'var(--primary)' : '#d4d4d8'}`, background: '#fafafa',
      color: isRed(c) ? '#dc2626' : '#111', fontWeight: 700, fontSize: small ? 15 : 18,
      opacity: dim ? 0.35 : 1, cursor: onClick ? 'pointer' : 'default', lineHeight: 1.1,
    }}>
      {cardLabel(c)}{sub && <div style={{ fontSize: 10, fontWeight: 500, color: '#555' }}>{sub}</div>}
    </button>
  )
}

function lensName(d, i) {
  if (FRONT.test(d.label)) return 'Front'
  if (WIDE.test(d.label)) return '0.5x wide'
  if (/tele/i.test(d.label)) return 'Zoom'
  if (/dual|triple/i.test(d.label)) return 'Auto'
  return /camera2|facing/i.test(d.label) || !d.label ? `Back ${i + 1}` : d.label.replace(/^Back /i, '').replace(/ Camera$/i, '').slice(0, 14)
}

function drawBoxes(g, found, c) {
  g.lineWidth = 2; g.font = 'bold 14px system-ui'
  for (const f of found) {
    g.strokeStyle = '#22c55e'; g.strokeRect(f.box.x * c.width, f.box.y * c.height, f.box.w * c.width, f.box.h * c.height)
    g.fillStyle = '#22c55e'; g.fillText(`${cardLabel(f.card)} ${Math.round(f.conf * 100)}`, f.box.x * c.width, f.box.y * c.height - 3)
  }
}

function practiceTotals(practice) {
  const t = {}
  for (const h of practice) for (const [p, v] of Object.entries(h.scores ?? {})) t[p] = (t[p] ?? 0) + v
  return t
}

// ─────────────────────────────────────────────────────────────────────────────
// /cam?watch — follow the camera phone live from another screen
function WatchView() {
  const [s, setS] = useState(null)
  const [stream, setStream] = useState(null), [status, setStatus] = useState('waiting')
  const vref = useRef(null)
  useEffect(() => watchState(setS), [])
  const [frame, setFrame] = useState(null)
  useEffect(() => startViewer({ onStream: setStream, onStatus: setStatus, onFrame: setFrame }), [])
  useEffect(() => { if (vref.current) vref.current.srcObject = stream }, [stream])
  const nm = p => s?.names?.[p] ?? p
  const t = s?.hand?.tricks[s.hand.tricks.length - 1]
  return (
    <div style={{ ...page, fontSize: 20 }}>
      <Header />
      <video ref={vref} autoPlay playsInline muted style={{ width: '100%', borderRadius: 12, background: '#000', display: stream ? 'block' : 'none' }} />
      {!stream && frame && <img src={frame} alt="camera" style={{ width: '100%', borderRadius: 12 }} />}
      {!stream && !frame && <div style={card}>Video: {status === 'waiting' ? 'waiting for the camera phone (open /cam on it)…' : status}</div>}
      {s?.hand && <div style={card}>
        <div>Picker <b>{nm(s.hand.picker) ?? '…'}</b> · Partner <b>{s.partner ? nm(s.partner) : '?'}</b></div>
        <div style={{ display: 'flex', gap: 10, margin: '14px 0' }}>{t.plays.map(p => <CardChip key={p.card} card={p.card} sub={nm(p.pid)} />)}</div>
        {s.next && <div>Next to play: <b>{nm(s.next)}</b> · trick {s.hand.tricks.length} of 6</div>}
        <TrickLog hand={s.hand} nameOf={nm} />
      </div>}
    </div>
  )
}

function Header() {
  return (
    <div style={{ display: 'flex', alignItems: 'baseline', gap: 8 }}>
      <div style={{ fontSize: 20, fontWeight: 800 }}>📷 Camera scoring</div>
      <span style={{ fontSize: 11, padding: '2px 6px', borderRadius: 6, background: 'var(--warning-dim)', color: 'var(--warning)' }}>EXPERIMENT · practice only</span>
    </div>
  )
}

const page = { minHeight: '100vh', background: 'var(--bg-base)', color: 'var(--text-primary)', padding: 14, display: 'flex', flexDirection: 'column', gap: 12, maxWidth: 820, margin: '0 auto' }
const card = { background: 'var(--bg-surface)', border: '1px solid var(--border)', borderRadius: 12, padding: 12 }
const h2 = { fontWeight: 700, marginBottom: 6 }
const pill = { background: 'rgba(0,0,0,0.6)', color: '#fff', padding: '3px 8px', borderRadius: 999 }
const banner = { position: 'absolute', bottom: 8, left: '50%', transform: 'translateX(-50%)', background: 'rgba(0,0,0,0.7)', color: '#fff', padding: '6px 14px', borderRadius: 999, fontSize: 16, whiteSpace: 'nowrap' }

