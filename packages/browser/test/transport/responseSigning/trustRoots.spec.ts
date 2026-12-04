import { bundledRootsForEndpoint } from '../../../src/transport/responseSigning/trustRoots'

describe('bundledRootsForEndpoint', () => {
  it.each([
    'https://compute.ff-cdn.datad0g.com/precompute-assignments',
    'https://preview.ff-cdn.datad0g.com/precompute-assignments',
  ])('returns the staging root for %s', (url) => {
    expect(bundledRootsForEndpoint(new URL(url))).toHaveLength(1)
  })

  it.each([
    'https://compute.ff-cdn.datadoghq.com/precompute-assignments',
    'http://compute.ff-cdn.datad0g.com/precompute-assignments',
    'https://u:p@compute.ff-cdn.datad0g.com/precompute-assignments',
  ])('returns no root for %s', (url) => {
    expect(bundledRootsForEndpoint(new URL(url))).toEqual([])
  })
})
