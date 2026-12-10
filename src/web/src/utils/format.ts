import type { Architecture, JobStatus, PlacementScore, TaskType } from '../types'

export function formatCurrency(value: number | null | undefined, digits = 2): string {
  if (value == null || Number.isNaN(value)) return '—'
  const abs = Math.abs(value)
  // Show more precision for sub-cent amounts so Spot prices stay meaningful.
  const d = abs > 0 && abs < 0.01 ? 4 : digits
  return `${value < 0 ? '-' : ''}$${abs.toFixed(d)}`
}

export function formatPricePerHour(value: number | null | undefined): string {
  if (value == null) return '—'
  return `${formatCurrency(value, 3)}/hr`
}

export function formatPercent(value: number | null | undefined, digits = 0): string {
  if (value == null || Number.isNaN(value)) return '—'
  return `${value.toFixed(digits)}%`
}

export function formatNumber(value: number | null | undefined, digits = 0): string {
  if (value == null || Number.isNaN(value)) return '—'
  return value.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })
}

export function formatDurationSeconds(totalSeconds: number | null | undefined): string {
  if (totalSeconds == null || !Number.isFinite(totalSeconds) || totalSeconds < 0) return '—'
  const s = Math.round(totalSeconds)
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, '0')}s`
  const h = Math.floor(m / 60)
  return `${h}h ${String(m % 60).padStart(2, '0')}m`
}

export function formatMinutes(minutes: number | null | undefined): string {
  if (minutes == null || !Number.isFinite(minutes)) return '—'
  return formatDurationSeconds(minutes * 60)
}

export function formatMs(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms)) return '—'
  return ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`
}

export function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return '—'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return '—'
  return d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
}

export function formatTime(iso: string | null | undefined): string {
  if (!iso) return '—'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return '—'
  return d.toLocaleTimeString(undefined, { hour12: false })
}

export function elapsedSeconds(startIso: string | undefined, endIso?: string, now = Date.now()): number | null {
  if (!startIso) return null
  const start = Date.parse(startIso)
  if (Number.isNaN(start)) return null
  const end = endIso ? Date.parse(endIso) : now
  return Math.max(0, (end - start) / 1000)
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

export const TASK_LABELS: Record<TaskType, string> = {
  'image-generation': 'Image generation',
  'text-extraction': 'Text extraction',
  'audio-transcription': 'Audio transcription',
  embeddings: 'Embeddings',
}

export const ARCH_LABELS: Record<Architecture, string> = {
  intel: 'Intel x86',
  amd: 'AMD x86',
  arm64: 'ARM64',
  gpu: 'NVIDIA GPU',
}

export const STATUS_LABELS: Record<JobStatus, string> = {
  initializing: 'Initializing',
  draft: 'Draft',
  scheduled: 'Scheduled',
  provisioning: 'Provisioning',
  'pulling-model': 'Pulling model',
  processing: 'Processing',
  draining: 'Draining',
  deleting: 'Deleting AKS',
  completed: 'Completed',
  failed: 'Failed',
  cancelled: 'Cancelled',
}

export function taskLabel(t: string): string {
  return TASK_LABELS[t as TaskType] ?? t
}

export function archLabel(a: string): string {
  return ARCH_LABELS[a as Architecture] ?? a
}

export function placementTone(score: PlacementScore): 'good' | 'warn' | 'bad' | 'muted' {
  switch (score) {
    case 'High':
      return 'good'
    case 'Medium':
      return 'warn'
    case 'Low':
    case 'RestrictedSkuNotAvailable':
      return 'bad'
    default:
      return 'muted'
  }
}

export function shortId(id: string): string {
  return id.slice(0, 8)
}
