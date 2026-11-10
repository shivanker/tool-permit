import react from '@vitejs/plugin-react'
import { defineConfig } from 'vitest/config'

// Vitest runs the tests of the React components (test/*.test.tsx) in jsdom.
// Node runs the tests of the plain logic (test/*.test.ts) by itself.
export default defineConfig({
  plugins: [react()],
  test: {
    include: ['test/**/*.test.tsx'],
    environment: 'jsdom',
  },
})
