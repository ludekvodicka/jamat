import './test-tmpdir.mjs'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    name: 'remarkable-sidecar-seed',
    environment: 'node',
    include: ['scripts/checks/remarkable-sidecar-seed.test.ts'],
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
})
