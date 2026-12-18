// On-device hand tracking (MediaPipe Hand Landmarker). Free, runs on the phone.
// Loaded only when the camera page starts, so the main app bundle is unchanged.

const VERSION = '0.10.21'
const WASM  = `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${VERSION}/wasm`
const MODEL = 'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task'

export async function createHandTracker() {
  const { FilesetResolver, HandLandmarker } = await import('@mediapipe/tasks-vision')
  const fileset = await FilesetResolver.forVisionTasks(WASM)
  const make = delegate => HandLandmarker.createFromOptions(fileset, {
    baseOptions: { modelAssetPath: MODEL, delegate },
    runningMode: 'VIDEO',
    numHands: 6,
    minHandDetectionConfidence: 0.4,
    minTrackingConfidence: 0.4,
  })
  let lm
  try { lm = await make('GPU') } catch { lm = await make('CPU') }

  return {
    /** Hands in this frame: [{ wrist:{x,y}, tip:{x,y}, points:[{x,y}] }], coords 0–1. */
    detect(video, ts) {
      const r = lm.detectForVideo(video, ts)
      return (r.landmarks ?? []).map(pts => ({
        wrist: pts[0], tip: pts[8], points: pts,
        center: { x: pts.reduce((s, p) => s + p.x, 0) / pts.length, y: pts.reduce((s, p) => s + p.y, 0) / pts.length },
      }))
    },
    close() { lm.close() },
  }
}

/**
 * Angle (degrees, 0 = right, 90 = down) from the table centre toward where an
 * arm comes from. The wrist sits nearer the player than the fingertips, so the
 * line tip → wrist points back at the player's seat.
 */
export function armAngle(hand) {
  const dx = hand.wrist.x - hand.tip.x, dy = hand.wrist.y - hand.tip.y
  // Blend with position: a hand far from centre is also on its owner's side
  const px = hand.center.x - 0.5, py = hand.center.y - 0.5
  return (Math.atan2(dy + py * 0.5, dx + px * 0.5) * 180 / Math.PI + 360) % 360
}

const angDiff = (a, b) => { const d = Math.abs(a - b) % 360; return d > 180 ? 360 - d : d }

/** The seated player whose calibrated angle is nearest, or null if too far off. */
export function seatForAngle(angle, seatAngles, maxOff = 40) {
  let best = null, bestD = Infinity
  for (const [pid, a] of Object.entries(seatAngles)) {
    const d = angDiff(angle, a)
    if (d < bestD) { bestD = d; best = pid }
  }
  return bestD <= maxOff ? best : null
}

/** Rough seat angles when nobody has calibrated: players evenly round the table, phone at the dealer's seat. */
export function defaultSeatAngles(order) {
  const n = order.length
  return Object.fromEntries(order.map((pid, i) => [pid, (90 + 360 * (i + 1) / (n + 1)) % 360]))
}
