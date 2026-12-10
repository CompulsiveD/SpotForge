import type { EventPhase, JobStatus } from '../types'

export interface TimelinePhase {
  key: string
  label: string
}

export const TIMELINE_PHASES: TimelinePhase[] = [
  { key: 'quota', label: 'Quota Checked' },
  { key: 'provisioning', label: 'Provisioning AKS' },
  { key: 'pulling-model', label: 'Pulling Model' },
  { key: 'processing', label: 'Processing Queue' },
  { key: 'draining', label: 'Draining' },
  { key: 'deleting', label: 'Deleting AKS' },
]

export type PhaseState = 'done' | 'active' | 'pending'

// Index of the timeline phase a job status maps to (-1 = not started).
export function statusToPhaseIndex(status: JobStatus): number {
  switch (status) {
    case 'initializing':
    case 'draft':
    case 'scheduled':
      return -1
    case 'provisioning':
      return 1
    case 'pulling-model':
      return 2
    case 'processing':
      return 3
    case 'draining':
      return 4
    case 'deleting':
      return 5
    case 'completed':
    case 'failed':
    case 'cancelled':
      return TIMELINE_PHASES.length
  }
}

export interface PhaseView extends TimelinePhase {
  state: PhaseState
}

// A terminal job marks every phase done; a failed/cancelled job keeps the phase it reached active-free.
export function buildTimeline(status: JobStatus, reachedPhaseIndex?: number): PhaseView[] {
  let idx = statusToPhaseIndex(status)
  const abnormal = status === 'failed' || status === 'cancelled'
  if (abnormal) idx = (reachedPhaseIndex ?? -1) + 1
  return TIMELINE_PHASES.map((p, i) => {
    let state: PhaseState = 'pending'
    if (i === 0) {
      // Quota is checked as the first step of launch; it is done once provisioning started.
      state = idx >= 1 ? 'done' : 'pending'
    } else if (i < idx) state = 'done'
    else if (i === idx && !abnormal) state = 'active'
    return { ...p, state }
  })
}

// Highest timeline phase reached according to the lifecycle event log.
export function reachedPhaseFromEvents(events: { phase: EventPhase }[]): number {
  let max = -1
  for (const e of events) {
    let i = -1
    if (e.phase === 'quota-checked') i = 0
    else if (e.phase !== 'info' && e.phase !== 'error' && e.phase !== 'eviction') i = statusToPhaseIndex(e.phase as JobStatus)
    if (i > max && i < TIMELINE_PHASES.length) max = i
  }
  return max
}

export function isTerminal(status: JobStatus): boolean {
  return status === 'completed' || status === 'failed' || status === 'cancelled'
}

export function isActive(status: JobStatus): boolean {
  return !isTerminal(status) && status !== 'draft' && status !== 'initializing'
}
