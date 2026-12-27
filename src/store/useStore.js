import { useState, useCallback, useEffect, useRef } from 'react'
import { getDisplayName as computeDisplayName } from '../utils/displayName'
import { supabase, hasSupabase, PRACTICE } from '../supabase'
import * as db from '../db'
import { nextActiveDealerIndex, ensureActiveDealer, deriveDealerIndex, getSitOuts } from '../utils/dealer'
import { handParticipants, sitOutsOf, isPickHand } from '../utils/hands'

// Most players at one table: five play each hand, up to two sit out
const MAX_SEATS = 7

/** Conservation: no hand is saved unless its scores sum to 0. */
function assertBalanced(hand) {
  const sum = Object.values(hand.scores ?? {}).reduce((a, d) => a + d, 0)
  if (Math.abs(sum) > 0.001) {
    throw new Error(`Scores don't add up to 0 (sum ${sum > 0 ? '+' : ''}${sum}) — hand NOT saved.`)
  }
}

const SAVE_LABEL = { fup: 'Save F-Up', leaster: 'Save leaster', pass: 'Save all-pass' }

// ── Default data ──────────────────────────────────────────────────────────────
const DEFAULT_PLAYERS = [
  { id: 'jake',   firstName: 'Jake',   lastName: 'Carey',  venmo: 'Jake-Carey', phone: '', email: '', photo: null },
  { id: 'bubba',  firstName: 'Bubba',  lastName: '',       venmo: 'Bubba',      phone: '', email: '', photo: null },
  { id: 'landon', firstName: 'Landon', lastName: '',       venmo: 'Landon',     phone: '', email: '', photo: null },
  { id: 'jen',    firstName: 'Jen',    lastName: '',       venmo: 'Jen',        phone: '', email: '', photo: null },
  { id: 'matt',   firstName: 'Matt',   lastName: '',       venmo: 'Matt',       phone: '', email: '', photo: null },
  { id: 'kelsey', firstName: 'Kelsey', lastName: '',       venmo: 'Kelsey',     phone: '', email: '', photo: null },
]

// ── localStorage helpers ──────────────────────────────────────────────────────
function load(key, fallback) {
  try { const v = localStorage.getItem(key); return v ? JSON.parse(v) : fallback }
  catch { return fallback }
}
function save(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)) } catch {}
}

// ── Session cache ─────────────────────────────────────────────────────────────
// shed:sessions is this device's own games plus a read-only cache of the DB.
// Sessions this device didn't play are only (re)written from a copy the DB
// handed us this run (`fromDb`); otherwise the earlier cached entry is kept.
// `fromDb` / `stale` are in-memory only.
const PLAYED_HERE_KEY = 'shed:playedHere'
const loadPlayedHere = () => new Set(load(PLAYED_HERE_KEY, []))
function markPlayedHere(sessionId) {
  const ids = loadPlayedHere()
  if (ids.has(sessionId)) return
  ids.add(sessionId)
  save(PLAYED_HERE_KEY, [...ids])
}

function saveSessions(sessions) {
  const playedHere = loadPlayedHere()
  const cached     = new Map(load('shed:sessions', []).map(s => [s.id, s]))
  save('shed:sessions', sessions.map(sess => {
    const { fromDb, stale: _stale, ...plain } = sess
    if (fromDb || playedHere.has(sess.id) || !cached.has(sess.id)) return plain
    return cached.get(sess.id)
  }))
}

// ── Migration helpers ─────────────────────────────────────────────────────────
function migratePlayers(players) {
  return players.map(p => ({
    phone: '', email: '', lastName: '', photo: null,
    ...p,
    firstName: p.firstName ?? p.name ?? '',
  }))
}

function migrateSessions(sessions) {
  return sessions.map(s => ({
    dealerIndex: 0,
    lastRoundRemaining: 0,
    leftPlayers: [],
    ...s,
  }))
}

const activeCount = sess => sess.players.filter(p => !(sess.leftPlayers ?? []).includes(p)).length

/**
 * Save a new seat order and rewrite the stored hands to match (seat_deltas is
 * positional). Checked up front so nothing is written if the hands can't be
 * reseated; if rewriting fails partway, hands and seat order are put back.
 */
async function writeSeatOrder(sessionId, hands, oldOrder, newOrder) {
  const stuck = hands.filter(h => h.unseatedDeltas?.length)
  if (stuck.length) {
    throw new Error(
      `Hands ${stuck.map(h => '#' + h.handNumber).join(', ')} have scores for a seat this night doesn't list. ` +
      "Fix the night's seat order in the database before moving players.")
  }
  await db.updateSession(sessionId, { players: newOrder })
  if (!hands.length) return
  try {
    await db.reseatHands(hands, newOrder)
  } catch (err) {
    await db.reseatHands(hands, oldOrder).catch(e => console.error('[Supabase] Reseat rollback failed:', e))
    await db.updateSession(sessionId, { players: oldOrder }).catch(e => console.error('[Supabase] Seat order rollback failed:', e))
    throw err
  }
}

const startOfToday = () => { const d = new Date(); d.setHours(0, 0, 0, 0); return d }

// ── Which table this device is running ───────────────────────────────────────
// With two tables live on two computers, each computer must stay on its own
// session. null = no choice yet, 'setup' = this device asked for the table list.
const DEVICE_SESSION_KEY = 'shed:deviceSession'
function loadDeviceSession() {
  try { return localStorage.getItem(DEVICE_SESSION_KEY) } catch { return null }
}

// ── UUID migration ────────────────────────────────────────────────────────────
// Supabase UUID columns require proper UUID format. On first Supabase connect,
// migrate all local IDs (e.g. 'jake', 'p_xxx', 'h_xxx') to crypto.randomUUID().

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const isUUID  = id => Boolean(id && UUID_RE.test(id))

function ensureUUIDs(state) {
  const needsMigration =
    state.players.some(p => !isUUID(p.id)) ||
    state.sessions.some(s =>
      !isUUID(s.id) ||
      (s.hands || []).some(h => !isUUID(h.id))
    )
  if (!needsMigration) return state

  // Build a map of old-id → new-uuid (stable within this call)
  const idMap = {}
  const mapId = id => {
    if (!id) return id
    if (isUUID(id)) return id
    if (!idMap[id]) idMap[id] = crypto.randomUUID()
    return idMap[id]
  }
  const mapIds    = ids    => (ids    || []).map(mapId)
  const mapScores = scores => scores
    ? Object.fromEntries(Object.entries(scores).map(([k, v]) => [mapId(k), v]))
    : scores
  const mapBlitzes = blitzes => blitzes
    ? Object.fromEntries(Object.entries(blitzes).map(([k, v]) => [mapId(k), v]))
    : blitzes

  const players  = state.players.map(p => ({ ...p, id: mapId(p.id) }))
  const sessions = state.sessions.map(sess => ({
    ...sess,
    id:      mapId(sess.id),
    players: mapIds(sess.players),
    hands:   (sess.hands || []).map(h => ({
      ...h,
      id:         mapId(h.id),
      picker:     mapId(h.picker),
      partner:    mapId(h.partner),
      dealerPid:  mapId(h.dealerPid),
      scores:     mapScores(h.scores),
      crackers:   mapIds(h.crackers),
      recrackers: mapIds(h.recrackers),
      blitzes:    mapBlitzes(h.blitzes),
    })),
  }))

  return { players, sessions }
}

// ── Initial state ─────────────────────────────────────────────────────────────
function initState() {
  const playedHere = loadPlayedHere()
  return {
    players:  migratePlayers(load('shed:players',  DEFAULT_PLAYERS)),
    // Until the DB load lands, other devices' nights are only a cached copy
    sessions: migrateSessions(load('shed:sessions', []))
      .map(s => hasSupabase && !playedHere.has(s.id) ? { ...s, stale: true } : s),
  }
}

// ── The hook ──────────────────────────────────────────────────────────────────
export function useStore() {
  const [state,    setState]    = useState(initState)
  const [isLoading, setIsLoading] = useState(false)
  const [syncError, setSyncError] = useState(null)
  const [writeError, setWriteError] = useState(null)
  const [loadWarnings, setLoadWarnings] = useState([])
  const [deviceSession, setDeviceSessionState] = useState(loadDeviceSession)

  const setDeviceSession = useCallback((value) => {
    try {
      if (value) localStorage.setItem(DEVICE_SESSION_KEY, value)
      else localStorage.removeItem(DEVICE_SESSION_KEY)
    } catch {}
    setDeviceSessionState(value)
  }, [])

  // Mirror of latest state for reading inside async callbacks
  // (React batches setState, so we can't rely on closure-captured `state`).
  const stateRef = useRef(state)

  const update = useCallback((updater) => {
    setState(prev => {
      const next = updater(prev)
      stateRef.current = next
      save('shed:players',  next.players)
      saveSessions(next.sessions)
      return next
    })
  }, [])

  /**
   * Run a Supabase write before touching local state. On failure: log the raw
   * Supabase error, surface a red banner, and throw so the caller keeps its form
   * open. Callers must only update local state after this resolves.
   */
  const persist = useCallback(async (label, fn) => {
    if (!hasSupabase) return
    try {
      await fn()
    } catch (err) {
      console.error(`[Supabase] ${label} failed:`, err)
      const detail = err?.message || err?.details || String(err)
      const msg = `${label} failed — NOT saved. ${detail}`
      setWriteError(msg)
      throw new Error(msg)
    }
  }, [])

  const clearWriteError = useCallback(() => setWriteError(null), [])

  /**
   * Save the dealer and left players so a reload or another device sees them.
   * Called after the local change; a failure shows the red banner but doesn't
   * undo the local change (the next successful sync rewrites both).
   */
  const syncDealer = useCallback(async (sessionId, players, dealerIndex, leftPlayers) => {
    if (!hasSupabase) return
    try {
      await db.updateSession(sessionId, { dealerPid: players[dealerIndex] ?? null, leftPlayers })
    } catch (err) {
      console.error('[Supabase] Saving dealer / left players failed:', err)
      setWriteError(`Dealer / left players didn't save — other devices and a reload may show the wrong dealer. ${err?.message || err}`)
    }
  }, [])

  // ── Initial Supabase load ────────────────────────────────────────────────
  useEffect(() => {
    if (!hasSupabase) return

    async function loadAndSync() {
      setIsLoading(true)
      setSyncError(null)

      try {
        // 1. Migrate local IDs to UUID format so they can be stored in Supabase
        const local = ensureUUIDs(stateRef.current)
        if (local !== stateRef.current) {
          console.log('[Supabase] Migrated local IDs to UUID format')
          update(() => local)
        }

        // 2. Load from Supabase
        console.log('[Supabase] Loading players and sessions...')
        const [dbPlayers, dbSessions] = await Promise.all([
          db.getPlayers(),
          db.getSessions(),
        ])
        console.log(`[Supabase] Found ${dbPlayers.length} players, ${dbSessions.length} sessions in DB`)

        // 3. Load hands for each session. One bad session must not take down the
        //    whole load — fall back to this device's copy and say so.
        const warnings = []  // { sessionId, text } — sessionId null = not tied to one night
        const sessionsWithHands = await Promise.all(
          dbSessions.map(async sess => {
            const localSess = local.sessions.find(s => s.id === sess.id)
            const dateLabel = new Date(sess.date).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
            let hands
            try {
              // One retry: a dropped request shouldn't leave a night showing no hands
              const res = await db.getHandsBySession(sess.id, sess.players)
                .catch(() => db.getHandsBySession(sess.id, sess.players))
              hands = res.hands
              res.issues.forEach(msg => warnings.push({ sessionId: sess.id, text: `${dateLabel}: ${msg}` }))
            } catch (err) {
              console.error(`[Supabase] Loading hands for session ${sess.id} failed:`, err)
              const localHands = localSess?.hands ?? []
              warnings.push({ sessionId: sess.id, text: `${dateLabel}: hands could not be loaded from the database (${err?.message || err}) — ` +
                (localHands.length ? `showing this device's saved copy (${localHands.length} hands), which may be out of date.` : 'none are shown until the next reload.') })
              return { ...sess, ...(localSess ?? {}), id: sess.id, players: sess.players, active: sess.active, hands: localHands, stale: true }
            }

            // Dealer and left players come from the DB. Sessions saved before
            // dealer_pid existed keep the old behaviour below.
            const stored = sess.dealerPid
              ? { leftPlayers: sess.leftPlayers, dealerIndex: deriveDealerIndex(sess.players, sess.leftPlayers, sess.dealerPid, hands.length) }
              : null

            if (!localSess) {
              const leftPlayers = sess.leftPlayers ?? []
              return { ...sess, hands, fromDb: true,
                ...(stored ?? { leftPlayers, dealerIndex: deriveDealerIndex(sess.players, leftPlayers, null, hands.length) }) }
            }

            // Hands this device has that the DB doesn't — don't hide that silently
            const dbIds   = new Set(hands.map(h => h.id))
            const missing = (localSess.hands ?? []).filter(h => !dbIds.has(h.id))
            if (missing.length > 0) {
              warnings.push({ sessionId: sess.id, text:
                `${dateLabel}: ${missing.length} hand(s) on this device are not in the database and are not shown: ` +
                missing.map(h => `#${h.handNumber}${h.handType === 'fup' ? ' (F-Up)' : ''}`).join(', ')
              })
            }

            // lastRoundRemaining isn't stored: keep this device's value when it
            // has seen exactly the same hands. Old sessions (no dealer_pid) also
            // keep this device's dealer / left players, as before.
            const sameHands   = missing.length === 0 && (localSess.hands?.length ?? 0) === hands.length
            const leftPlayers = stored?.leftPlayers ?? localSess.leftPlayers ?? sess.leftPlayers ?? []
            const dealerIndex = stored?.dealerIndex ?? ensureActiveDealer(sess.players, leftPlayers,
              sameHands ? (localSess.dealerIndex ?? 0) : deriveDealerIndex(sess.players, [], null, hands.length))
            return {
              ...sess,
              hands,
              fromDb: true,
              leftPlayers,
              dealerIndex,
              ...(sameHands ? { lastRoundRemaining: localSess.lastRoundRemaining ?? 0 } : {}),
            }
          })
        )

        // Several live tables on the same night is normal; live nights from
        // earlier days are the ones that were never finalized.
        const activeSessions = sessionsWithHands.filter(s => s.active && new Date(s.date) < startOfToday())
        if (activeSessions.length > 0) {
          warnings.push({ sessionId: null, text:
            `${activeSessions.length} game night${activeSessions.length > 1 ? 's' : ''} from an earlier day ${activeSessions.length > 1 ? 'are' : 'is'} still marked live (` +
            activeSessions.map(s => `${new Date(s.date).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}: ${s.hands.length} hands`).join('; ') +
            `). Open it from ⇄ Tables to finalize or delete it.`
          })
        }

        if (warnings.length > 0) console.warn('[Supabase] Load warnings:', warnings)
        setLoadWarnings(warnings)

        if (dbPlayers.length > 0 || sessionsWithHands.length > 0) {
          // Supabase has data — always use it as the source of truth.
          // Never overwrite with local state on load.
          const players = dbPlayers.length > 0 ? dbPlayers : local.players

          // Warn if local has sessions with hands that are absent from Supabase.
          // This can happen when a device was offline during a game and its local
          // history diverged. Supabase wins; local-only sessions are discarded.
          const dbSessionIds = new Set(sessionsWithHands.map(s => s.id))
          const orphaned     = local.sessions.filter(s => (s.hands?.length ?? 0) > 0 && !dbSessionIds.has(s.id))
          if (orphaned.length > 0) {
            console.warn(
              `[Supabase] Conflict: ${orphaned.length} local session(s) with hand data not found in Supabase — ` +
              `Supabase wins, local-only data discarded.`,
              orphaned.map(s => ({ id: s.id, hands: s.hands.length, date: s.date }))
            )
          }

          update(() => ({ players, sessions: sessionsWithHands }))
          console.log('[Supabase] State hydrated from DB')
        } else {
          // Supabase returned empty. Guard against pushing default/blank state:
          // only proceed if local actually has sessions with hands logged.
          // A fresh device (or one where Supabase silently returned nothing due to
          // RLS / network) should never push DEFAULT_PLAYERS or empty sessions,
          // as that would clobber data another device may have just written.
          const localSessionsWithHands = local.sessions.filter(s => (s.hands?.length ?? 0) > 0)

          if (localSessionsWithHands.length === 0) {
            console.log('[Supabase] Supabase empty and no local game data — skipping push to avoid overwriting with defaults')
            return  // stay local-only; nothing meaningful to sync
          }

          // First-time sync: local has genuine game history that Supabase doesn't have yet.
          console.log(`[Supabase] DB empty — pushing ${local.players.length} players and ${local.sessions.length} sessions from localStorage`)

          const playerResults = await Promise.allSettled(
            local.players.map(p => db.savePlayer(p))
          )
          const playerOk  = playerResults.filter(r => r.status === 'fulfilled').length
          const playerErr = playerResults.filter(r => r.status === 'rejected')
          playerErr.forEach(r => console.error('[Supabase] savePlayer failed:', r.reason))
          console.log(`[Supabase] Migrated ${playerOk}/${local.players.length} players to Supabase`)

          for (const session of local.sessions) {
            try {
              await db.createSession(session)
              const handResults = await Promise.allSettled(
                session.hands.map(h => db.addHand(h, session.id, session.players))
              )
              const handOk  = handResults.filter(r => r.status === 'fulfilled').length
              const handErr = handResults.filter(r => r.status === 'rejected')
              handErr.forEach(r => console.error('[Supabase] addHand failed:', r.reason))
              console.log(`[Supabase] Migrated session ${session.id.slice(0, 8)}… with ${handOk}/${session.hands.length} hands`)
            } catch (err) {
              console.error('[Supabase] createSession failed:', err)
            }
          }
        }
      } catch (err) {
        console.error('[Supabase] initial load failed:', err)
        setSyncError('Sync unavailable — using local data')
        setLoadWarnings([{
          sessionId: null,
          text: `Could not load from the database (${err?.message || err}). Showing this device's saved copy, which may be missing hands logged elsewhere.`,
        }])
      } finally {
        setIsLoading(false)
      }
    }

    loadAndSync()
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  // ── PRACTICE copy: real player names, read-only; games stay on this device ──
  useEffect(() => {
    if (!PRACTICE || !supabase) return
    supabase.from('players_public').select('id, first_name, last_name, photo').then(({ data, error }) => {
      if (error || !data?.length) return
      const real = data.map(r => ({ id: r.id, firstName: r.first_name || '', lastName: r.last_name || '',
        phone: '', email: '', venmo: '', photo: r.photo || null }))
      const realIds = new Set(real.map(p => p.id))
      update(s => {
        const used = new Set(s.sessions.flatMap(x => x.players ?? []))
        // keep local-only players that a practice game uses; drop the built-in samples
        const extra = s.players.filter(p => !realIds.has(p.id) && used.has(p.id))
        return { ...s, players: [...real, ...extra] }
      })
    })
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  // ── Real-time subscription (hands table) ─────────────────────────────────
  useEffect(() => {
    if (!hasSupabase) return

    const channel = supabase
      .channel('shed-hands')
      .on(
        'postgres_changes',
        { event: 'INSERT', schema: 'public', table: 'hands' },
        payload => {
          const row = payload.new
          setState(prev => {
            const sess = prev.sessions.find(s => s.id === row.session_id)
            if (!sess) return prev
            // Skip hands we just wrote ourselves (already in local state)
            if (sess.hands.some(h => h.id === row.id)) return prev

            const hand     = db.dbRowToHand(row, sess.players)
            const newHands = [...sess.hands, hand]
              .sort((a, b) => a.handNumber - b.handNumber)
            // The dealer moves with the sessions UPDATE (dealer_pid) the scoring
            // device writes next — never guessed from the hand count here.
            const updated = prev.sessions.map(s =>
              s.id === row.session_id ? { ...s, hands: newHands } : s
            )
            const next = { ...prev, sessions: updated }
            stateRef.current = next
            saveSessions(next.sessions)
            return next
          })
        }
      )
      .on(
        'postgres_changes',
        { event: 'DELETE', schema: 'public', table: 'hands' },
        payload => {
          const deletedId = payload.old?.id
          if (!deletedId) return
          setState(prev => {
            const updated = prev.sessions.map(s => ({
              ...s,
              hands: s.hands
                .filter(h => h.id !== deletedId)
                .map((h, i) => ({ ...h, handNumber: i + 1 })),
            }))
            const next = { ...prev, sessions: updated }
            stateRef.current = next
            saveSessions(next.sessions)
            return next
          })
        }
      )
      .on(
        'postgres_changes',
        { event: 'UPDATE', schema: 'public', table: 'sessions' },
        payload => {
          // Mirrors live/ended (a combined finalize on the other table's computer
          // closes this table too), the dealer and who has left. Seat order is
          // left alone so an in-progress local change can't be clobbered.
          const row = payload.new
          if (!row?.id || !row.status) return
          setState(prev => {
            const sess = prev.sessions.find(s => s.id === row.id)
            if (!sess) return prev
            const active      = row.status === 'active'
            const leftPlayers = Array.isArray(row.left_players) ? row.left_players : (sess.leftPlayers ?? [])
            const dealerIndex = row.dealer_pid && sess.players.includes(row.dealer_pid)
              ? ensureActiveDealer(sess.players, leftPlayers, sess.players.indexOf(row.dealer_pid))
              : sess.dealerIndex
            const same = sess.active === active && sess.dealerIndex === dealerIndex &&
              (sess.leftPlayers ?? []).join() === leftPlayers.join()
            if (same) return prev
            const next = { ...prev, sessions: prev.sessions.map(s => s.id === row.id ? { ...s, active, leftPlayers, dealerIndex } : s) }
            stateRef.current = next
            saveSessions(next.sessions)
            return next
          })
        }
      )
      .subscribe((status) => {
        console.log('[Supabase] Real-time subscription status:', status)
      })

    return () => supabase.removeChannel(channel)
  }, []) // once on mount

  // ── Player actions ───────────────────────────────────────────────────────
  const addPlayer = useCallback(({ firstName, lastName = '', venmo = '', phone = '', email = '', photo = null }) => {
    const id = crypto.randomUUID()
    const player = {
      id,
      firstName: firstName.trim(),
      lastName:  lastName.trim(),
      venmo:     venmo.trim(),
      phone:     phone.trim(),
      email:     email.trim(),
      photo,
    }
    update(s => ({ ...s, players: [...s.players, player] }))
    if (hasSupabase) db.savePlayer(player).catch(console.error)
  }, [update])

  const updatePlayer = useCallback((id, changes) => {
    update(s => ({ ...s, players: s.players.map(p => p.id === id ? { ...p, ...changes } : p) }))
    if (hasSupabase) {
      const current = stateRef.current.players.find(p => p.id === id)
      if (current) db.updatePlayer(id, { ...current, ...changes }).catch(console.error)
    }
  }, [update])

  const removePlayer = useCallback((id) => {
    update(s => ({ ...s, players: s.players.filter(p => p.id !== id) }))
    if (hasSupabase) db.deletePlayer(id).catch(console.error)
  }, [update])

  // ── Session actions ──────────────────────────────────────────────────────
  const startSession = useCallback(async (playerIds, dealerIndex = 0) => {
    const session = {
      id:                 crypto.randomUUID(),
      date:               new Date().toISOString(),
      players:            playerIds,
      hands:              [],
      active:             true,
      dealerIndex,
      lastRoundRemaining: 0,
    }
    await persist('Start game night', () => db.createSession(session))
    markPlayedHere(session.id)
    update(s => ({ ...s, sessions: [...s.sessions, session] }))
    setDeviceSession(session.id)
    return session.id
  }, [update, persist, setDeviceSession])

  const endSession = useCallback(async (sessionId) => {
    await persist('Finalize night', () => db.updateSession(sessionId, { active: false }))
    if (loadDeviceSession() === sessionId) setDeviceSession(null)
    update(s => ({
      ...s,
      sessions: s.sessions.map(sess =>
        sess.id === sessionId ? { ...sess, active: false } : sess
      ),
    }))
  }, [update, persist, setDeviceSession])

  const deleteSession = useCallback(async (sessionId) => {
    await persist('Delete session', () => db.deleteSession(sessionId))
    update(s => ({ ...s, sessions: s.sessions.filter(sess => sess.id !== sessionId) }))
  }, [update, persist])

  const reopenSession = useCallback(async (sessionId) => {
    await persist('Reopen night', () => db.updateSession(sessionId, { active: true }))
    markPlayedHere(sessionId)
    setDeviceSession(sessionId)
    update(s => ({
      ...s,
      sessions: s.sessions.map(sess =>
        sess.id === sessionId ? { ...sess, active: true } : sess
      ),
    }))
  }, [update, persist, setDeviceSession])

  /**
   * Add a hand. Automatically:
   *  - bakes in lastRound flag from session state
   *  - records the current dealer and everyone sitting out
   *  - advances dealerIndex
   *  - decrements lastRoundRemaining
   */
  const addHand = useCallback(async (sessionId, hand) => {
    const sess = stateRef.current.sessions.find(s => s.id === sessionId)
    if (!sess) throw new Error('Session not found — hand NOT saved.')

    const leftPlayers     = sess.leftPlayers ?? []

    const handNumber  = sess.hands.length + 1
    const dealerIndex = ensureActiveDealer(sess.players, leftPlayers, sess.dealerIndex)
    const sitOutPids  = getSitOuts(sess.players, leftPlayers, dealerIndex)
    const dealerPid   = sitOutPids[0] ?? null   // the dealer, when they sit out
    const lastRound   = (sess.lastRoundRemaining ?? 0) > 0
    // A doubler (all pass, die 2–6) is re-dealt by the same dealer at ×2: the
    // dealer stays put and it doesn't use up a last-round hand
    const isRedeal    = hand.handType === 'pass'
    const skipAdvance = hand.skipDealerAdvance === true || isRedeal
    const nextDealer  = skipAdvance
      ? dealerIndex
      : nextActiveDealerIndex(sess.players, leftPlayers, dealerIndex)
    const nextLR      = !lastRound ? 0
      : isRedeal ? sess.lastRoundRemaining
      : Math.max(0, (sess.lastRoundRemaining ?? 0) - 1)

    // Strip the control flag before storing
    const { skipDealerAdvance: _skip, ...handCore } = hand
    const fullHand = {
      ...handCore,
      id:        crypto.randomUUID(),
      handNumber,
      lastRound,
      dealerPid,
      dealtBy: sess.players[dealerIndex] ?? null,   // who dealt, on every hand
      sitOutPids,
    }

    assertBalanced(fullHand)
    await persist(SAVE_LABEL[hand.handType] ?? 'Save hand',
      () => db.addHand(fullHand, sessionId, sess.players))
    markPlayedHere(sessionId)

    update(s => ({
      ...s,
      sessions: s.sessions.map(session => {
        if (session.id !== sessionId) return session
        return {
          ...session,
          // The realtime INSERT echo may have landed first — replace, don't duplicate
          hands:              [...session.hands.filter(h => h.id !== fullHand.id), fullHand],
          dealerIndex:        nextDealer,
          lastRoundRemaining: nextLR,
        }
      }),
    }))
    await syncDealer(sessionId, sess.players, nextDealer, leftPlayers)
  }, [update, persist, syncDealer])

  const updateHand = useCallback(async (sessionId, handId, handData) => {
    const sess        = stateRef.current.sessions.find(s => s.id === sessionId)
    const existingHand = sess?.hands.find(h => h.id === handId)
    if (!sess || !existingHand) throw new Error('Hand not found — changes NOT saved.')

    // An edit may only move money between the people who played that hand
    const scores = handData.scores ?? {}
    const sum = Object.values(scores).reduce((a, d) => a + d, 0)
    if (Math.abs(sum) > 0.001) {
      throw new Error(`Scores don't add up to 0 (sum ${sum > 0 ? '+' : ''}${sum}) — changes NOT saved.`)
    }
    const played   = new Set(handParticipants(existingHand, sess.players, sess.hands))
    const outsiders = Object.entries(scores).filter(([pid, d]) => d !== 0 && !played.has(pid)).map(([pid]) => pid)
    if (outsiders.length) {
      throw new Error(`${outsiders.length} player(s) who didn't play hand #${existingHand.handNumber} would get a score — changes NOT saved.`)
    }

    // Unseated scores (see dbRowToHand) aren't part of the edit form; carry them
    // through so editing an old hand never truncates its stored seat_deltas.
    const unseated = existingHand.unseatedDeltas
      ? { unseatedDeltas: existingHand.unseatedDeltas, unseatedRoles: existingHand.unseatedRoles }
      : {}
    const finalHand = {
      id:         handId,
      handNumber: existingHand.handNumber,
      lastRound:  existingHand.lastRound,
      dealtBy:    existingHand.dealtBy,
      sitOutPids: existingHand.sitOutPids,
      dealerPid:  existingHand.dealerPid,
      ...handData,
      ...unseated,
    }
    await persist({ fup: 'Update F-Up', leaster: 'Update leaster', pass: 'Update all-pass' }[handData.handType] ?? 'Update hand',
      () => db.addHand(finalHand, sessionId, sess.players))

    update(s => ({
      ...s,
      sessions: s.sessions.map(session => {
        if (session.id !== sessionId) return session
        return {
          ...session,
          hands: session.hands.map(h => {
            if (h.id !== handId) return h
            // Preserve auto-generated fields; overwrite everything else
            return { id: h.id, handNumber: h.handNumber, lastRound: h.lastRound, dealerPid: h.dealerPid, dealtBy: h.dealtBy, sitOutPids: h.sitOutPids, ...handData, ...unseated }
          }),
        }
      }),
    }))
  }, [update, persist])

  const deleteHand = useCallback(async (sessionId, handId) => {
    await persist('Delete hand', () => db.deleteHand(handId))
    update(s => ({
      ...s,
      sessions: s.sessions.map(session => {
        if (session.id !== sessionId) return session
        const hands = session.hands
          .filter(h => h.id !== handId)
          .map((h, i) => ({ ...h, handNumber: i + 1 }))
        return { ...session, hands }
      }),
    }))
  }, [update, persist])

  /** Start the Last Round countdown (one hand per active player). */
  const activateLastRound = useCallback((sessionId) => {
    update(s => ({
      ...s,
      sessions: s.sessions.map(sess => {
        if (sess.id !== sessionId || (sess.lastRoundRemaining ?? 0) > 0) return sess
        const leftPlayers = sess.leftPlayers ?? []
        const activeCount = sess.players.filter(p => !leftPlayers.includes(p)).length
        return { ...sess, lastRoundRemaining: activeCount }
      }),
    }))
  }, [update])

  /**
   * A player who left this table and came back: they keep their seat and every
   * hand they already played; they just rejoin hand entry. Nothing in the DB changes
   * (leftPlayers is saved on the session). Returns true if handled.
   */
  const rejoinIfLeft = useCallback((sess, playerId) => {
    if (!(sess.leftPlayers ?? []).includes(playerId)) return false
    if (activeCount(sess) >= MAX_SEATS) return true
    const leftPlayers = (sess.leftPlayers ?? []).filter(p => p !== playerId)
    update(s => ({
      ...s,
      sessions: s.sessions.map(session => session.id !== sess.id ? session : { ...session, leftPlayers }),
    }))
    syncDealer(sess.id, sess.players, sess.dealerIndex, leftPlayers)
    return true
  }, [update, syncDealer])

  /** Append a player from the roster to an active session (up to 7 active). */
  const addSessionPlayer = useCallback(async (sessionId, playerId) => {
    const sess = stateRef.current.sessions.find(s => s.id === sessionId)
    if (!sess || rejoinIfLeft(sess, playerId)) return
    if (sess.players.includes(playerId) || activeCount(sess) >= MAX_SEATS) return
    // Appending never touches stored hands: earlier hands have fewer scores than
    // seats, which loads as 0 for the new player.
    const newPlayers = [...sess.players, playerId]
    await persist('Add player', () => db.updateSession(sessionId, {
      players: newPlayers, dealerPid: sess.players[sess.dealerIndex] ?? null, leftPlayers: sess.leftPlayers ?? [],
    }))
    update(s => ({
      ...s,
      sessions: s.sessions.map(session =>
        session.id === sessionId ? { ...session, players: newPlayers } : session
      ),
    }))
  }, [update, persist, rejoinIfLeft])

  /** Insert a roster player at a specific seat position (up to 7 active). */
  const insertSessionPlayer = useCallback(async (sessionId, playerId, seatIndex) => {
    const sess = stateRef.current.sessions.find(s => s.id === sessionId)
    if (!sess || rejoinIfLeft(sess, playerId)) return
    if (sess.players.includes(playerId) || activeCount(sess) >= MAX_SEATS) return
    if (seatIndex >= sess.players.length) return addSessionPlayer(sessionId, playerId)

    const newPlayers = [
      ...sess.players.slice(0, seatIndex),
      playerId,
      ...sess.players.slice(seatIndex),
    ]
    // Shift dealerIndex when insertion lands before the current dealer's slot
    const newDealerIndex = seatIndex <= sess.dealerIndex
      ? sess.dealerIndex + 1
      : sess.dealerIndex

    await persist('Add player', () => writeSeatOrder(sessionId, sess.hands, sess.players, newPlayers))
    update(s => ({
      ...s,
      sessions: s.sessions.map(session => {
        if (session.id !== sessionId) return session
        return { ...session, players: newPlayers, dealerIndex: newDealerIndex }
      }),
    }))
    await syncDealer(sessionId, newPlayers, newDealerIndex, sess.leftPlayers ?? [])
  }, [update, persist, rejoinIfLeft, addSessionPlayer, syncDealer])

  /** Mark a player as having left the session. Their column/history is preserved. */
  const markPlayerLeft = useCallback((sessionId, playerId) => {
    const sess = stateRef.current.sessions.find(s => s.id === sessionId)
    if (!sess || (sess.leftPlayers ?? []).includes(playerId)) return

    const leftPlayers = [...(sess.leftPlayers ?? []), playerId]

    // If the departing player is the current dealer, advance to the next active player
    let dealerIndex = sess.dealerIndex
    if (sess.players[dealerIndex] === playerId) {
      dealerIndex = nextActiveDealerIndex(sess.players, leftPlayers, dealerIndex)
    }

    update(s => ({
      ...s,
      sessions: s.sessions.map(session => {
        if (session.id !== sessionId) return session
        return { ...session, leftPlayers, dealerIndex }
      }),
    }))
    syncDealer(sessionId, sess.players, dealerIndex, leftPlayers)
  }, [update, syncDealer])

  /** Insert a hand at a specific position in the hand history. Renumbers subsequent hands. */
  const insertHandAt = useCallback(async (sessionId, handCore, afterHandNumber) => {
    const sess = stateRef.current.sessions.find(s => s.id === sessionId)
    if (!sess) throw new Error('Session not found — hand NOT saved.')

    // afterHandNumber === 0: insert before hand #1; afterHandNumber === N: insert after hand #N
    const newHand = { ...handCore, id: crypto.randomUUID(), handNumber: afterHandNumber + 1 }
    assertBalanced(newHand)
    const renumberedAfter = sess.hands
      .slice(afterHandNumber)
      .map((h, i) => ({ ...h, handNumber: afterHandNumber + 2 + i }))

    // One upsert so the new hand and the renumbering land together or not at all
    await persist('Insert hand',
      () => db.upsertHands([newHand, ...renumberedAfter], sessionId, sess.players))

    const renumbered = new Map(renumberedAfter.map(h => [h.id, h]))
    update(s => ({
      ...s,
      sessions: s.sessions.map(session => {
        if (session.id !== sessionId) return session
        const hands = [
          ...session.hands.filter(h => h.id !== newHand.id).map(h => renumbered.get(h.id) ?? h),
          newHand,
        ].sort((a, b) => a.handNumber - b.handNumber)
        return { ...session, hands }
      }),
    }))
  }, [update, persist])

  /** Reorder the session seat order. Updates dealerIndex to track the same dealer. */
  const reorderSessionPlayers = useCallback(async (sessionId, newOrder) => {
    const sess = stateRef.current.sessions.find(s => s.id === sessionId)
    if (!sess) return

    const currentDealerPid = sess.players[sess.dealerIndex]
    const newDealerIndex   = Math.max(0, newOrder.indexOf(currentDealerPid))

    await persist('Reorder players', () => writeSeatOrder(sessionId, sess.hands, sess.players, newOrder))
    update(s => ({
      ...s,
      sessions: s.sessions.map(session => {
        if (session.id !== sessionId) return session
        return {
          ...session,
          players:     newOrder,
          dealerIndex: newDealerIndex,
        }
      }),
    }))
    await syncDealer(sessionId, newOrder, newDealerIndex, sess.leftPlayers ?? [])
  }, [update, persist, syncDealer])

  /** Change who deals next (active players only). */
  const setDealer = useCallback(async (sessionId, playerId) => {
    const sess = stateRef.current.sessions.find(s => s.id === sessionId)
    const leftPlayers = sess?.leftPlayers ?? []
    const dealerIndex = sess ? sess.players.indexOf(playerId) : -1
    if (dealerIndex < 0 || leftPlayers.includes(playerId)) return
    await persist('Change dealer', () => db.updateSession(sessionId, { dealerPid: playerId, leftPlayers }))
    update(s => ({
      ...s,
      sessions: s.sessions.map(session => session.id === sessionId ? { ...session, dealerIndex } : session),
    }))
  }, [update, persist])

  // ── Computed helpers ─────────────────────────────────────────────────────
  const getPlayer = useCallback((id) => state.players.find(p => p.id === id), [state.players])

  /** Smart display name — appends last initial if first name is shared. */
  const getDisplayName = useCallback((pid) =>
    computeDisplayName(state.players, pid),
  [state.players])

  const getSession       = useCallback((id) => state.sessions.find(s => s.id === id),   [state.sessions])
  /** Live sessions, newest first. Several can be live when two tables play the same night. */
  const getLiveSessions = useCallback(() =>
    state.sessions.filter(s => s.active).sort((a, b) => new Date(b.date) - new Date(a.date)),
  [state.sessions])

  // The table this device is running: the one it started or opened; otherwise
  // the only live one. With several live and no choice made, none — the game
  // screen then lists the live tables to pick from.
  const getActiveSession = useCallback(() => {
    if (deviceSession === 'setup') return undefined
    const live = getLiveSessions()
    return live.find(s => s.id === deviceSession) ?? (live.length === 1 ? live[0] : undefined)
  }, [getLiveSessions, deviceSession])

  const openTable      = useCallback((sessionId) => setDeviceSession(sessionId), [setDeviceSession])
  const showTableList  = useCallback(() => setDeviceSession('setup'), [setDeviceSession])

  const getSessionTotals = useCallback((sessionId) => {
    const sess = state.sessions.find(s => s.id === sessionId)
    if (!sess) return {}
    const totals = {}
    sess.players.forEach(pid => { totals[pid] = 0 })
    sess.hands.forEach(h => {
      Object.entries(h.scores ?? {}).forEach(([pid, d]) => { totals[pid] = (totals[pid] ?? 0) + d })
    })
    return totals
  }, [state.sessions])

  const getAnalytics = useCallback(() => {
    const sortedSessions = [...state.sessions].sort((a, b) => new Date(a.date) - new Date(b.date))
    const allHands = sortedSessions.flatMap(s => s.hands)
    const stats = {}

    const ensure = (id) => {
      if (!stats[id]) stats[id] = {
        handsPlayed: 0, asPicker: 0, asPartner: 0, asOpp: 0,
        totalPts: 0, pickerPts: 0, partnerPts: 0, oppPts: 0,
        wins: 0, losses: 0,
        pickerLosses: 0, lonerCount: 0,
        pickerPointsSum: 0,
        crackCount: 0, blitzCount: 0, schneiderCount: 0,
        longestWinStreak: 0, longestLossStreak: 0,
        currentStreak: 0, biggestHandWin: 0,
        sessionsPlayed: 0,
        fupCount: 0,
      }
    }

    state.sessions.forEach(sess => {
      sess.players.forEach(pid => { ensure(pid); stats[pid].sessionsPlayed++ })
    })

    allHands.forEach(h => {
      const isFup = h.handType === 'fup'
      Object.entries(h.scores ?? {}).forEach(([pid, delta]) => {
        ensure(pid)
        const s = stats[pid]
        s.totalPts += delta    // F-Ups affect real score

        if (isFup) {
          // F-Ups only increment the fupCount for the offender; others just see the score change
          if (pid === h.offenderId) s.fupCount++
          return
        }
        if (!isPickHand(h)) return   // leaster / all-pass: money only, no picker stats

        s.handsPlayed++
        if (delta > 0) s.wins++
        if (delta < 0) s.losses++
        if (delta > s.biggestHandWin) s.biggestHandWin = delta

        if (pid === h.picker) {
          s.asPicker++; s.pickerPts += delta
          if (delta < 0) s.pickerLosses++
          if (h.isLoner) s.lonerCount++
          s.pickerPointsSum += h.pickerPoints ?? 60
          if (h.pickerNoTricks || (h.pickerPoints != null && h.pickerPoints < 30)) s.schneiderCount++
        } else if (!h.isLoner && pid === h.partner) {
          s.asPartner++; s.partnerPts += delta
        } else if (!sitOutsOf(h).includes(pid)) {
          s.asOpp++;     s.oppPts += delta
        }

        if ((h.crackers ?? []).includes(pid)) s.crackCount++
        if (h.blitzes?.[pid]?.black || h.blitzes?.[pid]?.red) s.blitzCount++
      })
    })

    state.players.forEach(({ id: pid }) => {
      ensure(pid)
      const s = stats[pid]
      let curW = 0, curL = 0, maxW = 0, maxL = 0, cur = 0
      allHands.forEach(h => {
        if (h.handType === 'fup') return          // F-Ups don't affect streaks
        const delta = h.scores?.[pid]
        if (delta === undefined) return
        if (sitOutsOf(h).includes(pid)) return    // sit-out doesn't affect streak
        if (delta > 0) {
          curW++; curL = 0; if (curW > maxW) maxW = curW; cur = curW
        } else if (delta < 0) {
          curL++; curW = 0; if (curL > maxL) maxL = curL; cur = -curL
        }
        // delta === 0: no change — neither breaks nor extends the streak
      })
      s.longestWinStreak  = maxW
      s.longestLossStreak = maxL
      s.currentStreak     = cur
    })

    return stats
  }, [state.sessions, state.players])

  return {
    players:  state.players,
    sessions: state.sessions,
    isLoading,
    syncError,
    writeError, clearWriteError,
    loadWarnings,
    getLiveSessions, openTable, showTableList,
    addPlayer, updatePlayer, removePlayer,
    startSession, endSession, deleteSession, reopenSession,
    addHand, updateHand, deleteHand, insertHandAt,
    activateLastRound, addSessionPlayer,
    insertSessionPlayer, markPlayerLeft, reorderSessionPlayers, setDealer,
    getPlayer, getDisplayName, getSession, getActiveSession,
    getSessionTotals, getAnalytics,
  }
}
