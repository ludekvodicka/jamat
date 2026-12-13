import "../scripts/checks/test-tmpdir.mjs"
import { configDefaults, defineConfig } from "vitest/config"

const nodeIncludeConst = [
  "app/**/*.test.ts",
  "preload/**/*.test.ts",
  "shared/**/*.test.ts",
  "scripts/**/*.test.ts",
]

const nodeSerialIncludeConst = [
  "app/**/*.serial.test.ts",
  "preload/**/*.serial.test.ts",
  "shared/**/*.serial.test.ts",
  "scripts/**/*.serial.test.ts",
]

const nodeIntegrationIncludeConst = [
  "app/**/*.integration.test.ts",
  "preload/**/*.integration.test.ts",
  "shared/**/*.integration.test.ts",
  "scripts/**/*.integration.test.ts",
]

const nodeExcludeConst = [...configDefaults.exclude, "shared/electron/**"]

export default defineConfig({
  test: {
    // Runner-level on purpose: a project-level flag is ignored when the runner is this file.
    // The entry points and the assembly they run (index, appContext) legitimately have no tests
    // of their own: what they compose is covered, and the boot itself is smoke:ui.
    //
    // The preload was on that list until it was shown not to belong there. It is BUILT from the
    // contract's channel table now, so no member has code of its own - but the table is still one
    // pairing per member, and two channels of the same signature are indistinguishable to the
    // compiler: `sessions.reopen` bound to `sessions:remove` passed typecheck, every suite and
    // smoke:ui. `preload/index.test.ts` is the gate over that table; it is in the unit project's
    // include.
    passWithNoTests: true,
    projects: [
      {
        extends: "./vitest.node.config.ts",
        test: {
          name: "unit",
          include: nodeIncludeConst,
          exclude: [...nodeExcludeConst, ...nodeSerialIncludeConst, ...nodeIntegrationIncludeConst],
          sequence: { groupOrder: 0 },
        },
      },
      {
        extends: "./vitest.node.config.ts",
        test: {
          name: "integration",
          include: nodeIntegrationIncludeConst,
          exclude: nodeExcludeConst,
          maxWorkers: "50%",
          sequence: { groupOrder: 1 },
        },
      },
      {
        extends: "./vitest.node.config.ts",
        test: {
          name: "serial",
          include: nodeSerialIncludeConst,
          exclude: nodeExcludeConst,
          fileParallelism: false,
          sequence: { groupOrder: 2 },
        },
      },
      "./vitest.web.config.ts",
    ],
  },
})
