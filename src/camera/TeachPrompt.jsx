// Teach mode prompt: the card(s) to lay down next. Used on the phone and on Game Night.
import { cardLabel } from './rules.js'

/** The card(s) to lay down next, big enough to read from across the table. Shared with Game Night. */
export default function TeachPrompt({ t, onSkip, onRedo }) {
  const red = c => c.endsWith('H') || c.endsWith('D')
  const msg = t.phase === 'done' ? `Done: ${t.saved} photos saved. Thanks!`
    : t.phase === 'bg' ? 'Clear the middle of the table and pull your hands back.'
    : t.phase === 'place' ? t.how
    : '✓ Saved. Pick the card' + (t.cards.length > 1 ? 's' : '') + ' up.'
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      <div style={{ fontSize: 12, opacity: 0.8 }}>🎓 Teaching · step {Math.min(t.i + 1, t.n)} of {t.n} · {t.saved} saved{t.error ? ` · not saving: ${t.error}` : ''}</div>
      {t.phase !== 'done' && <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
        {t.cards.map(c => <span key={c} style={{ background: '#fff', color: red(c) ? '#dc2626' : '#111', borderRadius: 8, padding: '4px 10px', fontSize: 28, fontWeight: 800,
          opacity: t.phase === 'clear' ? 0.5 : 1 }}>{cardLabel(c)}</span>)}
      </div>}
      <div style={{ fontSize: 15 }}>{msg}</div>
      {(onSkip || onRedo) && t.phase !== 'done' && <div style={{ display: 'flex', gap: 6 }}>
        {onRedo && t.phase === 'clear' && <button className="btn btn-sm" onClick={onRedo}>↺ Retake</button>}
        {onSkip && <button className="btn btn-sm" onClick={onSkip}>Skip ›</button>}
      </div>}
    </div>
  )
}
