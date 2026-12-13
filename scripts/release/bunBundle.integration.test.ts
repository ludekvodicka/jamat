import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, parse, resolve } from 'node:path'
import { expect, test } from 'vitest'

import { bunBundle } from './bunBundle.js'

const repositoryDrive = parse(resolve(import.meta.dirname, '../..')).root.toLowerCase()

function fixture(files: Record<string, string>, base = tmpdir()): string {
  const root = mkdtempSync(join(base, 'jamat bun bundle '))
  for (const [path, contents] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), contents)
  }
  return root
}

function loaded(file: string): Record<string, unknown> {
  const load = createRequire(file)
  delete load.cache[load.resolve(file)]
  return load(file) as Record<string, unknown>
}

async function inFixture(files: Record<string, string>, run: (root: string) => Promise<void>, base?: string): Promise<void> {
  const root = fixture(files, base)
  try { await run(root) } finally { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) }
}

test('an entry with a second module builds to the named CommonJS file and reports both inputs', () =>
  inFixture({
    'src/entry.ts': "import { greeting } from './greeting'\nexport const answer = `${greeting}, 42`\n",
    'src/greeting.ts': "export const greeting = 'hello'\n",
  }, async root => {
    const output = join(root, 'out/named.cjs')
    const { inputs } = await bunBundle({ outputs: { [output]: join(root, 'src/entry.ts') } })
    expect(loaded(output).answer).toBe('hello, 42')
    const sorted = [...inputs].sort()
    expect(sorted.map(input => input.toLowerCase())).toStrictEqual([join(root, 'src/entry.ts'), join(root, 'src/greeting.ts')].sort().map(path => path.toLowerCase()))
    for (const input of inputs) expect(isAbsolute(input) && existsSync(input), input).toBeTruthy()
  }))

test('two entries given out of alphabetical order land under their own output names', () =>
  inFixture({
    'zeta.ts': "export const name = 'zeta'\n",
    'alpha.ts': "export const name = 'alpha'\n",
  }, async root => {
    await bunBundle({ outputs: {
      [join(root, 'out/first.cjs')]: join(root, 'zeta.ts'),
      [join(root, 'out/second.cjs')]: join(root, 'alpha.ts'),
    } })
    expect(loaded(join(root, 'out/first.cjs')).name).toBe('zeta')
    expect(loaded(join(root, 'out/second.cjs')).name).toBe('alpha')
  }))

test('a define replaces its constant, an external stays a require call and the banner leads', () =>
  inFixture({
    'entry.ts': "declare const __BUILD_ID__: string\nimport { thing } from 'not-installed-package'\nexport const id = __BUILD_ID__\nexport const external = thing\n",
  }, async root => {
    const output = join(root, 'entry.cjs')
    await bunBundle({
      outputs: { [output]: join(root, 'entry.ts') }, external: ['not-installed-package'],
      define: { __BUILD_ID__: JSON.stringify('build-7') }, banner: '// banner line',
    })
    const text = readFileSync(output, 'utf8')
    expect(text.split('\n')[0]).toBe('// banner line')
    expect(text).toMatch(/require\("not-installed-package"\)/)
    expect(text).toMatch(/"build-7"/)
    expect(text).not.toMatch(/__BUILD_ID__/)
  }))

test('process.env.NODE_ENV stays a run-time read, also when the builder runs in production', () =>
  inFixture({ 'entry.ts': 'export const mode = () => process.env.NODE_ENV\n' }, async root => {
    const output = join(root, 'entry.cjs')
    const before = process.env.NODE_ENV
    process.env.NODE_ENV = 'production'
    try { await bunBundle({ outputs: { [output]: join(root, 'entry.ts') } }) } finally {
      if (before === undefined) delete process.env.NODE_ENV
      else process.env.NODE_ENV = before
    }
    const mode = loaded(output).mode as () => string | undefined
    for (const value of ['first-value', 'second-value']) {
      process.env.NODE_ENV = value
      try { expect(mode()).toBe(value) } finally {
        if (before === undefined) delete process.env.NODE_ENV
        else process.env.NODE_ENV = before
      }
    }
  }))

test('__dirname and __filename are the bundle\'s own run-time paths in a two-entry build', () =>
  inFixture({
    'src/paths.ts': "import { createRequire } from 'node:module'\nexport const paths = () => [__dirname, __filename, typeof createRequire(__filename)]\n",
    'src/other.ts': 'export const other = 1\n',
  }, async root => {
    const output = join(root, 'out/paths.cjs')
    await bunBundle({ outputs: { [output]: join(root, 'src/paths.ts'), [join(root, 'out/other.cjs')]: join(root, 'src/other.ts') } })
    expect((loaded(output).paths as () => string[])()).toStrictEqual([join(root, 'out'), output, 'function'])
  }))

test('a checkout path inlined as a string literal is rejected', () =>
  inFixture({ 'entry.ts': 'declare const __WHERE__: string\nexport const where = __WHERE__\n' }, async root => {
    const output = join(root, 'entry.cjs')
    await expect(bunBundle({ outputs: { [output]: join(root, 'entry.ts') },
      define: { __WHERE__: JSON.stringify(join(root, 'nested')) } })).rejects.toThrow(/holds the machine path/)
    expect(existsSync(output)).toBe(false)
  }))

for (const [name, directory] of [['a plain directory', 'plain'], ['a directory with spaces', 'with space']] as const)
  test(`import.meta.url without a define is rejected in ${name} and writes nothing`, () =>
    inFixture({ [`${directory}/entry.ts`]: 'export const url = import.meta.url\n' }, async root => {
      const output = join(root, 'out/entry.cjs')
      const error = await bunBundle({ outputs: { [output]: join(root, directory, 'entry.ts') } }).catch((err: unknown) => err)
      expect(error).toBeInstanceOf(Error)
      const message = (error as Error).message
      expect(message).toMatch(/holds the machine path/)
      expect(message.toLowerCase()).toContain(join(root, directory).replaceAll('\\', '/').toLowerCase().replaceAll(' ', '%20'))
      expect(existsSync(output)).toBe(false)
    }))

test('a syntax error is rejected with Bun\'s message and writes nothing', () =>
  inFixture({ 'entry.ts': 'export const broken = (\n' }, async root => {
    const output = join(root, 'entry.cjs')
    await expect(bunBundle({ outputs: { [output]: join(root, 'entry.ts') } })).rejects.toThrow(/bundle failed: .*entry\.ts:\d+:\d+: /s)
    expect(existsSync(output)).toBe(false)
  }))

test('an unresolved relative import is rejected', () =>
  inFixture({ 'entry.ts': "export { value } from './missing'\n" }, async root => {
    const output = join(root, 'entry.cjs')
    await expect(bunBundle({ outputs: { [output]: join(root, 'entry.ts') } })).rejects.toThrow(/Could not resolve/)
    expect(existsSync(output)).toBe(false)
  }))

const otherDrive = process.env.AX_TEST_ORIGINAL_TMPDIR
test.skipIf(!otherDrive || parse(resolve(otherDrive)).root.toLowerCase() === repositoryDrive)(
  'an entry on another drive than the repository builds with existing inputs', () => inFixture({
  'entry.ts': "import { part } from './part'\nexport const whole = part + 1\n",
  'part.ts': 'export const part = 1\n',
}, async root => {
  const output = join(root, 'entry.cjs')
  const { inputs } = await bunBundle({ outputs: { [output]: join(root, 'entry.ts') } })
  expect(loaded(output).whole).toBe(2)
  expect(inputs.length).toBe(2)
  for (const input of inputs) expect(existsSync(input), input).toBeTruthy()
}, otherDrive))
