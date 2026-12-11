import { nextTick } from 'vue'
import { expect, it, vi } from 'vitest'
import { useWizard } from './useWizard'
import { api } from '../services/api'
import type { ArbitrageResult, BatchJob } from '../types'

vi.mock('../services/api', () => ({ api: { arbitrageWithProgress: vi.fn() } }))

it('discards late results and log updates from a superseded discovery request', async () => {
  const w = useWizard()
  w.reset()
  w.job.value = {
    id: 'job-1', name: 'Batch', taskType: 'embeddings', modelId: 'BAAI/bge-small-en-v1.5',
    useHfToken: false, status: 'draft', createdAt: new Date().toISOString(),
    compute: { mode: 'basic', architecture: 'amd', priority: 50, schedule: { type: 'immediate' } },
    queueName: 'queue', poisonQueueName: 'poison', counts: { total: 10, pending: 10, inFlight: 0, completed: 0, failed: 0, retried: 0 },
    costs: { spotCost: 0, systemPoolCost: 0, paygEquivalentCost: 0, nodeHours: 0, savingsPct: 0 },
    activeNodes: 0, activePods: 0, evictions: 0, throughputPerMin: 0, avgSecondsPerItem: 0,
  } satisfies BatchJob
  await nextTick()
  const result: ArbitrageResult = { generatedAt: new Date().toISOString(), taskType: 'embeddings', architecture: 'amd', itemCount: 10, options: [], warnings: [] }
  let firstResolve!: (value: ArbitrageResult) => void
  let secondResolve!: (value: ArbitrageResult) => void
  const mock = vi.mocked(api.arbitrageWithProgress)
  mock.mockImplementationOnce(() => new Promise(resolve => { firstResolve = resolve }))
    .mockImplementationOnce(() => new Promise(resolve => { secondResolve = resolve }))
  const first = w.runArbitrage()
  const second = w.runArbitrage()
  const oldUpdate = mock.mock.calls[0]![1]
  const newUpdate = mock.mock.calls[1]![1]
  oldUpdate({ id: 'old', label: 'Old request', status: 'completed', timestamp: result.generatedAt })
  expect(w.arbitrageActivity.steps.some(step => step.id === 'old')).toBe(false)
  newUpdate({ id: 'new', label: 'New request', status: 'running', timestamp: result.generatedAt })
  firstResolve(result)
  await first
  expect(w.arbitrageLoading.value).toBe(true)
  expect(w.arbitrage.value).toBeNull()
  expect(w.arbitrageActivity.steps.some(step => step.id === 'new')).toBe(true)
  secondResolve(result)
  await second
  expect(w.arbitrageLoading.value).toBe(false)
  expect(w.arbitrageActivity.status).toBe('completed')
  w.reset()
})
