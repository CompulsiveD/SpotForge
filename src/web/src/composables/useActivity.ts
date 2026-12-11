import { reactive } from 'vue'
import type { ActivityStep } from '../types'

export interface ActivityState {
  status: 'idle' | 'running' | 'completed' | 'failed'
  startedAt: number | null
  finishedAt: number | null
  steps: ActivityStep[]
}

export function useActivity() {
  const state = reactive<ActivityState>({ status: 'idle', startedAt: null, finishedAt: null, steps: [] })
  function reset() {
    Object.assign(state, { status: 'idle', startedAt: null, finishedAt: null, steps: [] })
  }
  function begin() {
    Object.assign(state, { status: 'running', startedAt: Date.now(), finishedAt: null, steps: [] })
  }
  function accept(step: ActivityStep) {
    const index = state.steps.findIndex(value => value.id === step.id)
    if (index < 0) state.steps.push(step)
    else state.steps[index] = step
  }
  function step(id: string, label: string, status: ActivityStep['status'], detail?: string, parentId?: string) {
    accept({ id, label, status, detail, parentId, timestamp: new Date().toISOString() })
  }
  function finish() {
    state.status = 'completed'
    state.finishedAt = Date.now()
  }
  function fail(error: unknown) {
    const message = error instanceof Error ? error.message : String(error)
    for (const value of state.steps) if (value.status === 'running') {
      accept({ ...value, status: 'failed', detail: message, timestamp: new Date().toISOString() })
    }
    step('request-error', 'Operation could not finish', 'failed', message)
    state.status = 'failed'
    state.finishedAt = Date.now()
  }
  return { state, begin, accept, step, finish, fail, reset }
}
