import type { FlagsConfiguration } from './configuration'
import { computeConfigurationId } from './configuration-id'
import { readPrecomputedNdjson } from './progressive-ndjson'

const encoder = new TextEncoder()
const line = (record: unknown) => `${JSON.stringify(record)}\n`
const header = line({ type: 'header', attributes: { createdAt: '2026-01-01T00:00:00.000Z', obfuscated: false } })
const flag = (key: string) =>
  line({
    type: 'flag',
    key,
    flag: { allocationKey: 'a', variationKey: 'v', variationType: 'STRING', variationValue: key, reason: 'STATIC' },
  })
const marker = line({ type: 'initial_flags_complete' })
const end = line({ type: 'all_flags_complete' })

async function assembledId(keys: string[]): Promise<{ id: string; order: string[] }> {
  const body = header + keys.map(flag).join('') + marker + keys.map(flag).join('') + end
  async function* chunks() {
    yield encoder.encode(body)
  }
  let flags: Record<string, unknown> = {}
  for await (const event of readPrecomputedNdjson(chunks())) if (event.type === 'flags') flags = event.flags.flags
  const configuration = {
    precomputed: { response: { data: { attributes: { flags } } } },
  } as unknown as FlagsConfiguration
  return { id: computeConfigurationId(configuration), order: Object.keys(flags) }
}

describe('configuration ID of an NDJSON-assembled configuration', () => {
  it('does not depend on the order of the flag lines', async () => {
    const forward = await assembledId(['flag-a', 'flag-b', 'flag-c'])
    const backward = await assembledId(['flag-c', 'flag-a', 'flag-b'])
    expect(backward.order).not.toEqual(forward.order)
    expect(backward.id).toBe(forward.id)
    expect((await assembledId(['flag-a', 'flag-b'])).id).not.toBe(forward.id)
  })
})
