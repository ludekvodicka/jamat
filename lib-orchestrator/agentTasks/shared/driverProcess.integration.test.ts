import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { DriverProcess } from './driverProcess'
import { DriverRegister } from './driverRegister'

function registerIn(): { register: DriverRegister; file: string } {
  const file = join(mkdtempSync(join(tmpdir(), 'driver-register-')), 'drivers.json')
  return { register: new DriverRegister(file, () => undefined), file }
}

async function outputOf(driver: DriverProcess): Promise<string> {
  let text = ''
  driver.child.stdout.on('data', (chunk: Buffer) => { text += chunk.toString('utf8') })
  await driver.exited
  return text
}

describe('DriverProcess', () => {
  it('starts a child without the provider keys and registers it until it exits', async () => {
    const { register, file } = registerIn()
    const driver = await DriverProcess.spawn({ taskId: 't1', command: process.execPath,
      args: ['-e', 'process.stdout.write(JSON.stringify(Object.keys(process.env)))'], cwd: tmpdir(),
      env: { ...process.env, ANTHROPIC_API_KEY: 'secret', openai_api_key: 'secret', JAMAT_V3_PROBE: 'kept' } }, register)
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual([expect.objectContaining({ taskId: 't1', pid: driver.child.pid })])
    const names = JSON.parse(await outputOf(driver)) as string[]
    expect(names).toContain('JAMAT_V3_PROBE')
    expect(names.some((name) => name.toUpperCase() === 'PATH')).toBe(true)
    expect(names.map((name) => name.toUpperCase())).not.toContain('ANTHROPIC_API_KEY')
    expect(names.map((name) => name.toUpperCase())).not.toContain('OPENAI_API_KEY')
    await new Promise((resolve) => setTimeout(resolve, 50))
    await register.remove(-1)
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual([])
  })

  it('tree-terminates a child that ignores the end of stdin after the grace', async () => {
    const { register } = registerIn()
    const driver = await DriverProcess.spawn({ taskId: 't1', command: process.execPath,
      args: ['-e', 'process.stdin.resume(); process.stdin.on("end", () => {}); setInterval(() => {}, 1000)'], cwd: tmpdir(), env: process.env }, register)
    const started = Date.now()
    expect(await driver.stop(300)).toBe(true)
    expect(Date.now() - started).toBeGreaterThanOrEqual(250)
    expect(driver.running).toBe(false)
  })

  it('ends quickly when the child exits on the end of stdin', async () => {
    const { register } = registerIn()
    const driver = await DriverProcess.spawn({ taskId: 't1', command: process.execPath,
      args: ['-e', 'process.stdin.resume(); process.stdin.on("end", () => process.exit(0))'], cwd: tmpdir(), env: process.env }, register)
    expect(await driver.stop(5_000)).toBe(true)
  })

  it('rejects a command that does not exist', async () => {
    const { register } = registerIn()
    await expect(DriverProcess.spawn({ taskId: 't1', command: 'jamat-no-such-driver-cli', args: [], cwd: tmpdir(), env: process.env }, register))
      .rejects.toThrow()
  })
})
