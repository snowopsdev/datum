import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'
import tsconfigPaths from 'vite-tsconfig-paths'

/**
 * Specs that need no database: pure functions, server actions over a stubbed
 * Payload, and jsdom component suites. Nothing here boots Payload or touches
 * Postgres, so the files run in parallel and the suite runs with
 * `DATABASE_URL` unset. Anything that does belongs in `tests/int/`.
 */
export default defineConfig({
  plugins: [tsconfigPaths(), react()],
  test: {
    // Component suites opt into a DOM with a `// @vitest-environment jsdom` first line.
    environment: 'node',
    setupFiles: ['./vitest.unit.setup.ts'],
    include: ['tests/unit/**/*.spec.ts'],
    fileParallelism: true,
  },
})
