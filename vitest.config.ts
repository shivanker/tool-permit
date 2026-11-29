import { defineConfig } from 'vitest/config'

// Unit tests sit next to the code; tests that need Postgres, HTTP or the fake
// Google are in test/. The web app has its own tests, in web/.
export default defineConfig({
  test: {
    include: ['src/**/*.test.ts', 'test/**/*.test.ts'],
    testTimeout: 20_000,
    hookTimeout: 30_000,
  },
})
