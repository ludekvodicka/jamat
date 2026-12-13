import { expect, test } from 'vitest'
import { ViewerBuffer } from './viewerBuffer'

test('counts in-flight bytes, stops a slow generation, and leaves another viewer independent', () => {
  const slow: { generation: number; sequence: number }[] = [], fast: string[] = [], truncations: number[] = []
  let resumed = 0
  const blocked = new ViewerBuffer<string>({ send: (_value, generation, sequence) => slow.push({ generation, sequence }),
    bytesOf: (value, generation, sequence) => Buffer.byteLength(JSON.stringify({ value, generation, sequence })),
    truncate: generation => truncations.push(generation), resume: () => { resumed++ } })
  const flowing = new ViewerBuffer<string>({ send: (value, generation, sequence) => {
    fast.push(value); flowing.received(generation, sequence)
  }, bytesOf: (value, generation, sequence) => Buffer.byteLength(JSON.stringify({ value, generation, sequence })),
  truncate: () => expect.unreachable('fast viewer truncated'), resume() {} })
  const chunk = 'x'.repeat(512 * 1024)
  for (let index = 0; index < 100; index++) {
    blocked.push(chunk)
    flowing.push(`fast-${index}`)
  }
  expect(slow.length).toBe(3)
  expect(fast.length).toBe(100)
  expect(truncations).toStrictEqual([2])
  blocked.resetReceived(2)
  expect(resumed).toBe(0)
  for (const frame of slow) blocked.received(frame.generation, frame.sequence)
  blocked.resetReceived(1)
  expect(resumed).toBe(0)
  blocked.resetReceived(2)
  expect(resumed).toBe(1)
  expect(blocked.push('fresh snapshot')).toBe(true)
  expect(slow.at(-1)?.generation).toBe(2)
  for (const frame of slow.slice(0, 3)) blocked.received(frame.generation, frame.sequence)
  expect(blocked.push('y'.repeat(ViewerBuffer.bytesMaxConst))).toBe(false)
  expect(truncations).toStrictEqual([2, 3])
  blocked.resetReceived(3)
  expect(resumed).toBe(1)
  const fresh = slow.at(-1)!
  blocked.received(fresh.generation, fresh.sequence)
  blocked.resetReceived(2)
  expect(resumed).toBe(1)
  blocked.resetReceived(3)
  expect(resumed).toBe(2)
  blocked.close()
  flowing.close()
  expect(blocked.push('after close')).toBe(false)
})

test('admits payload-free reservations fairly and never exceeds aggregate native credit across many snapshots', async () => {
  const frames: { value: string; generation: number; sequence: number }[] = []
  let nativeBytes = 0, maximum = 0
  const buffer = new ViewerBuffer<string>({ bytesOf: value => value.length,
    send: (value, generation, sequence) => { frames.push({ value, generation, sequence }); nativeBytes += value.length; maximum = Math.max(maximum, nativeBytes) },
    truncate: () => expect.unreachable('credit-controlled snapshots must not truncate'), resume() {} })
  const abort = new AbortController()
  const admitted: number[] = []
  const tasks = Array.from({ length: 48 }, (_, index) => buffer.reserve(65_536, abort.signal).then(slot => {
    admitted.push(index)
    return slot.send('x'.repeat(65_536))
  }))
  await Promise.resolve()
  expect(frames.length).toBe(16)
  expect(admitted).toStrictEqual(Array.from({ length: 16 }, (_, index) => index))
  const first = frames[0]!
  buffer.received(first.generation + 1, first.sequence)
  await Promise.resolve()
  expect(frames.length).toBe(16)
  for (let index = 0; index < 48; index++) {
    const frame = frames[index]!
    expect(frame).toBeTruthy()
    nativeBytes -= frame.value.length
    buffer.received(frame.generation, frame.sequence)
    buffer.received(frame.generation, frame.sequence)
    await Promise.resolve()
  }
  await Promise.all(tasks)
  expect(maximum).toBe(ViewerBuffer.reservedBytesMaxConst)
  expect(nativeBytes).toBe(0)
  expect(admitted).toStrictEqual(Array.from({ length: 48 }, (_, index) => index))
  buffer.close()
})

test('cancels queued and unused slots but retains cancelled native bytes until their real receipt', async () => {
  const sent: { generation: number; sequence: number }[] = []
  const buffer = new ViewerBuffer<string>({ bytesOf: value => value.length,
    send: (_value, generation, sequence) => sent.push({ generation, sequence }), truncate() {}, resume() {} })
  const owner = new AbortController(), queuedOwner = new AbortController()
  const slot = await buffer.reserve(ViewerBuffer.reservedBytesMaxConst, owner.signal)
  const cancelledQueue = expect(buffer.reserve(1, queuedOwner.signal)).rejects.toThrow(/cancelled/)
  queuedOwner.abort()
  await cancelledQueue
  const delivery = expect(slot.send('x'.repeat(ViewerBuffer.reservedBytesMaxConst))).rejects.toThrow(/cancelled/)
  owner.abort()
  await delivery
  let admitted = false
  const next = buffer.reserve(1, new AbortController().signal).then(value => { admitted = true; return value })
  await Promise.resolve()
  expect(admitted).toBe(false)
  buffer.received(sent[0]!.generation, sent[0]!.sequence)
  const unused = await next
  unused.release()
  const retry = await buffer.reserve(ViewerBuffer.reservedBytesMaxConst, new AbortController().signal)
  const failed = expect(retry.send('y')).rejects.toThrow(/failed/)
  buffer.received(sent[1]!.generation, sent[1]!.sequence, true)
  await failed
  buffer.close()
})

test('keeps half of the window budget for live output while snapshot slots wait for credit', async () => {
  const sent: { generation: number; sequence: number }[] = []
  const buffer = new ViewerBuffer<string>({ bytesOf: value => value.length,
    send: (_value, generation, sequence) => sent.push({ generation, sequence }),
    truncate: () => expect.unreachable('live output beside waiting snapshot slots must not truncate'), resume() {} })
  const abort = new AbortController()
  const slots = Array.from({ length: 40 }, () => buffer.reserve(65_536, abort.signal).then(slot => slot.send('x'.repeat(65_536))))
  await Promise.resolve()
  expect(sent.length).toBe(ViewerBuffer.reservedBytesMaxConst / 65_536)
  expect(buffer.push('y'.repeat(ViewerBuffer.bytesMaxConst - ViewerBuffer.reservedBytesMaxConst))).toBe(true)
  await expect(buffer.reserve(ViewerBuffer.reservedBytesMaxConst + 1, abort.signal)).rejects.toThrow(/exceeds the viewer limit/)
  for (let index = 0; index < 41; index++) {
    const frame = sent[index]
    expect(frame).toBeTruthy()
    buffer.received(frame.generation, frame.sequence)
    for (let turn = 0; turn < 4; turn++) await Promise.resolve()
  }
  await Promise.all(slots)
  buffer.close()
})
