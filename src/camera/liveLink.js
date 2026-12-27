// Live link from the camera phone to other screens (the app's camera window,
// /cam?watch). Video goes phone → screen directly over WebRTC; Supabase Realtime
// broadcast only carries the handshake and the trick state. Nothing is stored.
import { supabase } from '../supabase.js'

const RTC = 'shed-cam-rtc'
export const STATE = 'shed-cam-live'
const ICE = { iceServers: [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }] }

/** Camera phone side. Sends `stream` to every screen that asks. Returns stop(). */
export function startPublisher(getStream) {
  if (!supabase || !window.RTCPeerConnection) return () => {}
  const peers = new Map()   // viewerId → RTCPeerConnection
  const ch = supabase.channel(RTC, { config: { broadcast: { self: false } } })
  const send = (event, payload) => ch.send({ type: 'broadcast', event, payload })

  const connect = async viewerId => {
    peers.get(viewerId)?.close()
    const stream = getStream()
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

  ch.on('broadcast', { event: 'hello' }, ({ payload }) => connect(payload.viewerId))
    .on('broadcast', { event: 'answer' }, ({ payload }) => peers.get(payload.viewerId)?.setRemoteDescription(payload.sdp).catch(() => {}))
    .on('broadcast', { event: 'ice' }, ({ payload }) => {
      if (payload.from === 'view') peers.get(payload.viewerId)?.addIceCandidate(payload.candidate).catch(() => {})
    })
    .subscribe(s => { if (s === 'SUBSCRIBED') send('publisher-up', {}) })

  return {
    /** Re-send to everyone, e.g. after switching lens. */
    refresh() { [...peers.keys()].forEach(connect) },
    count: () => peers.size,
    stop() { peers.forEach(pc => pc.close()); peers.clear(); supabase.removeChannel(ch) },
  }
}

/**
 * Screen side. onStream(MediaStream|null), onStatus('waiting'|'connecting'|'live'|'lost').
 * Returns stop().
 */
export function startViewer({ onStream, onStatus }) {
  if (!supabase || !window.RTCPeerConnection) { onStatus?.('unsupported'); return () => {} }
  const viewerId = crypto.randomUUID()
  let pc = null, retry = 0
  const ch = supabase.channel(RTC, { config: { broadcast: { self: false } } })
  const send = (event, payload) => ch.send({ type: 'broadcast', event, payload })
  const hello = () => { onStatus?.('waiting'); send('hello', { viewerId }) }

  ch.on('broadcast', { event: 'offer' }, async ({ payload }) => {
      if (payload.viewerId !== viewerId) return
      pc?.close()
      pc = new RTCPeerConnection(ICE)
      onStatus?.('connecting')
      pc.ontrack = e => { onStream?.(e.streams[0]); onStatus?.('live') }
      pc.onicecandidate = e => e.candidate && send('ice', { viewerId, from: 'view', candidate: e.candidate.toJSON() })
      pc.onconnectionstatechange = () => {
        if (['failed', 'disconnected'].includes(pc.connectionState)) { onStatus?.('lost'); onStream?.(null) }
      }
      await pc.setRemoteDescription(payload.sdp)
      const answer = await pc.createAnswer()
      await pc.setLocalDescription(answer)
      send('answer', { viewerId, sdp: pc.localDescription.toJSON() })
    })
    .on('broadcast', { event: 'ice' }, ({ payload }) => {
      if (payload.viewerId === viewerId && payload.from === 'pub') pc?.addIceCandidate(payload.candidate).catch(() => {})
    })
    .on('broadcast', { event: 'publisher-up' }, hello)
    .subscribe(s => { if (s === 'SUBSCRIBED') hello() })

  // Keep asking every few seconds until a camera answers or after it drops
  retry = setInterval(() => {
    if (!pc || ['failed', 'disconnected', 'closed'].includes(pc.connectionState)) hello()
  }, 4000)

  return () => { clearInterval(retry); pc?.close(); supabase.removeChannel(ch) }
}

/** Trick state from the camera phone. Returns stop(). */
export function watchState(onState) {
  if (!supabase) return () => {}
  const ch = supabase.channel(STATE).on('broadcast', { event: 'state' }, ({ payload }) => onState(payload)).subscribe()
  return () => { supabase.removeChannel(ch) }
}
