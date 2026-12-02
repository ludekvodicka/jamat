import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import { test } from 'node:test'

import { ParallelRuns, type ParallelRun } from './parallelRuns.js'

/** A child that writes each line in two chunks with a pause between them, then exits with `code`. */
function child(label: string, lines: string[], code: number): ParallelRun {
  const script = `
    const lines = ${JSON.stringify(lines)}
    const pause = () => new Promise((resolve) => setTimeout(resolve, 15))
    ;(async () => {
      for (const line of lines) {
        process.stdout.write(line.slice(0, 3))
        await pause()
        process.stdout.write(line.slice(3) + '\\n')
        await pause()
      }
      process.stderr.write('${label} done')
      process.exitCode = ${code}
    })()`
  return { label, command: process.execPath, args: ['-e', script] }
}

test('waits for every child, names only the failed one and keeps the other output complete', async () => {
  const written: string[] = []
  const passing = child('alpha', ['alpha one', 'alpha two', 'alpha three'], 0)
  const failing = child('beta', ['beta one', 'beta two'], 3)
  await assert.rejects(ParallelRuns.all([passing, failing], tmpdir(), (line) => written.push(line)),
    (error: Error) => error.message === '1 of 2 runs failed: beta (3)')
  assert.deepEqual(written.filter((line) => line.startsWith('[alpha]')),
    ['[alpha] alpha one\n', '[alpha] alpha two\n', '[alpha] alpha three\n', '[alpha] alpha done\n'])
  assert.deepEqual(written.filter((line) => line.startsWith('[beta]')),
    ['[beta] beta one\n', '[beta] beta two\n', '[beta] beta done\n'])
})

test('writes whole prefixed lines only, never two children inside one line', async () => {
  const written: string[] = []
  const lines = (label: string) => Array.from({ length: 6 }, (_, index) => `${label} line ${index}`)
  await ParallelRuns.all([child('one', lines('one'), 0), child('two', lines('two'), 0)], tmpdir(), (line) => written.push(line))
  assert.equal(written.length, 14)
  for (const line of written) assert.match(line, /^\[(one|two)\] \1 (line \d|done)\n$/)
})

test('names every failed child, including one that cannot start', async () => {
  const runs = [child('first', ['first one'], 2), { label: 'missing', command: 'jamat-parallel-runs-no-such-command', args: [] }]
  await assert.rejects(ParallelRuns.all(runs, tmpdir(), () => undefined),
    (error: Error) => error.message.startsWith('2 of 2 runs failed: first (2), missing ('))
})
