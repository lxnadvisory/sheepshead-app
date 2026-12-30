import { createClient } from '@supabase/supabase-js'

const url = import.meta.env.VITE_SUPABASE_URL
const key = import.meta.env.VITE_SUPABASE_ANON_KEY

// Require a real HTTPS URL — prevents placeholder values like "your_supabase_project_url"
// from being treated as a configured client.
const isConfigured = url?.startsWith('https://') && key && key.length > 20

// PRACTICE copy (Vercel preview builds, see vite.config.js): the app runs on this
// device's storage only. The database client is read-only, so nothing a page
// does can change real players, games or hands; live broadcast still works
// (the camera uses it, and it stores nothing).
export const PRACTICE = import.meta.env.VITE_PRACTICE === '1'
const client = isConfigured ? createClient(url, key) : null

function readOnly(c) {
  const blocked = what => Promise.resolve({ data: null, error: { message: `Practice copy: ${what} is turned off (nothing is saved to the real app)` } })
  return {
    // cam_hands is the camera experiment's own table (compared against the real
    // hands, never mixed in) and cam_photos (its photos): the only tables the practice copy may write
    from: table => table === 'cam_hands' || table === 'cam_photos' ? c.from(table) : ({ select: (...a) => c.from(table).select(...a),
      insert: () => blocked('saving'), upsert: () => blocked('saving'), update: () => ({ eq: () => blocked('saving'), in: () => blocked('saving'), match: () => blocked('saving') }),
      delete: () => ({ eq: () => blocked('deleting'), in: () => blocked('deleting'), match: () => blocked('deleting') }) }),
    rpc: () => blocked('this'),
    functions: { invoke: () => blocked('this') },
    storage: { from: () => ({ upload: () => blocked('uploading'), getPublicUrl: (...a) => c.storage.from('x').getPublicUrl(...a) }) },
    auth: c.auth,
    channel: (...a) => c.channel(...a),
    removeChannel: ch => c.removeChannel(ch),
  }
}

export const supabase = client && PRACTICE ? readOnly(client) : client
// The scoring store only syncs with the database when this is true
export const hasSupabase = Boolean(client) && !PRACTICE

if (PRACTICE) {
  console.log('[Supabase] PRACTICE copy: read-only, games stay on this device')
} else if (hasSupabase) {
  console.log('[Supabase] Connected:', url)
} else {
  console.log('[Supabase] Not configured — using localStorage only')
}
