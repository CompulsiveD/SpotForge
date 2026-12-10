import { describe, expect, it } from 'vitest'
import { buildTimeline, reachedPhaseFromEvents, statusToPhaseIndex } from './timeline'
import { isValidHfModelId, modelIdError } from './models'

describe('timeline', () => {
  it('maps statuses to phases', () => {
    expect(statusToPhaseIndex('draft')).toBe(-1)
    expect(statusToPhaseIndex('scheduled')).toBe(-1)
    expect(statusToPhaseIndex('provisioning')).toBe(1)
    expect(statusToPhaseIndex('processing')).toBe(3)
    expect(statusToPhaseIndex('deleting')).toBe(5)
  })
  it('marks earlier phases done and current active', () => {
    const t = buildTimeline('processing')
    expect(t.map((p) => p.state)).toEqual(['done', 'done', 'done', 'active', 'pending', 'pending'])
  })
  it('shows nothing started while scheduled', () => {
    expect(buildTimeline('scheduled').every((p) => p.state === 'pending')).toBe(true)
  })
  it('completes everything for completed jobs', () => {
    expect(buildTimeline('completed').every((p) => p.state === 'done')).toBe(true)
  })
  it('stops at the reached phase for failed jobs', () => {
    const t = buildTimeline('failed', 2)
    expect(t.map((p) => p.state)).toEqual(['done', 'done', 'done', 'pending', 'pending', 'pending'])
  })
  it('derives reached phase from events', () => {
    expect(
      reachedPhaseFromEvents([{ phase: 'quota-checked' }, { phase: 'provisioning' }, { phase: 'eviction' }]),
    ).toBe(1)
    expect(reachedPhaseFromEvents([])).toBe(-1)
  })
})

describe('HF model id validation', () => {
  it('accepts valid ids', () => {
    expect(isValidHfModelId('stabilityai/sd-turbo')).toBe(true)
    expect(isValidHfModelId('Qwen/Qwen2.5-0.5B-Instruct')).toBe(true)
    expect(isValidHfModelId(' BAAI/bge_small.v1 ')).toBe(true)
  })
  it('rejects invalid ids', () => {
    expect(isValidHfModelId('no-slash')).toBe(false)
    expect(isValidHfModelId('-bad/start')).toBe(false)
    expect(isValidHfModelId('a/b/c')).toBe(false)
    expect(isValidHfModelId('a/b c')).toBe(false)
    expect(isValidHfModelId('https://huggingface.co/a/b')).toBe(false)
  })
  it('returns no error for empty input', () => {
    expect(modelIdError('')).toBeNull()
    expect(modelIdError('oops')).toMatch(/owner\/model/)
  })
})
