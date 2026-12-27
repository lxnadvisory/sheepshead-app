import { defineConfig, loadEnv } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '')

  // Vercel preview builds are a PRACTICE copy (see src/supabase.js). Set
  // VITE_PRACTICE=1 or 0 to force it either way.
  const practice = process.env.VITE_PRACTICE ?? env.VITE_PRACTICE ?? (process.env.VERCEL_ENV === 'preview' ? '1' : '0')

  return {
    plugins: [react()],
    define: { 'import.meta.env.VITE_PRACTICE': JSON.stringify(practice) },
    server: {
      host: true,   // expose to LAN
      proxy: {
        '/api/claude': {
          target: 'https://api.anthropic.com',
          changeOrigin: true,
          rewrite: path => path.replace(/^\/api\/claude/, ''),
          configure: (proxy) => {
            proxy.on('proxyReq', (proxyReq) => {
              proxyReq.setHeader('x-api-key', env.VITE_ANTHROPIC_API_KEY ?? '')
              proxyReq.setHeader('anthropic-version', '2023-06-01')
              proxyReq.setHeader('content-type', 'application/json')
            })
          },
        },
      },
    },
  }
})
