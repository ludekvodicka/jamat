import './scripts/checks/test-tmpdir.mjs'
import { configDefaults, defineConfig } from 'vitest/config'

const scriptsIncludeConst = [
  'scripts/checks/test-*.test.ts',
  'scripts/checks/session-automation-groups.test.mjs',
  'scripts/dev/*.test.ts',
  'scripts/release/*.test.ts',
  'scripts/setup/*.test.ts',
  'scripts/smoke/*.test.ts',
]

const scriptsIntegrationIncludeConst = [
  'scripts/checks/test-*.integration.test.ts',
  'scripts/dev/*.integration.test.ts',
  'scripts/release/*.integration.test.ts',
  'scripts/setup/*.integration.test.ts',
  'scripts/smoke/*.integration.test.ts',
]

const scriptsSerialIncludeConst = [
  'scripts/checks/test-*.serial.test.ts',
  'scripts/dev/*.serial.test.ts',
  'scripts/release/*.serial.test.ts',
  'scripts/setup/*.serial.test.ts',
  'scripts/smoke/*.serial.test.ts',
]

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
          include: scriptsIncludeConst,
          exclude: [...configDefaults.exclude, ...scriptsSerialIncludeConst, ...scriptsIntegrationIncludeConst],
          sequence: { groupOrder: 0 },
        },
      },
      {
        extends: true,
        test: {
          name: 'integration',
          include: scriptsIntegrationIncludeConst,
          maxWorkers: '50%',
          sequence: { groupOrder: 1 },
        },
      },
      {
        extends: true,
        test: {
          name: 'serial',
          include: scriptsSerialIncludeConst,
          fileParallelism: false,
          sequence: { groupOrder: 2 },
        },
      },
    ],
  },
})
