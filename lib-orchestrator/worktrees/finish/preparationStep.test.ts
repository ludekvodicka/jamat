import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { AtomicJsonFile } from '../../shared/atomicJsonFile'
import { SvnAssemblyReader } from '../../svn/svnAssembly'
import { FinishState } from './finishState'
import { finishTestRecords, testAssembly } from './finishTestRecords'
import { PreparationStep } from './preparationStep'

describe('PreparationStep.incomingMatters', () => {
  const published = ['SrvMirabiaBackend/app/appHub.ts', 'WebMirabiaAdmin/app/editor']

  it.each([
    ['no checks, a research note of the owner', ['.aidocs/research/x.md'], false, 'first-segment', false],
    ['no checks, a source file outside the published paths', ['SrvMirabiaBackend/app/other.ts'], false, 'first-segment', false],
    ['checks, documentation of a member project only', ['WebMirabiaAdmin/docs/a.md'], true, 'first-segment', false],
    ['checks, owner and member documentation together', ['docs/a.md', '.aidocs/b.md', 'SrvMirabiaBackend/.aidocs/c.md'], true, 'first-segment', false],
    ['checks, a source file', ['SrvMirabiaBackend/app/other.ts'], true, 'first-segment', true],
    ['checks, documentation beside a source file', ['WebMirabiaAdmin/docs/a.md', 'WebMirabiaAdmin/app/x.ts'], true, 'first-segment', true],
    ['checks, a docs folder deeper than a member root', ['SrvMirabiaBackend/app/docs/a.md'], true, 'first-segment', true],
    ['checks, a member docs folder in a single project', ['WebMirabiaAdmin/docs/a.md'], true, 'whole', true],
  ] as const)('%s', (_name, incoming, hasChecks, members, expected) => {
    expect(PreparationStep.incomingMatters(incoming, published, hasChecks, members)).toBe(expected)
  })

  it.each([false, true])('always counts an incoming change of a published path or below a published folder (checks=%s)', (hasChecks) => {
    expect(PreparationStep.incomingMatters(['SrvMirabiaBackend/app/appHub.ts'], published, hasChecks, 'first-segment')).toBe(true)
    expect(PreparationStep.incomingMatters(['WebMirabiaAdmin/app/editor/docs/x.md'], published, hasChecks, 'first-segment')).toBe(true)
    expect(PreparationStep.incomingMatters(['WebMirabiaAdmin/app'], published, hasChecks, 'first-segment')).toBe(true)
  })

  it.each([false, true])('counts the worktree root as holding every published path (checks=%s)', (hasChecks) => {
    expect(PreparationStep.incomingMatters(['.'], published, hasChecks, 'first-segment')).toBe(true)
    expect(PreparationStep.incomingMatters(['.aidocs/research/x.md'], ['.'], hasChecks, 'first-segment')).toBe(true)
  })

  it('counts every incoming change while no candidate set is known', () => {
    expect(PreparationStep.incomingMatters(['.aidocs/research/x.md'], null, false, 'first-segment')).toBe(true)
  })
})

describe('PreparationStep.refuseStale (declarations scope)', () => {
  async function fixture(withPreparation = true) {
    const assembly = testAssembly('hash', '1')
    const h = await finishTestRecords({ step: 'reviewing' })
    const savedDir = join(h.root, 'saved', 'finish')
    const manifest = join(savedDir, `preparation-${assembly.content}-${assembly.metadata}.json`)
    if (withPreparation) {
      await AtomicJsonFile.ensureDirectoryAsync(savedDir)
      await AtomicJsonFile.writeAsync(manifest, assembly)
    }
    await h.records.update('worker', (record) => ({
      ...record,
      worktreeLifecycle: {
        ...record.worktreeLifecycle!,
        preparation: withPreparation
          ? { format: 1 as const, manifest, content: assembly.content, metadata: assembly.metadata, commands: SvnAssemblyReader.hash([]), checkedAt: 1, checks: 'none' as const, attempt: 0 }
          : undefined,
      },
    }))
    let steps: { key: string; scriptId: 'declared'; name: string; commands: { cwd: string; command: string }[] }[] = []
    const svnAssembly = vi.fn(async () => ({ ok: true as const, value: assembly }))
    const deps = {
      records: h.records,
      svn: { assembly: svnAssembly },
      results: { savedDirectoryOf: () => savedDir },
      now: () => 10,
      commands: { accept: vi.fn(async () => {}) },
      checks: { declaredAfter: async () => ({ ok: true as const, steps }) },
      steps: { at: vi.fn(), clear: vi.fn() },
      resolutions: { recoverLocked: vi.fn(async () => ({ ok: true as const, value: undefined })) },
      changed: () => {},
    } as unknown as ConstructorParameters<typeof PreparationStep>[0] & ConstructorParameters<typeof FinishState>[0]
    const state = new FinishState(deps)
    return { ...h, step: new PreparationStep(deps, state), svnAssembly, setSteps: (next: typeof steps) => { steps = next } }
  }

  it('answers null and reads no assembly when the manifest and declarations are intact', async () => {
    const h = await fixture(true)
    expect(await h.step.refuseStale('worker', 'declarations')).toBeNull()
    expect(h.svnAssembly).not.toHaveBeenCalled()
  })

  it('answers the declarations reason and reads no assembly when declared checks changed', async () => {
    const h = await fixture(true)
    h.setSteps([{ key: 'lint', scriptId: 'declared', name: 'lint', commands: [{ cwd: h.root, command: 'pnpm lint' }] }])
    expect(await h.step.refuseStale('worker', 'declarations')).toContain('Declared checks or setup commands changed')
    expect(h.svnAssembly).not.toHaveBeenCalled()
  })

  it('answers the manifest reason and reads no assembly without a preparation', async () => {
    const h = await fixture(false)
    expect(await h.step.refuseStale('worker', 'declarations')).toContain('This Finish has no verified assembly')
    expect(h.svnAssembly).not.toHaveBeenCalled()
  })
})
