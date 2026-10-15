import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// In development, the core serves the API and Vite serves the UI.
// Vite forwards /api to the core, so the browser sees one origin.
const coreUrl = process.env.TOOL_PERMIT_CORE_URL ?? 'http://127.0.0.1:7300'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  server: {
    proxy: {
      '/api': coreUrl,
    },
  },
})
