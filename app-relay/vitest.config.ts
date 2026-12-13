import '../scripts/checks/test-tmpdir.mjs'
import { configDefaults, defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    environment: 'node',
    passWithNoTests: true,
    testTimeout: 30_000,
    hookTimeout: 30_000,
    projects: [
      {
        extends: true,
        test: {
          name: 'unit',
          include: ['app/**/*.test.ts', 'web/**/*.test.ts'],
          exclude: [...configDefaults.exclude, '**/*.serial.test.ts', '**/*.integration.test.ts'],
          sequence: { groupOrder: 0 },
        },
      },
      {
        extends: true,
        test: {
          name: 'integration',
          include: ['app/**/*.integration.test.ts', 'web/**/*.integration.test.ts'],
          maxWorkers: '50%',
          sequence: { groupOrder: 1 },
        },
      },
      {
        extends: true,
        test: {
          name: 'serial',
          include: ['app/**/*.serial.test.ts', 'web/**/*.serial.test.ts'],
          fileParallelism: false,
          sequence: { groupOrder: 2 },
        },
      },
    ],
  },
})
