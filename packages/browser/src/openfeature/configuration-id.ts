import { getMD5Hash } from '@datadog/flagging-core'

const SHIFTS = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21]
const CONSTANTS = new Int32Array(64)
for (let i = 0; i < 64; i++) CONSTANTS[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296) | 0

function md5OfBytes(message: Uint8Array): string {
  const length = message.length
  const total = (((length + 8) >>> 6) + 1) << 6
  const buffer = new Uint8Array(total)
  buffer.set(message)
  buffer[length] = 0x80
  const bits = length * 8
  const high = Math.floor(length / 536870912)
  for (let i = 0; i < 4; i++) {
    buffer[total - 8 + i] = (bits >>> (i * 8)) & 255
    buffer[total - 4 + i] = (high >>> (i * 8)) & 255
  }

  let a0 = 0x67452301 | 0
  let b0 = 0xefcdab89 | 0
  let c0 = 0x98badcfe | 0
  let d0 = 0x10325476 | 0
  const words = new Int32Array(16)
  for (let offset = 0; offset < total; offset += 64) {
    for (let j = 0, p = offset; j < 16; j++, p += 4) {
      words[j] = buffer[p] | (buffer[p + 1] << 8) | (buffer[p + 2] << 16) | (buffer[p + 3] << 24)
    }
    let a = a0
    let b = b0
    let c = c0
    let d = d0
    for (let i = 0; i < 64; i++) {
      let f: number
      let g: number
      if (i < 16) {
        f = (b & c) | (~b & d)
        g = i
      } else if (i < 32) {
        f = (d & b) | (~d & c)
        g = (5 * i + 1) & 15
      } else if (i < 48) {
        f = b ^ c ^ d
        g = (3 * i + 5) & 15
      } else {
        f = c ^ (b | ~d)
        g = (7 * i) & 15
      }
      const t = (a + f + CONSTANTS[i] + words[g]) | 0
      a = d
      d = c
      c = b
      const shift = SHIFTS[(i >>> 4) * 4 + (i & 3)]
      b = (b + ((t << shift) | (t >>> (32 - shift)))) | 0
    }
    a0 = (a0 + a) | 0
    b0 = (b0 + b) | 0
    c0 = (c0 + c) | 0
    d0 = (d0 + d) | 0
  }
  let hex = ''
  for (const word of [a0, b0, c0, d0]) {
    for (let i = 0; i < 4; i++) hex += ((word >>> (i * 8)) & 255).toString(16).padStart(2, '0')
  }
  return hex
}

/**
 * MD5 of a UTF-8 string, equal to `getMD5Hash`. SparkMD5 takes about 30 ms for the 335 KB wire string of a
 * 1000-flag configuration; hashing the bytes directly takes a few.
 */
export function hashConfigurationWire(wire: string): string {
  if (typeof TextEncoder === 'undefined') return getMD5Hash(wire)
  return md5OfBytes(new TextEncoder().encode(wire))
}
