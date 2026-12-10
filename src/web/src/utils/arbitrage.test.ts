import { describe, expect, it } from 'vitest'
import { computeHighlights, sortOptions } from './arbitrage'
import type { RegionOption } from '../types'

function opt(p: Partial<RegionOption>): RegionOption {
  return {
    region: 'eastus',
    vmSize: 'Standard_D4as_v5',
    architecture: 'amd',
    vcpusPerNode: 4,
    spotPricePerHour: 0.03,
    paygPricePerHour: 0.17,
    systemPoolPricePerHour: 0.17,
    placementScore: 'High',
    spotQuotaAvailable: 20,
    regularQuotaAvailable: 20,
    nodeCount: 2,
    estimatedMinutes: 30,
    estimatedCost: 1,
    estimatedPaygCost: 3,
    savingsPct: 60,
    eligible: true,
    rank: 1,
    ...p,
  }
}

describe('sortOptions', () => {
  const rows = [
    opt({ region: 'a', rank: 2, estimatedCost: 2 }),
    opt({ region: 'b', rank: 3, eligible: false, estimatedCost: 0.1 }),
    opt({ region: 'c', rank: 1, estimatedCost: 3 }),
    opt({ region: 'd', rank: 4, estimatedCost: 1, spotPricePerHour: null }),
  ]
  it('sorts by rank by default', () => {
    expect(sortOptions(rows).map((r) => r.region)).toEqual(['c', 'a', 'd', 'b'])
  })
  it('keeps ineligible rows last for any key and direction', () => {
    expect(sortOptions(rows, 'estimatedCost', 'asc').map((r) => r.region)).toEqual(['d', 'a', 'c', 'b'])
    expect(sortOptions(rows, 'estimatedCost', 'desc').map((r) => r.region)).toEqual(['c', 'a', 'd', 'b'])
  })
  it('sorts null prices after real prices ascending', () => {
    expect(sortOptions(rows, 'spotPricePerHour', 'asc').map((r) => r.region).at(2)).toBe('d')
  })
})

describe('computeHighlights', () => {
  it('ignores ineligible rows', () => {
    const h = computeHighlights([
      opt({ region: 'a', rank: 2, estimatedCost: 2, estimatedMinutes: 10 }),
      opt({ region: 'b', rank: 1, estimatedCost: 3, estimatedMinutes: 40 }),
      opt({ region: 'x', rank: 3, estimatedCost: 0.1, estimatedMinutes: 1, eligible: false }),
    ])
    expect(h.best).toBe('b|Standard_D4as_v5')
    expect(h.cheapest).toBe('a|Standard_D4as_v5')
    expect(h.fastest).toBe('a|Standard_D4as_v5')
  })
  it('returns empty when nothing is eligible', () => {
    expect(computeHighlights([opt({ eligible: false })])).toEqual({})
  })
})
