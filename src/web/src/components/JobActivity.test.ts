import { createSSRApp } from 'vue'
import { renderToString } from 'vue/server-renderer'
import { describe, expect, it } from 'vitest'
import type { BatchJob, JobEvent, JobMetrics, JobStatus } from '../types'
import JobActivity from './JobActivity.vue'

const now = Date.parse('2026-12-11T17:00:00Z')

function makeJob(status: JobStatus): BatchJob {
  return {
    id: 'test-job', name: 'Image batch', taskType: 'image-generation',
    modelId: 'stabilityai/sd-turbo', useHfToken: false, status,
    compute: { mode: 'basic', architecture: 'arm64', priority: 0, schedule: { type: 'immediate' } },
    queueName: 'job-test', poisonQueueName: 'job-test-poison',
    counts: { total: 63, pending: 63, inFlight: 0, completed: 0, failed: 0, retried: 0 },
    costs: { spotCost: 0, systemPoolCost: 0, paygEquivalentCost: 0, savingsPct: 0, nodeHours: 0 },
    activeNodes: 0, activePods: 0, evictions: 0, throughputPerMin: 0, avgSecondsPerItem: 0,
    createdAt: new Date(now - 300_000).toISOString(),
    launchedAt: new Date(now - 120_000).toISOString(),
  }
}

async function render(job: BatchJob, options: { updatedAt?: number | null; refreshError?: boolean; events?: JobEvent[] } = {}) {
  const metrics: JobMetrics = { job, nodes: [], queue: { visible: job.counts.pending, poison: 0 }, series: [] }
  const html = await renderToString(createSSRApp(JobActivity, {
    metrics, now, events: options.events ?? [],
    updatedAt: options.updatedAt === undefined ? now : options.updatedAt,
    refreshError: options.refreshError ?? false,
  }))
  const classes = html.match(/<section class="([^"]+)"/)?.[1].split(' ') ?? []
  return { html, classes }
}

describe('job activity', () => {
  it('explains provisioning without pretending queued work is being processed', async () => {
    const { html, classes } = await render(makeJob('provisioning'))
    expect(html).toContain('Building your temporary compute')
    expect(html).toContain('63 pending')
    expect(html).toContain('queued items wait until workers start')
    expect(html).toContain('2m 00s')
    expect(classes).toContain('animated')
    expect(classes).toContain('starting')
    expect(classes).not.toContain('moving-work')
  })

  it('distinguishes model startup from inference', async () => {
    const { html, classes } = await render(makeJob('pulling-model'))
    expect(html).toContain('Getting the model ready')
    expect(html).toMatch(/class="[^"]*\bloading\b[^"]*"/)
    expect(classes).not.toContain('moving-work')
  })

  it.each(['draft', 'scheduled'] as const)('shows %s jobs as waiting, not running compute', async (status) => {
    const { html, classes } = await render(makeJob(status))
    expect(html).toContain('Not started')
    expect(classes).not.toContain('starting')
    expect(classes).not.toContain('moving-work')
    expect(html).toContain(status === 'draft' ? 'Your batch is ready to launch' : 'Watching for your Spot window')
  })

  it('moves work only when there are in-flight items', async () => {
    const job = makeJob('processing')
    expect((await render(job)).classes).not.toContain('moving-work')
    job.counts = { ...job.counts, pending: 50, inFlight: 3, completed: 8, failed: 2 }
    job.activePods = 3
    const { html, classes } = await render(job)
    expect(classes).toContain('moving-work')
    expect(html).toMatch(/8<\/strong><span[^>]*>outputs saved/)
    expect(html).toContain('10 / 63 settled')
    expect(html).toContain('aria-valuenow="10"')
  })

  it.each([{ updatedAt: now - 15_001 }, { updatedAt: null }, { refreshError: true }])(
    'pauses activity when metrics cannot be treated as live: %j',
    async (options) => {
      const { html, classes } = await render(makeJob('provisioning'), options)
      expect(classes).not.toContain('animated')
      expect(html).toContain('Updates delayed')
    },
  )

  it.each(['completed', 'failed', 'cancelled'] as const)('never animates a %s job', async (status) => {
    const { html, classes } = await render(makeJob(status), { refreshError: true })
    expect(classes).not.toContain('animated')
    expect(classes).not.toContain('moving-work')
    expect(html).toContain('Final snapshot')
    expect(html).not.toContain('in this phase')
  })

  it('shows cancellation and pauses activity rather than continuing inference', async () => {
    const job = makeJob('processing')
    job.cancelRequested = true
    job.counts.inFlight = 2
    const { html, classes } = await render(job)
    expect(html).toContain('Stopping the run and cleaning up')
    expect(classes).not.toContain('animated')
    expect(classes).not.toContain('moving-work')
    expect(html).not.toContain('in this phase')
  })

  it('keeps processing distinct from resource cleanup', async () => {
    const { html, classes } = await render(makeJob('deleting'))
    expect(classes).toContain('cleanup')
    expect(classes).toContain('animated')
    expect(classes).not.toContain('moving-work')
    expect(html).toContain('Saved outputs are retained')
    expect(html).not.toContain('in this phase')
  })

  it('uses the current lifecycle event for phase duration, not total job age', async () => {
    const job = makeJob('processing')
    const event: JobEvent = {
      id: 'event-1', jobId: job.id, phase: 'processing',
      timestamp: new Date(now - 42_000).toISOString(), message: 'Workers started inference',
    }
    const { html } = await render(job, { events: [event] })
    expect(html).toContain('42s')
    expect(html).toContain('Workers started inference')
    expect(html).not.toContain('2m 00s')
  })
})
