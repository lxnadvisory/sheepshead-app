# Camera scoring (experiment)

`/cam` turns a phone pointed down at the table into a scorer. **Practice mode
only:** it keeps its own scoreboard in the phone's browser storage and never
writes to Supabase or the real game. The rest of the app is untouched (one
lazy-loaded route in `src/main.jsx`, one rewrite in `vercel.json`).

## How it works
| Piece | Where | Cost |
|---|---|---|
| Rules engine: play order, trick winner, voids, partner (called jack), bury = the 2 unseen cards, points, Shed Clean / No Tricks / Smith | `src/camera/rules.js` (tests: `tests/cameraRules.test.mjs`) | free |
| Live video, recording to a file on the phone (MediaRecorder) | `CameraPage.jsx` | free |
| Hand tracking (MediaPipe Hand Landmarker, on the phone) → which seat an arm came from; flags out-of-turn plays | `handTracker.js` | free |
| Card recognition: YOLO model on the phone (ONNX Runtime Web), once trained | `cardDetector.js`, model in `public/models/` | free |
| Hard frames only: Claude reads one photo | `api/read-cards.js` (Sonnet 5.5) | ~half a cent per call |
| Live video + tracking overlay to other screens: WebRTC straight from the phone (Supabase Realtime broadcast only for the handshake and trick state, no table) | `liveLink.js`, the 📷 Camera window on Game Night (`CameraCorner.jsx`), `/cam?watch` | free |

Who played a card mostly comes from the rules: the leader is known (dealer's
left, then each trick's winner), so the order is fixed. Hand tracking is a
cross-check. Card reads are re-ranked by the rules: a card already played is
dropped, a suit the player already showed void in is pushed way down.

Until the card model exists, the page uses tap entry (the grid hides played
cards and greys out impossible ones).

**Picker:** guessed from the camera before the first card (whose arm reaches in
for the blind; with the card model, face-down cards leaving the middle and the
bury going down). Shown as a suggestion with a one-tap fix (`pickerGuess.js`).

**Partner (house rule, Jake Dec 26):** always J♦. Someone else plays J♦ → they're
the partner. J♦ in the bury → going alone. Picker played J♦ → partner is whoever
played J♥; if the picker held that too, J♠; then J♣; picker held all four →
alone. A jack in the bury counts as the picker's. One-tap fix at the end of the
hand (`autoJack` in `rules.js`). Going alone by choice ("jacking off") is a button the table taps during the hand.

**Lens:** prefers the phone's ultra-wide (0.5x) back camera when the browser
lists it, or zoom below 1 when the camera supports it; a Lens row switches.

Not read yet: cracks, re-cracks, blitzes, doublers, last-round ×2, leasters.

## Training the card model (needs Jake)
1. Film the Shed deck on the real table with the phone in its mount: lay out
   tricks of 1–5 cards, overlap them, rotate them, different lighting. About
   10–15 minutes of video total, plus a few of hands reaching in.
2. We pull ~1,500 frames, label them (32 classes, names exactly as in
   `DECK`, e.g. `QC`, `10D`, plus `BACK` for face-down cards so the blind and bury can be spotted), and train a small YOLO (`yolo11n`, 640px):
   ```
   pip install ultralytics
   yolo detect train data=shed-cards.yaml model=yolo11n.pt imgsz=640 epochs=150
   yolo export model=runs/detect/train/weights/best.pt format=onnx imgsz=640 opset=17
   ```
3. Copy `best.onnx` to `public/models/sheepshead-cards.onnx` and the class
   list (JSON array, in training class order) to
   `public/models/sheepshead-cards.json`. The page picks it up automatically.

## Before it touches the real game (needs Jake's OK)
A "Send to Log Hand" step that opens the existing Log Hand form pre-filled
(picker, partner, points, Shed Clean, Smith) for a human to confirm.

## Practice copy (Vercel previews)
Preview builds set `VITE_PRACTICE=1` (`vite.config.js`). Then `src/supabase.js`
hands out a read-only client (selects and live broadcast only; every insert,
update, delete and rpc is refused) and the scoring store runs on this device's
storage, seeded with the real player names. A banner says so on every page.
Production builds are unchanged.

In the practice copy, Game Night shows the live camera under the score totals
(`CameraPanel.jsx`), tells `/cam` who's dealt in, who deals and the doublers,
and logs each hand the camera scores into that game through the normal
`addHand` (same checks as + Log Hand).

## Shadow mode and cam_hands (Dec 27)
On `/cam`, "Shadow a real game" follows a real active night read-only (seat
order, dealer, hand number, doublers; polled every 8 s) while the table logs
it in the real app as usual. Each camera-scored hand is saved to `cam_hands`
(the one table the practice copy may write; see
`supabase/migrations/20261227_cam_hands.sql`) with every card, who played it
and how it was read (tap / model / Claude), tricks, bury, picker, partner,
points, blitzes, cracks and flags. `/cam?compare` lines it up against the real
`hands`, hand by hand. Blitzes, cracks and re-cracks are taps on the camera
page; a blitz is suggested when the card model sees both queens shown before
the first lead.
