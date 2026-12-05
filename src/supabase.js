import { createClient } from '@supabase/supabase-js'

const url = import.meta.env.VITE_SUPABASE_URL
const key = import.meta.env.VITE_SUPABASE_ANON_KEY

// Require a real HTTPS URL — prevents placeholder values like "your_supabase_project_url"
// from being treated as a configured client.
const isConfigured = url?.startsWith('https://') && key && key.length > 20

export const supabase = isConfigured ? createClient(url, key) : null
export const hasSupabase = Boolean(supabase)

if (hasSupabase) {
  console.log('[Supabase] Connected:', url)
} else {
  console.log('[Supabase] Not configured — using localStorage only')
}

// Organizer access (Schedule tab). There is no PIN: an organizer unlocks the
// Schedule tab on a phone by opening their personal link once. The token is
// sent as a header that the ss_admin_* database functions check.
const ADMIN_KEY = 'ss_admin_token'
export function getAdminToken() {
  try { return localStorage.getItem(ADMIN_KEY) || null } catch { return null }
}
export function setAdminToken(token) {
  try { token ? localStorage.setItem(ADMIN_KEY, token) : localStorage.removeItem(ADMIN_KEY) } catch { /* private mode */ }
  adminClientCache = null
}
let adminClientCache = null
export function adminClient() {
  const token = getAdminToken()
  if (!isConfigured || !token) return null
  if (!adminClientCache) {
    adminClientCache = createClient(url, key, {
      global: { headers: { 'x-ss-admin': token } },
      auth: { persistSession: false, autoRefreshToken: false, storageKey: 'sb-ss-admin' },
    })
  }
  return adminClientCache
}
