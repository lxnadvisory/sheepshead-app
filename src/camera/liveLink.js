// Live link from the camera phone to other screens (the app's camera window,
// /cam?watch). Video goes phone → screen directly over WebRTC; Supabase Realtime
// broadcast only carries the handshake and the trick state. Nothing is stored.
import { supabase } from '../supabase.js'

const RTC = 'shed-cam-rtc'
export const STATE = 'shed-cam-live'
const ICE = { iceServers: [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }] }

/**
 * Camera phone side. Sends `stream` to every screen that asks. When a network
 * blocks direct video, screens ask for frames instead: getFrame() returns a
 * small JPEG data URL, sent ~4×/s through the broadcast channel.
 */
export function startPublisher(getStream, getFrame) {
  if (!supabase || !window.RTCPeerConnection) return () => {}
  const peers = new Map()   // viewerId → RTCPeerConnection
  const ch = supabase.channel(RTC, { config: { broadcast: { self: false } } })
  const send = (event, payload) => ch.send({ type: 'broadcast', event, payload })

  const rawFor = new Set()   // screens that asked for the plain camera (overlay came through black)
  const connect = async viewerId => {
    peers.get(viewerId)?.close()
    const stream = getStream(rawFor.has(viewerId))
    if (!stream) return
    const pc = new RTCPeerConnection(ICE)
    peers.set(viewerId, pc)
    stream.getTracks().forEach(t => pc.addTrack(t, stream))
    pc.onicecandidate = e => e.candidate && send('ice', { viewerId, from: 'pub', candidate: e.candidate.toJSON() })
    pc.onconnectionstatechange = () => {
      if (['failed', 'closed'].includes(pc.connectionState)) { pc.close(); peers.delete(viewerId) }
    }
    const offer = await pc.createOffer()
    await pc.setLocalDescription(offer)
    send('offer', { viewerId, sdp: pc.localDescription.toJSON() })
  }

  const framesFor = new Map()   // viewerId → last time it asked
  const frameTimer = setInterval(() => {
    const now = Date.now()
    for (const [id, t] of framesFor) if (now - t > 10000) framesFor.delete(id)
    if (!framesFor.size) return
    const jpg = getFrame?.()
    if (jpg) send('frame', { jpg, at: now })
  }, 250)
  ch.on('broadcast', { event: 'hello' }, ({ payload }) => { if (payload.raw) rawFor.add(payload.viewerId); connect(payload.viewerId) })
    .on('broadcast', { event: 'want-frames' }, ({ payload }) => framesFor.set(payload.viewerId, Date.now()))
    .on('broadcast', { event: 'answer' }, ({ payload }) => peers.get(payload.viewerId)?.setRemoteDescription(payload.sdp).catch(() => {}))
    .on('broadcast', { event: 'ice' }, ({ payload }) => {
      if (payload.from === 'view') peers.get(payload.viewerId)?.addIceCandidate(payload.candidate).catch(() => {})
    })
    .subscribe(s => { if (s === 'SUBSCRIBED') send('publisher-up', {}) })

  return {
    /** Re-send to everyone, e.g. after switching lens. */
    refresh() { [...peers.keys()].forEach(connect) },
    /** Any screen connected, connecting or taking frames: keep the overlay video fresh. */
    watching: () => peers.size + framesFor.size > 0,
    count: () => [...peers.values()].filter(pc => pc.connectionState === 'connected').length + framesFor.size,
    stop() { clearInterval(frameTimer); peers.forEach(pc => pc.close()); peers.clear(); supabase.removeChannel(ch) },
  }
}

/**
 * Screen side. onStream(MediaStream|null), onStatus('waiting'|'connecting'|'live'|'lost').
 * Returns stop().
 */
export function startViewer({ onStream, onStatus, onFrame }) {
  if (!supabase || !window.RTCPeerConnection) { onStatus?.('unsupported'); return () => {} }
  const viewerId = crypto.randomUUID()
  let pc = null, retry = 0, raw = false, blackSince = 0, probe = 0, frames = false, frameAsk = 0, connectTimer = 0
  // Direct video blocked (or too slow to connect): switch to frames through the channel
  const useFrames = () => {
    if (frames) return
    frames = true; clearTimeout(connectTimer); pc?.close(); pc = null
    onStream?.(null); onStatus?.('frames')
    const ask = () => send('want-frames', { viewerId })
    ask(); frameAsk = setInterval(ask, 4000)
  }
  const ch = supabase.channel(RTC, { config: { broadcast: { self: false } } })
  const send = (event, payload) => ch.send({ type: 'broadcast', event, payload })
  const hello = () => { if (!pc) onStatus?.('waiting'); send('hello', { viewerId, raw }) }

  ch.on('broadcast', { event: 'offer' }, async ({ payload }) => {
      if (payload.viewerId !== viewerId || frames) return
      clearTimeout(connectTimer)
      connectTimer = setTimeout(() => { if (pc?.connectionState !== 'connected') useFrames() }, 9000)
      pc?.close()
      pc = new RTCPeerConnection(ICE)
      onStatus?.('connecting')
      pc.ontrack = e => { onStream?.(e.streams[0]); watchForBlack(e.streams[0]); watchForStall(pc) }
      pc.onicecandidate = e => e.candidate && send('ice', { viewerId, from: 'view', candidate: e.candidate.toJSON() })
      pc.onconnectionstatechange = () => {
        if (pc.connectionState === 'connected') { clearTimeout(connectTimer); onStatus?.('live') }
        else if (pc.connectionState === 'failed') useFrames()
        else if (pc.connectionState === 'disconnected') { onStatus?.('lost'); onStream?.(null) }
      }
      await pc.setRemoteDescription(payload.sdp)
      const answer = await pc.createAnswer()
      await pc.setLocalDescription(answer)
      send('answer', { viewerId, sdp: pc.localDescription.toJSON() })
    })
    .on('broadcast', { event: 'ice' }, ({ payload }) => {
      if (payload.viewerId === viewerId && payload.from === 'pub') pc?.addIceCandidate(payload.candidate).catch(() => {})
    })
    .on('broadcast', { event: 'publisher-up' }, () => { if (!frames) hello() })
    .on('broadcast', { event: 'frame' }, ({ payload }) => { if (frames) { onFrame?.(payload.jpg); onStatus?.('frames-live') } })
    .subscribe(s => { if (s === 'SUBSCRIBED') hello() })

  // Video stops moving (phone asleep, tab in the background, link stuck): say so and reconnect
  let stallTimer = 0
  function watchForStall(conn) {
    clearInterval(stallTimer)
    let last = -1, since = 0
    stallTimer = setInterval(async () => {
      if (conn !== pc || conn.connectionState !== 'connected') return
      const stats = await conn.getStats().catch(() => null); if (!stats) return
      let frames = 0; stats.forEach(r => { if (r.type === 'inbound-rtp' && r.kind === 'video') frames = r.framesDecoded ?? 0 })
      if (frames !== last) { last = frames; since = Date.now(); return }
      if (Date.now() - since > 6000) { since = Date.now(); onStatus?.('stalled'); pc?.close(); pc = null; onStream?.(null); send('hello', { viewerId, raw }) }
    }, 2000)
  }

  // Some phones send the drawn-on overlay as black frames: if the picture stays
  // black, ask for the plain camera instead
  function watchForBlack(stream) {
    clearInterval(probe)
    if (raw) return
    const v = document.createElement('video'); v.muted = true; v.playsInline = true; v.srcObject = stream; v.play().catch(() => {})
    const c = document.createElement('canvas'); c.width = 32; c.height = 18
    const g = c.getContext('2d', { willReadFrequently: true })
    blackSince = 0
    probe = setInterval(() => {
      if (!v.videoWidth) return
      g.drawImage(v, 0, 0, 32, 18)
      const d = g.getImageData(0, 0, 32, 18).data
      let sum = 0; for (let i = 0; i < d.length; i += 4) sum += d[i] + d[i + 1] + d[i + 2]
      if (sum / (d.length / 4) > 24) { blackSince = 0; return }
      blackSince ||= Date.now()
      if (Date.now() - blackSince > 4000) { clearInterval(probe); raw = true; onStatus?.('retrying-plain'); pc?.close(); pc = null; send('hello', { viewerId, raw }) }
    }, 1000)
  }

  // Keep asking every few seconds until a camera answers or after it drops
  retry = setInterval(() => {
    if (!frames && (!pc || ['failed', 'disconnected', 'closed'].includes(pc.connectionState))) hello()
  }, 4000)

  return () => { clearInterval(retry); clearInterval(probe); clearInterval(frameAsk); clearTimeout(connectTimer); pc?.close(); supabase.removeChannel(ch) }
}

/** Trick state from the camera phone. Returns stop(). */
export function watchState(onState) {
  if (!supabase) return () => {}
  const ch = supabase.channel(STATE).on('broadcast', { event: 'state' }, ({ payload }) => onState(payload)).subscribe()
  const stop = () => { supabase.removeChannel(ch) }
  /** Remote control: send one command to the camera phone. */
  stop.send = cmd => ch.send({ type: 'broadcast', event: 'cmd', payload: cmd })
  return stop
}

// ── Game link (practice copy): Game Night ⇄ camera phone ─────────────────────
const GAME = 'shed-cam-game'

/** Game Night side: announce the open game every 3 s. Returns stop(). */
export function sendGame(getGame) {
  if (!supabase) return () => {}
  const ch = supabase.channel(GAME + '-out', { config: { broadcast: { self: false } } })
  const tick = () => { const g = getGame(); if (g) ch.send({ type: 'broadcast', event: 'game', payload: { ...g, at: Date.now() } }) }
  ch.subscribe(st => { if (st === 'SUBSCRIBED') tick() })
  const id = setInterval(tick, 3000)
  return () => { clearInterval(id); supabase.removeChannel(ch) }
}

/** Camera side: hear about the open game. Returns stop(). */
export function watchGame(onGame) {
  if (!supabase) return () => {}
  const ch = supabase.channel(GAME + '-out').on('broadcast', { event: 'game' }, ({ payload }) => onGame(payload)).subscribe()
  return () => { supabase.removeChannel(ch) }
}

/** Game Night side: take hands from the camera. handler(msg) → { ok, error? }. Returns stop(). */
export function watchHands(handler) {
  if (!supabase) return () => {}
  const seen = new Map()   // id → reply, so a resend doesn't log the hand twice
  const ch = supabase.channel(GAME + '-hands', { config: { broadcast: { self: false } } })
  ch.on('broadcast', { event: 'hand' }, async ({ payload }) => {
    if (!seen.has(payload.id)) seen.set(payload.id, handler(payload))
    const reply = await seen.get(payload.id)
    if (!reply.ok) seen.delete(payload.id)
    ch.send({ type: 'broadcast', event: 'ack', payload: { id: payload.id, ...reply } })
  }).subscribe()
  return () => { supabase.removeChannel(ch) }
}

/** Camera side: send a scored hand to Game Night; resolves with the reply or times out. */
export function sendHand(msg, timeoutMs = 8000) {
  if (!supabase) return Promise.resolve({ ok: false, error: 'Not connected' })
  return new Promise(resolve => {
    const ch = supabase.channel(GAME + '-hands', { config: { broadcast: { self: false } } })
    let done = false, resend = 0
    const finish = r => { if (done) return; done = true; clearInterval(resend); clearTimeout(timer); supabase.removeChannel(ch); resolve(r) }
    const timer = setTimeout(() => finish({ ok: false, error: 'Game Night didn’t answer. Is the practice app open on the game?' }), timeoutMs)
    ch.on('broadcast', { event: 'ack' }, ({ payload }) => { if (payload.id === msg.id) finish(payload) })
      .subscribe(st => {
        if (st !== 'SUBSCRIBED') return
        const send = () => ch.send({ type: 'broadcast', event: 'hand', payload: msg })
        send(); resend = setInterval(send, 2500)
      })
  })
}
