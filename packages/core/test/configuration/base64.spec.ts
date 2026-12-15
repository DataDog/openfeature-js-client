import { base64Encode } from '@bufbuild/protobuf/wire'
import { encodeBase64 } from '../../src/configuration/base64'

function bytesOf(length: number, seed: number): Uint8Array {
  const bytes = new Uint8Array(length)
  let state = seed
  for (let i = 0; i < length; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    bytes[i] = state >>> 24
  }
  return bytes
}

describe('encodeBase64', () => {
  it.each([0, 1, 2, 3, 4, 5, 31, 32, 33, 255, 256, 0x7fff, 0x8000, 0x8001, 0x10000, 251_586])(
    'matches protobuf-es base64Encode for %d bytes',
    (length) => {
      const bytes = bytesOf(length, length + 1)
      expect(encodeBase64(bytes)).toBe(base64Encode(bytes))
    }
  )

  it('falls back to protobuf-es where btoa is missing', () => {
    const original = globalThis.btoa
    // biome-ignore lint/suspicious/noExplicitAny: simulate an environment without btoa
    ;(globalThis as any).btoa = undefined
    try {
      const bytes = bytesOf(1000, 7)
      expect(encodeBase64(bytes)).toBe(base64Encode(bytes))
    } finally {
      globalThis.btoa = original
    }
  })
})
