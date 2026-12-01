import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi, type MockInstance } from 'vitest'
import type { SnapinsSettingsView } from '../../../../../../lib-orchestrator/snapins/snapinsApi.types'
import { AppControl } from '../../../../ipc/appControl'
import { SnapinsSettingsTab } from './snapinsSettingsTab'

const view: SnapinsSettingsView = { settings: { limit: 4, agents: ['claude'], workerPrompts: {}, kinds: { future: { value: 'keep' } } },
  kinds: [{ kind: 'review-todos', title: 'Review todos', fields: [{ kind: 'choicePerRow', id: 'modes', label: 'Project mode',
    rows: [{ key: 'project', label: 'Project', value: 'wt' }], options: [{ value: 'wt', label: 'WT' }, { value: 'wc', label: 'WC' }] }] }] }
let librarySpy: MockInstance<typeof AppControl.library>
beforeEach(() => {
  vi.spyOn(AppControl, 'value').mockResolvedValue({ ok: true, value: structuredClone(view) } as never)
  librarySpy = vi.spyOn(AppControl, 'library').mockResolvedValue({ ok: true, value: { ok: true, value: { saved: true } } } as never)
})
afterEach(() => { vi.restoreAllMocks() })

it('marks edits dirty, saves explicitly, and keeps unknown kind values', async () => {
  const dirty = vi.fn()
  await act(() => { render(<SnapinsSettingsTab onDirtyChange={dirty} />); return Promise.resolve() })
  fireEvent.change(screen.getByLabelText('Concurrent worker limit'), { target: { value: '2' } })
  fireEvent.change(screen.getByLabelText('Claude worker prompt'), { target: { value: 'work --pass {pass}' } })
  fireEvent.change(screen.getByLabelText('Project'), { target: { value: 'wc' } })
  expect(dirty).toHaveBeenLastCalledWith(true)
  expect(librarySpy).not.toHaveBeenCalled()
  await act(() => { fireEvent.click(screen.getByRole('button', { name: 'Save' })); return Promise.resolve() })
  expect(librarySpy).toHaveBeenCalledWith('snapins.settings.save', { settings: { ...view.settings, limit: 2,
    workerPrompts: { claude: 'work --pass {pass}' }, kinds: { future: { value: 'keep' }, 'review-todos': { modes: { project: 'wc' } } } } })
  expect(dirty).toHaveBeenLastCalledWith(false)
})
it('discards local edits when leaving the tab', async () => {
  let mounted!: ReturnType<typeof render>
  await act(() => { mounted = render(<SnapinsSettingsTab onDirtyChange={vi.fn()} />); return Promise.resolve() })
  fireEvent.change(screen.getByLabelText('Concurrent worker limit'), { target: { value: '2' } })
  mounted.unmount()
  await act(() => { render(<SnapinsSettingsTab onDirtyChange={vi.fn()} />); return Promise.resolve() })
  expect(screen.getByLabelText('Concurrent worker limit')).toHaveValue(4)
  expect(librarySpy).not.toHaveBeenCalled()
})
it('keeps a refused save dirty and displays its reason', async () => {
  librarySpy.mockResolvedValueOnce({ ok: true, value: { ok: false, code: 'invalid-settings', detail: 'Limit must be 1 to 32' } } as never)
  const dirty = vi.fn()
  await act(() => { render(<SnapinsSettingsTab onDirtyChange={dirty} />); return Promise.resolve() })
  fireEvent.change(screen.getByLabelText('Concurrent worker limit'), { target: { value: '0' } })
  await act(() => { fireEvent.click(screen.getByRole('button', { name: 'Save' })); return Promise.resolve() })
  expect(screen.getByRole('alert')).toHaveTextContent('Limit must be 1 to 32')
  expect(dirty).toHaveBeenLastCalledWith(true)
})
