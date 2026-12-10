import { describe, expect, it } from 'vitest'
import { buildComputeConfig, computeFormError, defaultComputeForm } from './compute'

describe('buildComputeConfig', () => {
  it('omits advanced fields in basic mode', () => {
    const c = buildComputeConfig({ ...defaultComputeForm(), vmSkus: ['x'], nodeCount: 9, napEnabled: true })
    expect(c).toEqual({ mode: 'basic', architecture: 'amd', priority: 50, schedule: { type: 'immediate' } })
  })
  it('builds a spot-window schedule in advanced mode', () => {
    const c = buildComputeConfig({
      ...defaultComputeForm(),
      mode: 'advanced',
      vmSkus: ['Standard_D4as_v5'],
      scheduleType: 'spot-window',
      targetMaxPricePerHour: 0.04,
      deadline: '2030-01-01T10:00',
    })
    expect(c.maxSpotPricePerHour).toBe(-1)
    expect(c.vmSkus).toEqual(['Standard_D4as_v5'])
    expect(c.schedule.type).toBe('spot-window')
    expect(c.schedule.targetMaxPricePerHour).toBe(0.04)
    expect(c.schedule.deadline).toMatch(/^2030-01-01T/)
  })
  it('clamps node count', () => {
    expect(buildComputeConfig({ ...defaultComputeForm(), mode: 'advanced', nodeCount: 50 }).nodeCount).toBe(10)
  })
})

describe('computeFormError', () => {
  it('treats blank as absent and keeps a valid zero target', () => {
    const f = { ...defaultComputeForm(), mode: 'advanced' as const, scheduleType: 'spot-window' as const }
    expect(buildComputeConfig({ ...f, targetMaxPricePerHour: '' }).schedule.targetMaxPricePerHour).toBeUndefined()
    expect(buildComputeConfig({ ...f, targetMaxPricePerHour: 0 }).schedule.targetMaxPricePerHour).toBe(0)
    expect(computeFormError({ ...f, targetMaxPricePerHour: 0 })).toBeNull()
    expect(buildComputeConfig({ ...f, nodeCount: '' }).nodeCount).toBeUndefined()
  })
  it('rejects negative and non-finite values', () => {
    const f = { ...defaultComputeForm(), mode: 'advanced' as const, scheduleType: 'spot-window' as const }
    expect(computeFormError({ ...f, targetMaxPricePerHour: -0.01 })).toMatch(/zero or greater/)
    expect(computeFormError({ ...f, targetMaxPricePerHour: Infinity })).toMatch(/zero or greater/)
    expect(computeFormError({ ...f, maxSpotPricePerHour: -5 })).toMatch(/positive/)
    expect(computeFormError({ ...f, nodeCount: NaN })).toMatch(/1 and 10/)
  })

  it('validates advanced fields', () => {
    const f = { ...defaultComputeForm(), mode: 'advanced' as const }
    expect(computeFormError(f)).toBeNull()
    expect(computeFormError({ ...f, nodeCount: 11 })).toMatch(/1 and 10/)
    expect(computeFormError({ ...f, maxSpotPricePerHour: 0 })).toMatch(/positive/)
    expect(computeFormError({ ...f, maxSpotPricePerHour: -1 })).toBeNull()
  })
})
