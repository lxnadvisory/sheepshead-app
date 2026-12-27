import { useState, useRef, useEffect } from 'react'
import { PRACTICE } from './supabase'
import { useStore } from './store/useStore'
import RosterPage    from './pages/RosterPage'
import GameNightPage from './pages/GameNightPage'
import AnalyticsPage from './pages/AnalyticsPage'
import SchedulePage  from './pages/SchedulePage'
import { exportData, readBackupFile, applyBackup } from './utils/backup'

const TABS = [
  { id: 'game',      label: 'Game Night',  icon: '♠' },
  { id: 'roster',    label: 'Players',     icon: '♟' },
  { id: 'schedule',  label: 'Schedule',    icon: '◷' },
  { id: 'analytics', label: 'Stats',       icon: '◈' },
]

export default function App() {
  const [tab, setTab] = useState(() => window.location.hash.startsWith('#stats') ? 'analytics' : 'game')

  // Stats lives at #stats (and #stats/p/<id> for a profile) so links and the
  // back button work; leaving the tab drops the hash.
  const switchTab = (id) => {
    setTab(id)
    if (id === 'analytics') { if (!window.location.hash.startsWith('#stats')) window.location.hash = '#stats' }
    else if (window.location.hash) window.history.replaceState(null, '', window.location.pathname + window.location.search)
  }
  useEffect(() => {
    const onHash = () => { if (window.location.hash.startsWith('#stats')) setTab('analytics') }
    window.addEventListener('hashchange', onHash)
    return () => window.removeEventListener('hashchange', onHash)
  }, [])

  // Settings dropdown
  const [showSettings,  setShowSettings]  = useState(false)
  const [confirmImport, setConfirmImport] = useState(null)  // parsed backup object awaiting confirm
  const [appToast,      setAppToast]      = useState(null)  // { msg, color, key }
  const settingsRef = useRef(null)
  const importRef   = useRef(null)

  const store = useStore()
  const activeSession = store.getActiveSession()
  const { isLoading, syncError } = store

  // Only problems with tonight (or the load as a whole) belong on game night.
  // Old nights' data issues live in Stats → Data health.
  const [bannerDismissed, setBannerDismissed] = useState(false)
  const tonightWarnings = store.loadWarnings.filter(w =>
    w.sessionId === null || (activeSession && w.sessionId === activeSession.id))

  // Close settings on outside click
  useEffect(() => {
    if (!showSettings) return
    const close = (e) => {
      if (!settingsRef.current?.contains(e.target)) setShowSettings(false)
    }
    document.addEventListener('mousedown', close)
    return () => document.removeEventListener('mousedown', close)
  }, [showSettings])

  const showToast = (msg, color = 'var(--success)') =>
    setAppToast({ msg, color, key: Date.now() })

  const handleExport = () => {
    exportData()
    setShowSettings(false)
    showToast('✓ Backup downloaded')
  }

  const handleImportFile = async (e) => {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file) return
    setShowSettings(false)
    try {
      const data = await readBackupFile(file)
      setConfirmImport(data)
    } catch (err) {
      showToast(err.message, 'var(--danger)')
    }
  }

  const doImport = () => {
    applyBackup(confirmImport)
    setConfirmImport(null)
    window.location.reload()
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', minHeight: '100vh' }}>
      {/* Top bar */}
      <header style={{
        background: 'var(--bg-surface)',
        borderBottom: '1px solid var(--border)',
        padding: '12px 20px',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        position: 'sticky',
        top: 0,
        zIndex: 50,
      }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <span style={{ fontSize: 22 }}>♠</span>
          <div>
            <div style={{ fontWeight: 800, fontSize: 17, letterSpacing: '-0.01em' }}>The Shed</div>
            <div style={{ fontSize: 11, color: 'var(--text-muted)', letterSpacing: '0.04em' }}>SHEEPSHEAD</div>
          </div>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          {activeSession && (
            <span className="badge badge-success">
              <span style={{ width: 6, height: 6, borderRadius: '50%', background: 'currentColor', display: 'inline-block' }} />
              Live
            </span>
          )}

          {isLoading && (
            <span style={{
              fontSize: 11, color: 'var(--text-muted)', display: 'flex',
              alignItems: 'center', gap: 5, letterSpacing: '0.02em',
            }}>
              <span style={{
                width: 10, height: 10, borderRadius: '50%',
                border: '2px solid var(--border)',
                borderTopColor: 'var(--primary)',
                display: 'inline-block',
                animation: 'spin 0.8s linear infinite',
              }} />
              Syncing
            </span>
          )}

          {!isLoading && syncError && (
            <span
              title={syncError}
              style={{ fontSize: 12, color: 'var(--warning)', cursor: 'default' }}
            >
              ⚠ Offline
            </span>
          )}

          {/* Settings */}
          <div ref={settingsRef} style={{ position: 'relative' }}>
            <button
              className="btn btn-ghost btn-icon btn-sm"
              onClick={() => setShowSettings(s => !s)}
              title="Data backup / restore"
              style={{ fontSize: 15, opacity: showSettings ? 1 : 0.7 }}
            >
              ⚙
            </button>

            {showSettings && (
              <div style={{
                position: 'absolute', top: 'calc(100% + 6px)', right: 0,
                background: 'var(--bg-surface)',
                border: '1px solid var(--border)',
                borderRadius: 'var(--radius)',
                boxShadow: 'var(--shadow-lg)',
                padding: 6,
                minWidth: 168,
                zIndex: 200,
                display: 'flex', flexDirection: 'column', gap: 2,
              }}>
                <div style={{ padding: '4px 10px 6px', fontSize: 10, fontWeight: 700, color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.06em' }}>
                  Data
                </div>
                <button
                  className="btn btn-ghost btn-sm"
                  onClick={handleExport}
                  style={{ justifyContent: 'flex-start', width: '100%' }}
                >
                  ↓ Export Backup
                </button>
                <button
                  className="btn btn-ghost btn-sm"
                  onClick={() => importRef.current?.click()}
                  style={{ justifyContent: 'flex-start', width: '100%' }}
                >
                  ↑ Import Backup
                </button>
                <input
                  ref={importRef}
                  type="file"
                  accept=".json"
                  style={{ display: 'none' }}
                  onChange={handleImportFile}
                />
              </div>
            )}
          </div>
        </div>
      </header>

      {/* Failed Supabase write — stays until dismissed */}
      {store.writeError && (
        <div role="alert" style={{
          position: 'fixed', top: 12, left: 12, right: 12, zIndex: 1100,
          maxWidth: 640, margin: '0 auto',
          display: 'flex', alignItems: 'flex-start', gap: 10,
          background: '#7f1d1d', border: '2px solid var(--danger)',
          borderRadius: 'var(--radius)', padding: '10px 14px',
          color: '#fff', fontSize: 13, fontWeight: 600, lineHeight: 1.45,
          boxShadow: 'var(--shadow-lg)',
        }}>
          <span style={{ fontSize: 16, flexShrink: 0 }}>⛔</span>
          <span style={{ flex: 1, wordBreak: 'break-word' }}>{store.writeError}</span>
          <button className="btn btn-ghost btn-icon btn-sm" onClick={store.clearWriteError}
            style={{ color: '#fff', flexShrink: 0 }} title="Dismiss">✕</button>
        </div>
      )}

      {/* Problems with tonight found while loading from Supabase — stays until dismissed */}
      {tab === 'game' && !bannerDismissed && tonightWarnings.length > 0 && (
        <div role="alert" style={{
          margin: '12px 12px 0', maxWidth: 720, alignSelf: 'center', width: 'calc(100% - 24px)',
          display: 'flex', alignItems: 'flex-start', gap: 10,
          background: 'rgba(245,158,11,0.12)', border: '2px solid var(--warning)',
          borderRadius: 'var(--radius)', padding: '10px 14px',
          fontSize: 13, lineHeight: 1.45,
        }}>
          <span style={{ fontSize: 16, flexShrink: 0 }}>⚠️</span>
          <div style={{ flex: 1, wordBreak: 'break-word' }}>
            <div style={{ fontWeight: 800, color: 'var(--warning)', marginBottom: 4 }}>
              Tonight's data didn't load cleanly — totals may be off
            </div>
            <ul style={{ margin: 0, paddingLeft: 18 }}>
              {tonightWarnings.map((w, i) => <li key={i}>{w.text}</li>)}
            </ul>
          </div>
          <button className="btn btn-ghost btn-icon btn-sm" onClick={() => setBannerDismissed(true)}
            style={{ flexShrink: 0 }} title="Dismiss">✕</button>
        </div>
      )}

      {PRACTICE && (
        <div style={{ margin: '8px 12px 0', alignSelf: 'center', maxWidth: 720, width: 'calc(100% - 24px)', textAlign: 'center',
          background: 'rgba(245,158,11,0.12)', border: '1px solid var(--warning)', borderRadius: 'var(--radius)',
          padding: '6px 10px', fontSize: 12, color: 'var(--warning)', fontWeight: 700 }}>
          PRACTICE COPY · games here stay on this device and never reach the real app
        </div>
      )}

      {/* Page content */}
      <main style={{ flex: 1, paddingBottom: 72 }}>
        {tab === 'game'      && <GameNightPage
          players={store.players}
          sessions={store.sessions}
          startSession={store.startSession}
          endSession={store.endSession}
          deleteSession={store.deleteSession}
          addHand={store.addHand}
          updateHand={store.updateHand}
          deleteHand={store.deleteHand}
          insertHandAt={store.insertHandAt}
          activateLastRound={store.activateLastRound}
          addSessionPlayer={store.addSessionPlayer}
          insertSessionPlayer={store.insertSessionPlayer}
          markPlayerLeft={store.markPlayerLeft}
          reorderSessionPlayers={store.reorderSessionPlayers}
          setDealer={store.setDealer}
          getPlayer={store.getPlayer}
          getDisplayName={store.getDisplayName}
          getActiveSession={store.getActiveSession}
          getSessionTotals={store.getSessionTotals}
          reopenSession={store.reopenSession}
          getLiveSessions={store.getLiveSessions}
          openTable={store.openTable}
          showTableList={store.showTableList}
          updatePlayer={store.updatePlayer}
        />}
        {tab === 'roster'    && <RosterPage
          players={store.players}
          addPlayer={store.addPlayer}
          updatePlayer={store.updatePlayer}
          removePlayer={store.removePlayer}
        />}
        {tab === 'schedule'  && <SchedulePage />}
        {tab === 'analytics' && <AnalyticsPage
          players={store.players}
          sessions={store.sessions}
          dataWarnings={store.loadWarnings.filter(w => !tonightWarnings.includes(w))}
        />}
      </main>

      {/* Bottom nav */}
      <nav style={{
        position: 'fixed', bottom: 0, left: 0, right: 0,
        background: 'var(--bg-surface)',
        borderTop: '1px solid var(--border)',
        display: 'flex',
        zIndex: 50,
      }}>
        {TABS.map(t => {
          const active = tab === t.id
          return (
            <button
              key={t.id}
              onClick={() => switchTab(t.id)}
              style={{
                flex: 1,
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 4,
                padding: '10px 0 14px',
                background: 'transparent',
                border: 'none',
                cursor: 'pointer',
                color: active ? 'var(--primary)' : 'var(--text-muted)',
                fontSize: 13,
                fontWeight: active ? 700 : 500,
                transition: 'color 0.15s',
                position: 'relative',
              }}
            >
              {active && (
                <div style={{
                  position: 'absolute',
                  top: 0, left: '50%',
                  transform: 'translateX(-50%)',
                  width: 36, height: 2,
                  background: 'var(--primary)',
                  borderRadius: '0 0 2px 2px',
                }} />
              )}
              <span style={{ fontSize: 18 }}>{t.icon}</span>
              <span style={{ fontSize: 11, letterSpacing: '0.02em' }}>{t.label}</span>
              {t.id === 'game' && activeSession && (
                <span style={{
                  position: 'absolute', top: 6, right: 'calc(50% - 18px)',
                  width: 7, height: 7, borderRadius: '50%',
                  background: 'var(--success)',
                  border: '1.5px solid var(--bg-surface)',
                }} />
              )}
            </button>
          )
        })}
      </nav>

      {/* Import confirmation modal */}
      {confirmImport && (
        <div className="modal-overlay" onClick={() => setConfirmImport(null)}>
          <div className="modal" onClick={e => e.stopPropagation()} style={{ maxWidth: 420 }}>
            <div className="modal-header">
              <span style={{ fontWeight: 800, fontSize: 16 }}>Replace all data?</span>
              <button className="btn btn-ghost btn-icon btn-sm" onClick={() => setConfirmImport(null)}>✕</button>
            </div>
            <div className="modal-body">
              <p style={{ color: 'var(--text-secondary)', fontSize: 14, lineHeight: 1.65 }}>
                This will replace your current roster, all sessions, and all hand history with the contents of the backup file. This cannot be undone.
              </p>
              <div style={{ marginTop: 12, padding: '10px 14px', background: 'var(--bg-elevated)', borderRadius: 'var(--radius-sm)', fontSize: 13, color: 'var(--text-muted)' }}>
                Backup contains{' '}
                <strong style={{ color: 'var(--text-secondary)' }}>{confirmImport['shed:players']?.length ?? 0} players</strong>
                {' '}and{' '}
                <strong style={{ color: 'var(--text-secondary)' }}>{confirmImport['shed:sessions']?.length ?? 0} sessions</strong>.
                {confirmImport._ts && (
                  <span> Exported {new Date(confirmImport._ts).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}.</span>
                )}
              </div>
            </div>
            <div className="modal-footer">
              <button className="btn btn-ghost" onClick={() => setConfirmImport(null)}>Cancel</button>
              <button className="btn btn-danger" onClick={doImport}>Replace All Data</button>
            </div>
          </div>
        </div>
      )}

      {/* App-level toast */}
      {appToast && (
        <div
          key={appToast.key}
          onAnimationEnd={() => setAppToast(null)}
          style={{
            position: 'fixed', top: 76, left: '50%',
            animation: 'toastFade 2.2s ease forwards',
            background: 'var(--bg-elevated)',
            border: `1px solid ${appToast.color}`,
            borderRadius: 'var(--radius)',
            padding: '10px 22px',
            fontSize: 14, fontWeight: 700,
            color: appToast.color,
            zIndex: 600,
            boxShadow: 'var(--shadow-lg)',
            pointerEvents: 'none',
            whiteSpace: 'nowrap',
          }}
        >
          {appToast.msg}
        </div>
      )}
    </div>
  )
}
