import { ReadableStream } from 'node:stream/web'
import { TextDecoder, TextEncoder } from 'node:util'
import type { FlagsConfiguration } from '@datadog/flagging-core'
import { readProgressivePrecomputed } from '../../src/transport/progressivePrecomputed'

Object.assign(globalThis, { TextDecoder, TextEncoder, ReadableStream })

const line = (record: unknown) => `${JSON.stringify(record)}\n`
const header = line({ type: 'header', attributes: { createdAt: 1731939805123 } })
const marker = line({ type: 'initial_flags_complete' })
const end = line({ type: 'all_flags_complete' })
const config = (): FlagsConfiguration => ({ precomputed: { response: {} as never, context: {} } })

function body(text: string, cancel = jest.fn()) {
  let sent = false
  return {
    cancel,
    stream: new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent) return
        sent = true
        controller.enqueue(new TextEncoder().encode(text))
      },
      cancel,
    }) as unknown as globalThis.ReadableStream<Uint8Array>,
  }
}

describe('readProgressivePrecomputed', () => {
  it('cancels the body when building the initial flags throws', async () => {
    const { stream, cancel } = body(header + marker + end)
    await expect(
      readProgressivePrecomputed(
        stream,
        undefined,
        () => {
          throw new Error('rejected')
        },
        1000
      )
    ).rejects.toThrow('rejected')
    expect(cancel).toHaveBeenCalled()
  })

  it('builds the full configuration without reporting the flag selection again', async () => {
    const build = jest.fn((_envelope: unknown, _report?: boolean) => config())
    const loaded = await readProgressivePrecomputed(body(header + marker + end).stream, undefined, build, 1000)
    await loaded.progressiveLoad?.done

    expect(build.mock.calls.map(([, report]) => report)).toEqual([undefined, false])
  })

  it('reads a whole text body', async () => {
    const loaded = await readProgressivePrecomputed(header + marker + end, undefined, () => config(), 1000)
    await expect(loaded.progressiveLoad?.done).resolves.toEqual(expect.objectContaining({ outcome: 'complete' }))
  })
})
