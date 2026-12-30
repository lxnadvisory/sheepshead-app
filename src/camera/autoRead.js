// EXPERIMENTAL: automatic card reading for the camera page.
// 1. Watch the middle of the table for movement; when a hand pulls back and the
//    picture holds still, a card has probably landed.
// 2. Send one cropped photo to /api/read-cards (Claude).
// 3. Keep every photo with the card the table settled on, so a local model can be
//    trained from real nights later. Examples stay on this phone (IndexedDB) until exported.

const SIDE = 64                 // motion grid (pixels per side)
const MOVE = 10                 // mean grey-level change that counts as movement
export const SETTLE_MS = 700    // stillness needed after movement before a read

/** Movement in the centre square of the video, and how much of it looks like white card faces.
 *  step() ~8×/s; returns { moving, lastMove, pending, white }. */
export function createMotionWatch() {
  const c = document.createElement('canvas'); c.width = c.height = SIDE
  const g = c.getContext('2d', { willReadFrequently: true })
  let prev = null, lastMove = 0, pending = false
  return {
    step(video, now) {
      const vw = video.videoWidth, vh = video.videoHeight, s = Math.min(vw, vh) * 0.7
      g.drawImage(video, (vw - s) / 2, (vh - s) / 2, s, s, 0, 0, SIDE, SIDE)
      const d = g.getImageData(0, 0, SIDE, SIDE).data
      const grey = new Uint8Array(SIDE * SIDE)
      let white = 0
      for (let i = 0; i < grey.length; i++) {
        const R = d[i * 4], G = d[i * 4 + 1], B = d[i * 4 + 2]
        grey[i] = (R * 3 + G * 6 + B) / 10
        // card faces are bright and nearly colourless; card backs and the table aren't
        if (R > 165 && G > 165 && B > 165 && Math.max(R, G, B) - Math.min(R, G, B) < 45) white++
      }
      white /= grey.length
      let diff = 0
      if (prev) { for (let i = 0; i < grey.length; i++) diff += Math.abs(grey[i] - prev[i]); diff /= grey.length }
      prev = grey
      const moving = diff > MOVE
      if (moving) { lastMove = now; pending = true }
      return { moving, lastMove, pending, diff, white }
    },
    /** Call after a read so the next one waits for new movement. */
    consumed() { pending = false },
  }
}

/** Middle of the table (the same square the motion watch uses, 70% of the frame height), as base64 JPEG ≤ maxSide.
 *  Tighter than the full frame so cards in players' hands near the edges stay out, and each played card is bigger.
 *  Returns { image, crop } (crop in 0–1 frame units). */
export function cropJpeg(video, maxSide = 1024, frac = 0.7) {
  const vw = video.videoWidth, vh = video.videoHeight, s = Math.round(Math.min(vw, vh) * frac)
  const x0 = (vw - s) / 2, y0 = (vh - s) / 2, out = Math.min(maxSide, s)
  const c = document.createElement('canvas'); c.width = c.height = out
  c.getContext('2d').drawImage(video, x0, y0, s, s, 0, 0, out, out)
  return { image: c.toDataURL('image/jpeg', 0.85).split(',')[1], crop: { x: x0 / vw, y: y0 / vh, w: s / vw, h: s / vh } }
}

// ── Cost meter (per day, on this phone) ──────────────────────────────────────
const PRICE = { sonnet: [2, 10], haiku: [0.1, 0.5] }   // $ per million input / output tokens
const COST_KEY = 'shed_cam_cost'
const today = () => new Date().toLocaleDateString('en-CA')
export function loadCost() {
  try { const c = JSON.parse(localStorage.getItem(COST_KEY)); if (c?.date === today()) return c } catch { /* fresh */ }
  return { date: today(), reads: 0, usd: 0, right: 0, checked: 0 }
}
export function addCost(cost, tier, usage) {
  const [pi, po] = PRICE[tier] ?? PRICE.sonnet
  const usd = ((usage?.input_tokens ?? 0) * pi + (usage?.output_tokens ?? 0) * po) / 1e6
  const next = { ...cost, reads: cost.reads + 1, usd: cost.usd + usd }
  localStorage.setItem(COST_KEY, JSON.stringify(next))
  return next
}
export function saveCost(cost) { localStorage.setItem(COST_KEY, JSON.stringify(cost)) }

// ── Training examples (IndexedDB on this phone) ──────────────────────────────
const DB = 'shed-cam-train', STORE = 'examples'
function db() {
  return new Promise((ok, fail) => {
    const r = indexedDB.open(DB, 1)
    r.onupgradeneeded = () => r.result.createObjectStore(STORE, { keyPath: 'id' })
    r.onsuccess = () => ok(r.result); r.onerror = () => fail(r.error)
  })
}
async function tx(mode, fn) {
  const d = await db()
  return new Promise((ok, fail) => {
    const t = d.transaction(STORE, mode), s = t.objectStore(STORE)
    const out = fn(s)
    t.oncomplete = () => ok(out?.result ?? out); t.onerror = () => fail(t.error)
  })
}
export const putExample = ex => tx('readwrite', s => s.put(ex)).catch(() => {})
export async function patchExamples(ids, fn) {
  const d = await db().catch(() => null); if (!d) return
  const t = d.transaction(STORE, 'readwrite'), s = t.objectStore(STORE)
  for (const id of ids) { const g = s.get(id); g.onsuccess = () => g.result && s.put(fn(g.result)) }
  return new Promise(ok => { t.oncomplete = ok; t.onerror = ok })
}
export const countExamples = () => tx('readonly', s => s.count()).catch(() => 0)
export const allExamples = () => tx('readonly', s => s.getAll()).catch(() => [])
export const clearExamples = () => tx('readwrite', s => s.clear()).catch(() => {})

/** Download every example as one JSON file (photos inline) for training. */
export async function exportExamples() {
  const all = await allExamples()
  const blob = new Blob([JSON.stringify({ version: 1, deck: 'sheepshead-32', examples: all })], { type: 'application/json' })
  const a = document.createElement('a')
  a.href = URL.createObjectURL(blob); a.download = `shed-card-training-${today()}.json`; a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 5000)
  return all.length
}
