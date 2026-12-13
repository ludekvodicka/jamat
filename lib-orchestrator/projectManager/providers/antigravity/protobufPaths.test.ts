import { describe, expect, it } from 'vitest'

import { ProtobufPaths } from './protobufPaths'

describe('ProtobufPaths', () => {
  it('replaces an exact nested protobuf leaf and re-encodes enclosing lengths', () => {
    const oldUri = 'file:///Q:/probe/wt'
    const newUri = 'file:///D:/Work/Tools/Jamat'
    const inner = Buffer.concat([
      ProtobufPaths.encodeStringField(1, oldUri),
      ProtobufPaths.encodeStringField(2, 'keep-me'),
    ])
    const outer = Buffer.concat([
      ProtobufPaths.encodeStringField(1, 'header'),
      ProtobufPaths.encodeBytesField(2, inner),
    ])

    const rewritten = ProtobufPaths.replaceLeaf(outer, oldUri, newUri)
    expect(rewritten.replaced).toBe(1)
    expect(ProtobufPaths.containsBytes(rewritten.blob, oldUri)).toBe(false)
    expect(ProtobufPaths.containsBytes(rewritten.blob, newUri)).toBe(true)

    // Rewriting back proves every enclosing varint length is still a valid protobuf message.
    const roundTrip = ProtobufPaths.replaceLeaf(rewritten.blob, newUri, oldUri)
    expect(roundTrip.replaced).toBe(1)
    expect(Buffer.from(roundTrip.blob).equals(outer)).toBe(true)
  })

  it('refuses when the old URI appears inside a longer string leaf', () => {
    const oldUri = 'file:///Q:/probe/wt'
    const blob = ProtobufPaths.encodeStringField(1, `${oldUri}/src/file.ts`)
    expect(() => ProtobufPaths.replaceLeaf(blob, oldUri, 'file:///Q:/main')).toThrow(/non-exact|unparsable/)
  })

  it('returns untouched bytes with replaced=0 when the old URI is absent', () => {
    const blob = ProtobufPaths.encodeStringField(1, 'file:///Q:/other')
    const result = ProtobufPaths.replaceLeaf(blob, 'file:///Q:/probe/wt', 'file:///Q:/main')
    expect(result.replaced).toBe(0)
    expect(result.blob).toBe(blob)
  })
})
