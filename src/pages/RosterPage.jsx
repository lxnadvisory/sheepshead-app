import { TEXT_CONSENT, signupTexting } from '../db'

export const MENCH_NUMBER = '608-795-5522'
import { useState, useRef } from 'react'
import Avatar from '../components/Avatar'
import { getFullName } from '../utils/displayName'

// Crop + resize image to a square JPEG at the given pixel size using a canvas.
function cropToSquare(file, size = 256) {
  return new Promise((resolve) => {
    const reader = new FileReader()
    reader.onload = (ev) => {
      const img = new Image()
      img.onload = () => {
        const canvas = document.createElement('canvas')
        canvas.width  = size
        canvas.height = size
        const ctx = canvas.getContext('2d')

        // Center-crop source to a square
        const srcSize = Math.min(img.width, img.height)
        const sx = (img.width  - srcSize) / 2
        const sy = (img.height - srcSize) / 2

        // Draw and clip to circle so the stored image is already cropped
        ctx.beginPath()
        ctx.arc(size / 2, size / 2, size / 2, 0, Math.PI * 2)
        ctx.clip()
        ctx.drawImage(img, sx, sy, srcSize, srcSize, 0, 0, size, size)

        resolve(canvas.toDataURL('image/jpeg', 0.85))
      }
      img.src = ev.target.result
    }
    reader.readAsDataURL(file)
  })
}

function TextQuestion({ value, onChange }) {
  return (
    <div style={{ gridColumn: '1 / -1', background: 'var(--bg)', border: `1px solid ${value === null ? 'var(--accent)' : 'var(--border)'}`, borderRadius: 'var(--radius)', padding: 10 }}>
      <div style={{ fontSize: 13, fontWeight: 700, marginBottom: 8 }}>Want game invites by text?</div>
      <div style={{ display: 'flex', gap: 8, marginBottom: 8 }}>
        <button type="button" className={`toggle-btn ${value === true ? 'active' : ''}`} style={{ flex: 1 }} onClick={() => onChange(true)}>Yes, text me</button>
        <button type="button" className={`toggle-btn ${value === false ? 'active' : ''}`} style={{ flex: 1 }} onClick={() => onChange(false)}>No thanks</button>
      </div>
      {value === false
        ? <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>No texts. Changed your mind? Text <b>START</b> to {MENCH_NUMBER}.</div>
        : <div style={{ fontSize: 11, lineHeight: 1.4, color: 'var(--text-muted)' }}>
            By tapping Yes: {TEXT_CONSENT}{' '}
            <a href="https://lxnadvisory.com/terms" target="_blank" rel="noreferrer">Terms</a> · <a href="https://lxnadvisory.com/privacy" target="_blank" rel="noreferrer">Privacy</a>
          </div>}
    </div>
  )
}

async function saveTextChoice(saved, id, yes) {
  try {
    await saved
    for (let i = 0; i < 3; i++) {
      try { return await signupTexting(id, yes) }
      catch (e) { if (!/not saved yet/.test(e.message) || i === 2) throw e; await new Promise(r => setTimeout(r, 1500)) }
    }
  } catch (e) { console.error('[texting choice]', e) }
}

function PlayerRow({ player, onUpdate, onRemove }) {
  const [editing,   setEditing]   = useState(false)
  const [firstName, setFirstName] = useState(player.firstName ?? player.name ?? '')
  const [lastName,  setLastName]  = useState(player.lastName  ?? '')
  const [venmo,     setVenmo]     = useState(player.venmo     ?? '')
  const [phone,     setPhone]     = useState(player.phone     ?? '')
  const [email,     setEmail]     = useState(player.email     ?? '')
  const fileRef = useRef(null)

  const save = () => {
    if (!firstName.trim()) return
    onUpdate(player.id, {
      firstName: firstName.trim(), lastName: lastName.trim(),
      venmo: venmo.trim(), phone: phone.trim(), email: email.trim(),
    })
    setEditing(false)
  }

  const handlePhotoChange = async (e) => {
    const file = e.target.files?.[0]
    if (!file) return
    e.target.value = ''   // allow re-selecting the same file
    const dataUrl = await cropToSquare(file, 256)
    onUpdate(player.id, { photo: dataUrl })
  }

  const removePhoto = () => onUpdate(player.id, { photo: null })

  if (editing) {
    return (
      <div style={{ background: 'var(--bg-elevated)', border: '1px solid var(--border-focus)', borderRadius: 'var(--radius)', padding: 14, display: 'flex', flexDirection: 'column', gap: 12 }}>

        {/* Clickable avatar for photo upload */}
        <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 6 }}>
          <div
            role="button"
            tabIndex={0}
            onClick={() => fileRef.current?.click()}
            onKeyDown={e => e.key === 'Enter' && fileRef.current?.click()}
            title="Tap to upload photo"
            style={{ position: 'relative', cursor: 'pointer', borderRadius: '50%', outline: 'none' }}
          >
            <Avatar player={player} size={72} />
            {/* Camera overlay */}
            <div style={{
              position: 'absolute', inset: 0, borderRadius: '50%',
              background: 'rgba(0,0,0,0.45)',
              display: 'flex', alignItems: 'center', justifyContent: 'center',
              fontSize: 22,
            }}>📷</div>
          </div>
          <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>Tap to {player.photo ? 'change' : 'add'} photo</span>
          {player.photo && (
            <button onClick={removePhoto} style={{ background: 'none', border: 'none', color: 'var(--danger)', fontSize: 11, cursor: 'pointer', padding: 0, fontWeight: 600 }}>
              Remove photo
            </button>
          )}
        </div>

        <input ref={fileRef} type="file" accept="image/*" style={{ display: 'none' }} onChange={handlePhotoChange} />

        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
          <div><label>First Name</label><input value={firstName} onChange={e => setFirstName(e.target.value)} onKeyDown={e => e.key === 'Enter' && save()} autoFocus /></div>
          <div><label>Last Name</label><input  value={lastName}  onChange={e => setLastName(e.target.value)}  placeholder="optional" onKeyDown={e => e.key === 'Enter' && save()} /></div>
          <div><label>Venmo</label><input      value={venmo}     onChange={e => setVenmo(e.target.value)}     placeholder="@handle"  onKeyDown={e => e.key === 'Enter' && save()} /></div>
          <div><label>Phone</label><input      value={phone}     onChange={e => setPhone(e.target.value)}     placeholder="optional" onKeyDown={e => e.key === 'Enter' && save()} /></div>
          <div style={{ gridColumn: '1 / -1' }}><label>Email</label><input value={email} onChange={e => setEmail(e.target.value)} placeholder="optional" onKeyDown={e => e.key === 'Enter' && save()} /></div>
        </div>

        <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
          <button className="btn btn-danger btn-sm" style={{ marginRight: 'auto' }}
            onClick={() => window.confirm(`Remove ${firstName || 'this player'} from Players? This can't be undone.`) && onRemove(player.id)}>Remove</button>
          <button className="btn btn-ghost btn-sm" onClick={() => setEditing(false)}>Cancel</button>
          <button className="btn btn-primary btn-sm" onClick={save} disabled={!firstName.trim()}>Save</button>
        </div>
      </div>
    )
  }

  const display = getFullName(player) || player.name || player.id
  const missing = [!player.phone && 'no phone', !player.venmo && 'no Venmo'].filter(Boolean)

  return (
    <div role="button" tabIndex={0} onClick={() => setEditing(true)} onKeyDown={e => e.key === 'Enter' && setEditing(true)}
      style={{ background: 'var(--bg-surface)', border: '1px solid var(--border)', borderRadius: 'var(--radius)', padding: '10px 12px', display: 'flex', alignItems: 'center', gap: 12, cursor: 'pointer' }}>
      <div
        role="button"
        tabIndex={0}
        onClick={e => { e.stopPropagation(); fileRef.current?.click() }}
        title="Tap to change photo"
        style={{ position: 'relative', flexShrink: 0, cursor: 'pointer', borderRadius: '50%', outline: 'none' }}
      >
        <Avatar player={player} size={40} />
        {!player.photo && <span style={{
          position: 'absolute', bottom: -2, right: -2,
          width: 16, height: 16, borderRadius: '50%',
          background: 'var(--primary)', border: '2px solid var(--bg-surface)',
          color: '#fff', fontSize: 10,
          display: 'flex', alignItems: 'center', justifyContent: 'center', lineHeight: 1,
        }}>+</span>}
        <input ref={fileRef} type="file" accept="image/*" style={{ display: 'none' }} onClick={e => e.stopPropagation()} onChange={handlePhotoChange} />
      </div>

      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ fontWeight: 700, fontSize: 15 }}>{display}</div>
        <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 2, display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
          {player.venmo && <span>@{String(player.venmo).replace(/^@/, '')}</span>}
          {player.phone && <span>{player.phone}</span>}
          {missing.map(m => <span key={m} className="badge badge-warning" style={{ fontSize: 10 }}>{m}</span>)}
        </div>
      </div>
      <span style={{ color: 'var(--text-muted)', fontSize: 18 }}>›</span>
    </div>
  )
}

export default function RosterPage({ players, addPlayer, updatePlayer, removePlayer }) {
  const [showAdd,   setShowAdd]   = useState(false)
  const [firstName, setFirstName] = useState('')
  const [lastName,  setLastName]  = useState('')
  const [venmo,     setVenmo]     = useState('')
  const [phone,     setPhone]     = useState('')
  const [email,     setEmail]     = useState('')
  const [textsOk,   setTextsOk]   = useState(null)

  const [q, setQ] = useState('')
  const [onlyMissing, setOnlyMissing] = useState(false)
  const isMissing = p => !p.phone || !p.venmo
  const missingCount = players.filter(isMissing).length
  const shown = [...players]
    .sort((a, b) => (getFullName(a) || a.name || '').localeCompare(getFullName(b) || b.name || ''))
    .filter(p => !onlyMissing || isMissing(p))
    .filter(p => !q || [getFullName(p), p.name, p.venmo, p.phone, p.email].filter(Boolean).join(' ').toLowerCase().includes(q.toLowerCase()))

  const canAdd = firstName.trim() && (!phone.trim() || textsOk !== null)
  const handleAdd = () => {
    if (!canAdd) return
    const { id, saved } = addPlayer({ firstName, lastName, venmo, phone, email })
    if (phone.trim()) saveTextChoice(saved, id, textsOk)
    setFirstName(''); setLastName(''); setVenmo(''); setPhone(''); setEmail(''); setTextsOk(null)
    setShowAdd(false)
  }

  return (
    <div style={{ maxWidth: 560, margin: '0 auto', padding: '24px 16px' }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 20 }}>
        <div>
          <h1 style={{ fontSize: 22, fontWeight: 800 }}>Players</h1>
          <div style={{ color: 'var(--text-muted)', fontSize: 13, marginTop: 2 }}>{players.length} players · tap one to edit</div>
        </div>
        <button className="btn btn-primary" onClick={() => setShowAdd(s => !s)}>
          {showAdd ? 'Cancel' : '+ Add Player'}
        </button>
      </div>

      {showAdd && (
        <div className="card animate-fade" style={{ marginBottom: 16 }}>
          <div style={{ fontSize: 14, fontWeight: 700, marginBottom: 12 }}>New Player</div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10, marginBottom: 12 }}>
            <div><label>First Name</label><input value={firstName} onChange={e => setFirstName(e.target.value)} placeholder="e.g. Jake" onKeyDown={e => e.key === 'Enter' && handleAdd()} autoFocus /></div>
            <div><label>Last Name</label><input  value={lastName}  onChange={e => setLastName(e.target.value)}  placeholder="optional" onKeyDown={e => e.key === 'Enter' && handleAdd()} /></div>
            <div><label>Venmo Handle</label><input value={venmo}   onChange={e => setVenmo(e.target.value)}     placeholder="e.g. Jake-Carey" onKeyDown={e => e.key === 'Enter' && handleAdd()} /></div>
            <div><label>Phone</label><input        value={phone}   onChange={e => setPhone(e.target.value)}     placeholder="optional" onKeyDown={e => e.key === 'Enter' && handleAdd()} /></div>
            <div style={{ gridColumn: '1 / -1' }}><label>Email</label><input value={email} onChange={e => setEmail(e.target.value)} placeholder="optional" onKeyDown={e => e.key === 'Enter' && handleAdd()} /></div>
            {phone.trim() && <TextQuestion value={textsOk} onChange={setTextsOk} />}
          </div>
          <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
            <button className="btn btn-primary" onClick={handleAdd} disabled={!canAdd}>Add player</button>
          </div>
        </div>
      )}

      <div style={{ display: 'flex', gap: 8, marginBottom: 12, alignItems: 'center' }}>
        <input value={q} onChange={e => setQ(e.target.value)} placeholder="Search players" style={{ flex: 1 }} />
        <button className={`toggle-btn ${onlyMissing ? 'active' : ''}`} onClick={() => setOnlyMissing(m => !m)} style={{ whiteSpace: 'nowrap' }}>
          Missing info ({missingCount})
        </button>
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        {shown.map(p => (
          <PlayerRow key={p.id} player={p} onUpdate={updatePlayer} onRemove={removePlayer} />
        ))}
        {players.length > 0 && shown.length === 0 && (
          <div style={{ textAlign: 'center', padding: '24px 0', color: 'var(--text-muted)' }}>No matches.</div>
        )}
        {players.length === 0 && (
          <div style={{ textAlign: 'center', padding: '40px 0', color: 'var(--text-muted)' }}>No players yet.</div>
        )}
      </div>
    </div>
  )
}
