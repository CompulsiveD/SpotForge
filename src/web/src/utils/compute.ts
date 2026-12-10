import type { Architecture, ComputeConfig, ConfigMode } from '../types'

// Numeric inputs bound with v-model.number yield '' when cleared, so blanks are modelled explicitly.
export type NumInput = number | '' | null

export interface ComputeForm {
  mode: ConfigMode
  architecture: Architecture
  priority: number
  vmSkus: string[]
  maxSpotPricePerHour: NumInput
  nodeCount: NumInput
  zones: string[]
  napEnabled: boolean
  scheduleType: 'immediate' | 'spot-window'
  targetMaxPricePerHour: NumInput
  minPlacementScore: 'High' | 'Medium' | 'Low'
  deadline: string // datetime-local value
}

export function defaultComputeForm(): ComputeForm {
  return {
    mode: 'basic',
    architecture: 'amd',
    priority: 50,
    vmSkus: [],
    maxSpotPricePerHour: -1,
    nodeCount: 2,
    zones: [],
    napEnabled: false,
    scheduleType: 'immediate',
    targetMaxPricePerHour: null,
    minPlacementScore: 'Medium',
    deadline: '',
  }
}

export const isBlank = (v: NumInput | undefined): boolean => v === '' || v === null || v === undefined

// Blank → undefined (absent); otherwise the number, which may be NaN/Infinity for the validator to reject.
function num(v: NumInput | undefined): number | undefined {
  if (isBlank(v)) return undefined
  return Number(v)
}

// Basic mode sends only architecture + priority; advanced fields are omitted so the server applies defaults.
// Call computeFormError first: invalid advanced values are dropped rather than sent.
export function buildComputeConfig(f: ComputeForm): ComputeConfig {
  const base: ComputeConfig = {
    mode: f.mode,
    architecture: f.architecture,
    priority: Math.min(100, Math.max(0, Math.round(f.priority))),
    schedule: { type: 'immediate' },
  }
  if (f.mode === 'basic') return base

  const nodes = num(f.nodeCount)
  if (nodes !== undefined && Number.isFinite(nodes)) base.nodeCount = Math.min(10, Math.max(1, Math.round(nodes)))
  const cap = num(f.maxSpotPricePerHour)
  if (cap !== undefined && Number.isFinite(cap)) base.maxSpotPricePerHour = cap
  if (f.vmSkus.length) base.vmSkus = [...f.vmSkus]
  if (f.zones.length) base.zones = [...f.zones]
  base.napEnabled = f.napEnabled

  if (f.scheduleType === 'spot-window') {
    base.schedule = { type: 'spot-window', minPlacementScore: f.minPlacementScore }
    const target = num(f.targetMaxPricePerHour)
    // 0 is a valid (if strict) target, so test for presence rather than truthiness.
    if (target !== undefined && Number.isFinite(target) && target >= 0) base.schedule.targetMaxPricePerHour = target
    if (f.deadline && !Number.isNaN(Date.parse(f.deadline))) base.schedule.deadline = new Date(f.deadline).toISOString()
  }
  return base
}

export function computeFormError(f: ComputeForm, now = Date.now()): string | null {
  if (f.mode === 'basic') return null

  const nodes = num(f.nodeCount)
  if (nodes !== undefined && (!Number.isInteger(nodes) || nodes < 1 || nodes > 10)) {
    return 'Node count must be a whole number between 1 and 10.'
  }
  const cap = num(f.maxSpotPricePerHour)
  if (cap !== undefined && !(cap === -1 || (Number.isFinite(cap) && cap > 0))) {
    return 'Max Spot price must be positive, or -1 for uncapped.'
  }
  if (f.scheduleType === 'spot-window') {
    const target = num(f.targetMaxPricePerHour)
    if (target !== undefined && (!Number.isFinite(target) || target < 0)) {
      return 'Target Spot price must be zero or greater.'
    }
    if (f.deadline) {
      const d = Date.parse(f.deadline)
      if (Number.isNaN(d)) return 'Deadline is not a valid date.'
      if (d <= now) return 'Deadline must be in the future.'
    }
  }
  return null
}
