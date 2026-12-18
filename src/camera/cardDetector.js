// On-device card recognition. Expects a YOLO model (ONNX) trained on the Shed's
// 32-card deck at /models/sheepshead-cards.onnx, plus a class list in
// /models/sheepshead-cards.json (["QC","QS",...]). Until that's trained and
// added, createCardDetector() returns null and the page uses tap entry.

const MODEL_URL = '/models/sheepshead-cards.onnx'
const CLASSES_URL = '/models/sheepshead-cards.json'
const SIZE = 640
const ORT = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.23.0/dist'

export async function createCardDetector() {
  let classes
  try {
    const r = await fetch(CLASSES_URL)
    if (!r.ok || !(r.headers.get('content-type') ?? '').includes('json')) return null
    classes = await r.json()
  } catch { return null }

  // From the CDN, only when a model exists, so the app build stays small
  const ort = await import(/* @vite-ignore */ `${ORT}/ort.webgpu.min.mjs`)
  ort.env.wasm.wasmPaths = `${ORT}/`
  const session = await ort.InferenceSession.create(MODEL_URL, { executionProviders: ['webgpu', 'wasm'] })
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = SIZE
  const ctx = canvas.getContext('2d', { willReadFrequently: true })

  return {
    classes,
    /** Cards in view: [{ card, conf, box:{x,y,w,h} }] (box in 0–1 frame coords). */
    async detect(video, minConf = 0.35) {
      const vw = video.videoWidth, vh = video.videoHeight
      const scale = SIZE / Math.max(vw, vh)
      ctx.fillStyle = '#727272'; ctx.fillRect(0, 0, SIZE, SIZE)
      ctx.drawImage(video, 0, 0, vw * scale, vh * scale)
      const { data } = ctx.getImageData(0, 0, SIZE, SIZE)
      const input = new Float32Array(3 * SIZE * SIZE)
      for (let i = 0, p = 0; i < data.length; i += 4, p++) {
        input[p] = data[i] / 255; input[p + SIZE * SIZE] = data[i + 1] / 255; input[p + 2 * SIZE * SIZE] = data[i + 2] / 255
      }
      const out = await session.run({ [session.inputNames[0]]: new ort.Tensor('float32', input, [1, 3, SIZE, SIZE]) })
      return decodeYolo(out[session.outputNames[0]], classes, minConf, scale, vw, vh)
    },
  }
}

/** YOLOv8/11 output [1, 4 + classes, anchors] → boxes, with simple NMS per class. */
export function decodeYolo(tensor, classes, minConf, scale, vw, vh) {
  const [, rows, anchors] = tensor.dims
  const d = tensor.data, nc = rows - 4
  const found = []
  for (let a = 0; a < anchors; a++) {
    let best = 0, cls = -1
    for (let c = 0; c < nc; c++) { const v = d[(4 + c) * anchors + a]; if (v > best) { best = v; cls = c } }
    if (best < minConf) continue
    const cx = d[a], cy = d[anchors + a], w = d[2 * anchors + a], h = d[3 * anchors + a]
    found.push({ card: classes[cls], conf: best,
      box: { x: (cx - w / 2) / scale / vw, y: (cy - h / 2) / scale / vh, w: w / scale / vw, h: h / scale / vh } })
  }
  found.sort((p, q) => q.conf - p.conf)
  const keep = []
  for (const f of found) if (!keep.some(k => k.card === f.card && iou(k.box, f.box) > 0.4)) keep.push(f)
  return keep
}

function iou(a, b) {
  const x1 = Math.max(a.x, b.x), y1 = Math.max(a.y, b.y)
  const x2 = Math.min(a.x + a.w, b.x + b.w), y2 = Math.min(a.y + a.h, b.y + b.h)
  const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1)
  return inter / (a.w * a.h + b.w * b.h - inter || 1)
}

/** Grab the current frame as a small JPEG (base64, no prefix) for a cloud check. */
export function frameJpeg(video, maxSide = 1024) {
  const s = maxSide / Math.max(video.videoWidth, video.videoHeight)
  const c = document.createElement('canvas')
  c.width = Math.round(video.videoWidth * Math.min(1, s)); c.height = Math.round(video.videoHeight * Math.min(1, s))
  c.getContext('2d').drawImage(video, 0, 0, c.width, c.height)
  return c.toDataURL('image/jpeg', 0.8).split(',')[1]
}
