import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// In development, the server (node src/node.ts, port 8080) answers /api and
// Vite serves the app. Vite forwards /api to the server, so the browser sees
// one origin, as in production. Passkeys need the server's APP_ORIGIN to be
// the address in the browser.
//
// The build has no inline script or style, so the app runs under a strict
// content security policy (script-src 'self'; style-src 'self').
export default defineConfig({
  plugins: [react()],
  server: {
    proxy: {
      '/api': 'http://127.0.0.1:8080',
    },
  },
  build: {
    // Vite inlines small assets as data: URLs by default, which img-src
    // 'self' would block. Keep every asset a file of this origin.
    assetsInlineLimit: 0,
  },
})
