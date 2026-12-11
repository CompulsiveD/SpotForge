import { describe, expect, it, vi } from 'vitest'
import { readArbitrageStream } from './progress'
import type { ActivityStep, ArbitrageResult } from '../types'

const step: ActivityStep = { id: 'quota', label: 'Quota check', status: 'running', timestamp: '2026-12-11T21:00:00Z' }
const result: ArbitrageResult = { generatedAt: step.timestamp, architecture: 'amd', taskType: 'embeddings', itemCount: 10, options: [], warnings: [] }
const headers = { 'Content-Type': 'application/x-ndjson' }

describe('discovery progress stream', () => {
  it('delivers live progress before the final result and handles split UTF-8 / record boundaries', async () => {
    let controller!: ReadableStreamDefaultController<Uint8Array>
    const response = new Response(new ReadableStream<Uint8Array>({ start(value) { controller = value } }), { headers })
    const onProgress = vi.fn()
    const pending = readArbitrageStream(response, onProgress)
    const encoder = new TextEncoder()
    const update = { ...step, detail: 'Vérifier quota' }
    const bytes = encoder.encode(`${JSON.stringify({ type: 'progress', step: update })}\n`)
    const split = bytes.indexOf(0xc3) + 1
    controller.enqueue(bytes.slice(0, split))
    controller.enqueue(bytes.slice(split))
    await vi.waitFor(() => expect(onProgress).toHaveBeenCalledWith(update))
    controller.enqueue(encoder.encode(`${JSON.stringify({ type: 'heartbeat' })}\n${JSON.stringify({ type: 'result', result })}`))
    controller.close()
    await expect(pending).resolves.toEqual(result)
  })

  it('treats a disconnected stream as failure, not an empty successful scan', async () => {
    const response = new Response(`${JSON.stringify({ type: 'progress', step })}\n`, { headers })
    await expect(readArbitrageStream(response, vi.fn())).rejects.toThrow('disconnected before results')
  })

  it('surfaces the explicit server failure and rejects invalid progress', async () => {
    await expect(readArbitrageStream(new Response('{"type":"error","message":"Retry discovery"}\n', { headers }), vi.fn())).rejects.toThrow('Retry discovery')
    await expect(readArbitrageStream(new Response('{"type":"progress","step":{"id":"quota"}}\n', { headers }), vi.fn())).rejects.toThrow('Invalid region discovery progress')
  })

  it('supports an older JSON API during rolling deployments', async () => {
    const onProgress = vi.fn()
    await expect(readArbitrageStream(Response.json(result), onProgress)).resolves.toEqual(result)
    expect(onProgress).not.toHaveBeenCalled()
  })

  it('rejects duplicate final results and unexpected response types', async () => {
    const line = `${JSON.stringify({ type: 'result', result })}\n`
    await expect(readArbitrageStream(new Response(line + line, { headers }), vi.fn())).rejects.toThrow('after its final result')
    await expect(readArbitrageStream(new Response('<html>login</html>'), vi.fn())).rejects.toThrow('did not return a progress stream')
  })
})
