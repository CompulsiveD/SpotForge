import type { RegionOption } from '../types'

export type SortKey =
  | 'rank'
  | 'region'
  | 'vmSize'
  | 'placementScore'
  | 'spotPricePerHour'
  | 'paygPricePerHour'
  | 'spotQuotaAvailable'
  | 'estimatedCost'
  | 'savingsPct'
  | 'estimatedMinutes'

export type SortDir = 'asc' | 'desc'

const SCORE_ORDER: Record<string, number> = {
  High: 4,
  Medium: 3,
  Low: 2,
  Unknown: 1,
  DataNotFoundOrStale: 1,
  RestrictedSkuNotAvailable: 0,
}

function keyValue(o: RegionOption, key: SortKey): number | string {
  if (key === 'placementScore') return SCORE_ORDER[o.placementScore] ?? 0
  const v = o[key]
  // Null prices sort last in ascending order.
  if (v == null) return Number.POSITIVE_INFINITY
  return v as number | string
}

// Eligible rows always precede ineligible ones, regardless of the sort key.
export function sortOptions(options: RegionOption[], key: SortKey = 'rank', dir: SortDir = 'asc'): RegionOption[] {
  const sign = dir === 'asc' ? 1 : -1
  return [...options].sort((a, b) => {
    if (a.eligible !== b.eligible) return a.eligible ? -1 : 1
    const av = keyValue(a, key)
    const bv = keyValue(b, key)
    let cmp = 0
    if (typeof av === 'string' && typeof bv === 'string') cmp = av.localeCompare(bv)
    else cmp = (av as number) < (bv as number) ? -1 : (av as number) > (bv as number) ? 1 : 0
    if (cmp === 0) cmp = a.rank - b.rank
    return cmp * sign || a.rank - b.rank
  })
}

export interface Highlights {
  best?: string
  cheapest?: string
  fastest?: string
}

export function optionKey(o: Pick<RegionOption, 'region' | 'vmSize'>): string {
  return `${o.region}|${o.vmSize}`
}

// Among eligible options: rank 1 is "best", lowest cost and lowest minutes are called out.
export function computeHighlights(options: RegionOption[]): Highlights {
  const eligible = options.filter((o) => o.eligible)
  if (!eligible.length) return {}
  const best = eligible.reduce((p, c) => (c.rank < p.rank ? c : p))
  const cheapest = eligible.reduce((p, c) => (c.estimatedCost < p.estimatedCost ? c : p))
  const fastest = eligible.reduce((p, c) => (c.estimatedMinutes < p.estimatedMinutes ? c : p))
  return { best: optionKey(best), cheapest: optionKey(cheapest), fastest: optionKey(fastest) }
}

export function isSelectable(o: RegionOption): boolean {
  return o.eligible
}
