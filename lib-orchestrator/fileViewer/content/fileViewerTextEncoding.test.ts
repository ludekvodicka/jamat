import { describe, expect, it } from 'vitest'

import { FileViewerTextEncoding } from './fileViewerTextEncoding'

describe('fileViewer/content/fileViewerTextEncoding', () => {
  it('preserves UTF-8 BOM and CRLF when editor text uses LF', () => {
    const disk = Buffer.from('\uFEFFfirst\r\nsecond\r\nthird\r\n', 'utf8')
    const written = FileViewerTextEncoding.apply(disk, 'first\nSECOND\nthird\n')
    expect(written).toEqual(Buffer.from('\uFEFFfirst\r\nSECOND\r\nthird\r\n', 'utf8'))
  })

  it('never doubles a leading BOM when editor text starts with U+FEFF', () => {
    const disk = Buffer.from('\uFEFFalpha\r\nbeta\r\n', 'utf8')
    const written = FileViewerTextEncoding.apply(disk, '\uFEFFalpha\ngamma\n')
    expect(written).toEqual(Buffer.from('\uFEFFalpha\r\ngamma\r\n', 'utf8'))
  })

  it('strips stray leading BOM from editor text when disk had no BOM', () => {
    const disk = Buffer.from('alpha\nbeta\n', 'utf8')
    const written = FileViewerTextEncoding.apply(disk, '\uFEFFalpha\ngamma\n')
    expect(written).toEqual(Buffer.from('alpha\ngamma\n', 'utf8'))
  })

  it('keeps LF without a final newline unchanged', () => {
    const disk = Buffer.from('one\ntwo', 'utf8')
    const written = FileViewerTextEncoding.apply(disk, 'one\nTWO')
    expect(written).toEqual(Buffer.from('one\nTWO', 'utf8'))
  })

  it('saves mixed endings with the majority ending without double-counting CRLF', () => {
    const mostlyCrlf = Buffer.from('a\r\nb\r\nc\r\nd\ne', 'utf8')
    expect(FileViewerTextEncoding.majorityEnding(mostlyCrlf)).toBe('\r\n')
    expect(FileViewerTextEncoding.apply(mostlyCrlf, 'a\nb\nc\nd\ne'))
      .toEqual(Buffer.from('a\r\nb\r\nc\r\nd\r\ne', 'utf8'))

    const mostlyLf = Buffer.from('a\r\nb\nc\nd', 'utf8')
    expect(FileViewerTextEncoding.majorityEnding(mostlyLf)).toBe('\n')
    expect(FileViewerTextEncoding.apply(mostlyLf, 'a\r\nb\nc'))
      .toEqual(Buffer.from('a\nb\nc', 'utf8'))
  })

  it('handles empty files and 0-byte writes', () => {
    expect(FileViewerTextEncoding.majorityEnding(Buffer.alloc(0))).toBe('\n')
    expect(FileViewerTextEncoding.apply(Buffer.alloc(0), 'line1\nline2'))
      .toEqual(Buffer.from('line1\nline2', 'utf8'))
    expect(FileViewerTextEncoding.apply(Buffer.from('old\r\n', 'utf8'), ''))
      .toEqual(Buffer.alloc(0))
    expect(FileViewerTextEncoding.apply(Buffer.from('\uFEFFold\r\n', 'utf8'), ''))
      .toEqual(Buffer.from([0xEF, 0xBB, 0xBF]))
  })
})
