import { computeConfigurationId, type FlagsConfiguration } from '@datadog/flagging-core'
import { configurationFromString } from '../../src/rules-based'
import precomputedWire from '../data/precomputed-v1-wire.json'
import rulesWire from '../data/rules-v1-wire.json'

describe('computeConfigurationId', () => {
  const rules = () => configurationFromString(JSON.stringify(rulesWire))
  const precomputed = () => configurationFromString(JSON.stringify(precomputedWire))

  it('is 16 hexadecimal characters and stable across decodes of the same wire', () => {
    const first = computeConfigurationId(rules())
    expect(first).toMatch(/^[0-9a-f]{16}$/)
    expect(computeConfigurationId(rules())).toBe(first)
    expect(computeConfigurationId(precomputed())).toBe(computeConfigurationId(precomputed()))
    expect(computeConfigurationId(precomputed())).not.toBe(first)
  })

  it('ignores retrieval metadata and the rules build timestamp', () => {
    const base = rules()
    const refetched: FlagsConfiguration = {
      rules: {
        ...base.rules!,
        etag: 'another-etag',
        fetchedAt: 123 as never,
        response: { ...base.rules!.response, createdAt: undefined },
      },
    }
    expect(computeConfigurationId(refetched)).toBe(computeConfigurationId(base))
  })

  it('changes when a rules flag changes', () => {
    const base = rules()
    const [key, flag] = Object.entries(base.rules!.response.flags)[0]
    const withVariant = (value: string): FlagsConfiguration => ({
      rules: {
        ...base.rules!,
        response: {
          ...base.rules!.response,
          flags: {
            ...base.rules!.response.flags,
            [key]: { ...flag, variations: [...flag.variations, { key: value, value } as never] },
          },
        },
      },
    })
    const ids = new Set([
      computeConfigurationId(base),
      computeConfigurationId(withVariant('a')),
      computeConfigurationId(withVariant('b')),
    ])
    expect(ids.size).toBe(3)
  })

  it('changes when a precomputed flag changes, including a fractional number', () => {
    const idFor = (value: number): string => {
      const base = precomputed()
      const response = JSON.parse(JSON.stringify(base.precomputed!.response))
      const flags = response.data.attributes.flags
      flags[Object.keys(flags)[0]].variationValue = value
      return computeConfigurationId({ precomputed: { ...base.precomputed!, response } })
    }
    expect(new Set([idFor(0.5), idFor(0.25), idFor(0), idFor(1)]).size).toBe(4)
    expect(idFor(0.5)).toBe(idFor(0.5))
  })

  it('does not collide across many one-flag edits', () => {
    const base = rules()
    const [key, flag] = Object.entries(base.rules!.response.flags)[0]
    const ids = new Set<string>()
    for (let i = 0; i < 20_000; i++) {
      ids.add(
        computeConfigurationId({
          rules: {
            ...base.rules!,
            response: { ...base.rules!.response, flags: { [key]: { ...flag, minimumFeatureLevel: i } } },
          },
        })
      )
    }
    expect(ids.size).toBe(20_000)
  })

  it('tells a key nested in a sibling object from the same key one level up', () => {
    const base = precomputed()
    const withFlags = (flags: Record<string, unknown>): FlagsConfiguration => ({
      precomputed: { ...base.precomputed!, response: { data: { attributes: { flags } } } as never },
    })
    const nested = withFlags({ a: { x: 1, b: 2 } })
    const sibling = withFlags({ a: { x: 1 }, b: 2 })
    expect(computeConfigurationId(nested)).not.toBe(computeConfigurationId(sibling))
  })

  it('keeps the ID when a protobuf field is added with its default value', () => {
    const base = rules()
    const withDefaults: FlagsConfiguration = {
      rules: {
        ...base.rules!,
        response: {
          ...base.rules!.response,
          addedString: '',
          addedNumber: 0,
          addedFlag: false,
          addedMap: {},
          addedList: [],
        },
      } as never,
    }
    expect(computeConfigurationId(withDefaults)).toBe(computeConfigurationId(base))
    const withValue = { rules: { ...base.rules!, response: { ...base.rules!.response, addedNumber: 1 } } } as never
    expect(computeConfigurationId(withValue)).not.toBe(computeConfigurationId(base))
  })

  it('gives the same ID when the server writes a map in another order', () => {
    const base = rules()
    const flag = Object.values(base.rules!.response.flags)[0]
    const withOrder = (keys: string[]): FlagsConfiguration => ({
      rules: {
        ...base.rules!,
        response: { ...base.rules!.response, flags: Object.fromEntries(keys.map((key) => [key, flag])) },
      },
    })
    const forward = withOrder(['flag-a', 'flag-b', 'flag-c'])
    const backward = withOrder(['flag-c', 'flag-b', 'flag-a'])
    expect(Object.keys(backward.rules!.response.flags)).not.toEqual(Object.keys(forward.rules!.response.flags))
    expect(computeConfigurationId(backward)).toBe(computeConfigurationId(forward))
  })

  it('gives the same ID when a precomputed JSON object is written in another order', () => {
    const base = precomputed()
    const response = JSON.parse(JSON.stringify(base.precomputed!.response))
    const flags = response.data.attributes.flags
    response.data.attributes.flags = Object.fromEntries(Object.entries(flags).reverse())
    expect(Object.keys(response.data.attributes.flags)).not.toEqual(Object.keys(flags))
    for (const key of Object.keys(response.data.attributes.flags)) {
      const flag = response.data.attributes.flags[key]
      response.data.attributes.flags[key] = Object.fromEntries(Object.entries(flag).reverse())
    }
    const reordered: FlagsConfiguration = { precomputed: { ...base.precomputed!, response } }
    expect(computeConfigurationId(reordered)).toBe(computeConfigurationId(base))
  })

  it('changes the ID when the order of a repeated field changes', () => {
    const base = rules()
    const [key, flag] = Object.entries(base.rules!.response.flags)[0]
    const first = flag.variations[0]
    const variations = [first, { ...first, keyStringIndex: first.keyStringIndex + 1 }]
    const withVariations = (list: typeof variations): FlagsConfiguration => ({
      rules: {
        ...base.rules!,
        response: { ...base.rules!.response, flags: { [key]: { ...flag, variations: list } } },
      },
    })
    expect(computeConfigurationId(withVariations(variations))).not.toBe(
      computeConfigurationId(withVariations([variations[1], variations[0]]))
    )
  })
})
