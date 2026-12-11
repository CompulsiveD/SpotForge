import { createSSRApp } from 'vue'
import { renderToString } from 'vue/server-renderer'
import { describe, expect, it, vi } from 'vitest'
import { useActivity } from '../composables/useActivity'
import ActivityLog from './ActivityLog.vue'
import ElapsedTime from './ElapsedTime.vue'

describe('expandable activity feedback', () => {
  it('updates steps in place and renders regional details inside their expandable parent', async () => {
    const activity = useActivity()
    activity.begin()
    activity.step('quota', 'Check quota', 'running')
    activity.step('eastus', 'eastus', 'completed', '20 Spot vCPUs remaining', 'quota')
    activity.step('quota', 'Check quota', 'completed', 'One region verified')
    activity.finish()
    expect(activity.state.steps).toHaveLength(2)
    const html = await renderToString(createSSRApp(ActivityLog, { activity: activity.state, title: 'Discovery' }))
    expect(html).toContain('<details')
    expect(html).toContain('<summary')
    expect(html).toContain('1 details')
    expect(html).toContain('20 Spot vCPUs remaining')
    expect(html).toContain('One region verified')
    expect(html).toContain('Finished')
  })

  it('marks unfinished work failed without erasing already completed steps', () => {
    const activity = useActivity()
    activity.begin()
    activity.step('skus', 'Read SKUs', 'completed')
    activity.step('quota', 'Read quota', 'running')
    activity.fail(new Error('Connection interrupted'))
    expect(activity.state.status).toBe('failed')
    expect(activity.state.finishedAt).not.toBeNull()
    expect(activity.state.steps.find(step => step.id === 'skus')?.status).toBe('completed')
    expect(activity.state.steps.find(step => step.id === 'quota')?.status).toBe('failed')
  })

  it('keeps elapsed durations frozen at their recorded end time', async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date('2026-12-11T22:00:00Z'))
      const html = await renderToString(createSSRApp(ElapsedTime, {
        start: '2026-12-11T20:00:00Z', end: '2026-12-11T20:02:42Z', prominent: true,
      }))
      expect(html).toContain('2m 42s')
      expect(html).not.toContain('2h')
    } finally { vi.useRealTimers() }
  })
})
