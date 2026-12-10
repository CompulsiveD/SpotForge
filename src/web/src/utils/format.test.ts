import { describe, expect, it } from 'vitest'
import {
  elapsedSeconds,
  formatCurrency,
  formatDurationSeconds,
  formatMinutes,
  formatMs,
  formatPercent,
  formatPricePerHour,
  placementTone,
} from './format'

describe('formatCurrency', () => {
  it('formats normal and sub-cent amounts', () => {
    expect(formatCurrency(1.234)).toBe('$1.23')
    expect(formatCurrency(0.0034)).toBe('$0.0034')
    expect(formatCurrency(0)).toBe('$0.00')
  })
  it('handles null and negatives', () => {
    expect(formatCurrency(null)).toBe('—')
    expect(formatCurrency(-2.5)).toBe('-$2.50')
  })
  it('formats hourly prices', () => {
    expect(formatPricePerHour(0.034)).toBe('$0.034/hr')
    expect(formatPricePerHour(null)).toBe('—')
  })
})

describe('durations', () => {
  it('formats seconds, minutes and hours', () => {
    expect(formatDurationSeconds(42)).toBe('42s')
    expect(formatDurationSeconds(125)).toBe('2m 05s')
    expect(formatDurationSeconds(3720)).toBe('1h 02m')
    expect(formatDurationSeconds(-1)).toBe('—')
    expect(formatMinutes(1.5)).toBe('1m 30s')
  })
  it('formats ms', () => {
    expect(formatMs(450)).toBe('450 ms')
    expect(formatMs(2500)).toBe('2.5 s')
  })
  it('computes elapsed time', () => {
    expect(elapsedSeconds('2026-01-01T00:00:00Z', '2026-01-01T00:01:30Z')).toBe(90)
    expect(elapsedSeconds(undefined)).toBeNull()
  })
})

describe('misc', () => {
  it('formats percent', () => {
    expect(formatPercent(62.4)).toBe('62%')
    expect(formatPercent(undefined)).toBe('—')
  })
  it('maps placement score tone', () => {
    expect(placementTone('High')).toBe('good')
    expect(placementTone('Medium')).toBe('warn')
    expect(placementTone('Low')).toBe('bad')
    expect(placementTone('Unknown')).toBe('muted')
  })
})
