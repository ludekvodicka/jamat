import { join } from 'node:path'
import { expect, it } from 'vitest'
import { UnreadableCommitFilesNotice } from './unreadableCommitFilesNotice'

const directory = join('C:', 'state', 'development')

it('says nothing when both files were read', () => {
  expect(UnreadableCommitFilesNotice.of([null, null])).toBeNull()
})

it('names the one file that was moved aside and the directory that holds it', () => {
  expect(UnreadableCommitFilesNotice.of([join(directory, 'commit-reviews.json.damaged-2026-11-29'), null])).toEqual({
    title: 'Saved commit reviews could not be read',
    body: 'Jamat started without them. The unreadable file is kept as commit-reviews.json.damaged-2026-11-29.',
    attribution: directory,
  })
})

it('names both files in one notice', () => {
  expect(UnreadableCommitFilesNotice.of([join(directory, 'commit-reviews.json.damaged-2026-11-29'), join(directory, 'commit-messages.json.damaged-2026-11-29')])?.body)
    .toBe('Jamat started without them. The unreadable files are kept as commit-reviews.json.damaged-2026-11-29 and commit-messages.json.damaged-2026-11-29.')
})
