import './protobuf-text-encoding'
import { fromBinary } from '@bufbuild/protobuf'
import { BinaryReader, WireType } from '@bufbuild/protobuf/wire'
import { type FlagsConfiguration, FlagsConfigurationSchema } from './generated/ufc_pb'
import { type ProgressiveEvent, ProgressiveProtocolError } from './progressive-stream'

export type RulesFramesEvent = Exclude<ProgressiveEvent<never, FlagsConfiguration>, { type: 'header' }>

const INITIAL_FLAGS_FIELD = 1
const FULL_CONFIGURATION_FIELD = 2
const MAX_VARINT_BYTES = 5
/** A frame longer than this is treated as a broken stream rather than buffered further. */
export const MAX_FRAME_BYTES = 64 * 1024 * 1024

/** Buffers chunks and hands out whole frames without re-copying the bytes that are already buffered. */
class FrameBuffer {
  private chunks: Uint8Array[] = []
  private length = 0

  push(chunk: Uint8Array) {
    this.chunks.push(chunk)
    this.length += chunk.length
  }

  get size() {
    return this.length
  }

  /** Reads the frame length prefix without consuming it. Returns undefined until the whole varint is buffered. */
  peekLength(): { value: number; bytes: number } | undefined {
    let value = 0
    let bytes = 0
    for (const chunk of this.chunks) {
      for (const byte of chunk) {
        value += (byte & 0x7f) * 2 ** (7 * bytes)
        bytes++
        if ((byte & 0x80) === 0) return { value, bytes }
        if (bytes >= MAX_VARINT_BYTES) throw new Error('Malformed length in configuration stream')
      }
    }
    return undefined
  }

  take(count: number): Uint8Array {
    const out = new Uint8Array(count)
    let filled = 0
    while (filled < count) {
      const chunk = this.chunks[0]
      const used = Math.min(chunk.length, count - filled)
      out.set(chunk.subarray(0, used), filled)
      filled += used
      if (used === chunk.length) this.chunks.shift()
      else this.chunks[0] = chunk.subarray(used)
    }
    this.length -= count
    return out
  }
}

function readConfigStreamMessage(frame: Uint8Array): { field: number; payload: Uint8Array } | undefined {
  const reader = new BinaryReader(frame)
  let found: { field: number; payload: Uint8Array } | undefined
  while (reader.pos < reader.len) {
    const [field, wireType] = reader.tag()
    if (
      (field === INITIAL_FLAGS_FIELD || field === FULL_CONFIGURATION_FIELD) &&
      wireType === WireType.LengthDelimited
    ) {
      found = { field, payload: reader.bytes() }
    } else {
      reader.skip(wireType)
    }
  }
  return found
}

/**
 * Reads a progressive `/client` response: varint-length-delimited `ConfigStreamMessage` frames, `initial_flags`
 * first and `full_configuration` second. There is no header or end record, so the second frame is the end of the
 * stream: it yields `flags` then `all_flags_complete` and the read stops. A first frame yields `flags` then
 * `initial_flags_complete`.
 *
 * A frame that sets neither field is skipped. Throws a {@link ProgressiveProtocolError} when `full_configuration` comes first or `initial_flags`
 * repeats, and an ordinary error when a frame does not decode, or when the stream ends inside a frame. A stream that ends between frames
 * simply stops yielding.
 */
export async function* readRulesFrames(chunks: AsyncIterable<Uint8Array>): AsyncGenerator<RulesFramesEvent> {
  const buffer = new FrameBuffer()
  let sawInitial = false

  for await (const chunk of chunks) {
    buffer.push(chunk)
    for (;;) {
      const prefix = buffer.peekLength()
      if (prefix && prefix.value > MAX_FRAME_BYTES) throw new Error('Frame in configuration stream is too long')
      if (!prefix || buffer.size < prefix.bytes + prefix.value) break
      buffer.take(prefix.bytes)
      const message = readConfigStreamMessage(buffer.take(prefix.value))
      if (!message) continue

      if (message.field === INITIAL_FLAGS_FIELD) {
        if (sawInitial) throw new ProgressiveProtocolError('Configuration stream repeated initial_flags')
        sawInitial = true
        yield { type: 'flags', flags: fromBinary(FlagsConfigurationSchema, message.payload) }
        yield { type: 'initial_flags_complete' }
      } else {
        if (!sawInitial)
          throw new ProgressiveProtocolError('Configuration stream sent full_configuration before initial_flags')
        yield { type: 'flags', flags: fromBinary(FlagsConfigurationSchema, message.payload) }
        yield { type: 'all_flags_complete' }
        return
      }
    }
  }
  if (buffer.size > 0) throw new Error('Configuration stream ended inside a frame')
}
