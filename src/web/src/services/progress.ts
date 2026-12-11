import type { ActivityStep, ArbitrageResult, ArbitrageStreamEvent } from '../types'

export async function readArbitrageStream(response: Response, onProgress: (step: ActivityStep) => void): Promise<ArbitrageResult> {
  if (response.headers.get('Content-Type')?.includes('application/json')) return response.json() as Promise<ArbitrageResult>
  if (!response.headers.get('Content-Type')?.includes('application/x-ndjson') || !response.body) {
    throw new Error('Region discovery did not return a progress stream.')
  }
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let result: ArbitrageResult | undefined
  let finished = false
  const consume = (line: string) => {
    if (!line.trim()) return
    if (result) throw new Error('Region discovery sent data after its final result.')
    const event: ArbitrageStreamEvent = JSON.parse(line)
    if (!event || typeof event !== 'object') throw new Error('Invalid region discovery stream record.')
    if (event.type === 'heartbeat') return
    if (event.type === 'progress') {
      const step = event.step
      if (!step || typeof step.id !== 'string' || typeof step.label !== 'string'
        || !['running', 'completed', 'warning', 'failed'].includes(step.status) || typeof step.timestamp !== 'string'
        || (step.detail !== undefined && typeof step.detail !== 'string') || (step.parentId !== undefined && typeof step.parentId !== 'string')) {
        throw new Error('Invalid region discovery progress update.')
      }
      onProgress(step)
    } else if (event.type === 'error') {
      throw new Error(typeof event.message === 'string' ? event.message : 'Region discovery failed.')
    } else if (event.type === 'result' && event.result && Array.isArray(event.result.options) && Array.isArray(event.result.warnings)) {
      result = event.result
    } else throw new Error('Invalid region discovery stream record.')
  }
  try {
    while (true) {
      const { done, value } = await reader.read()
      buffer += decoder.decode(value, { stream: !done })
      if (buffer.length > 1_048_576) throw new Error('Region discovery progress record is too large.')
      let end: number
      while ((end = buffer.indexOf('\n')) >= 0) {
        consume(buffer.slice(0, end))
        buffer = buffer.slice(end + 1)
      }
      if (done) break
    }
    if (buffer.trim()) consume(buffer)
    if (!result) throw new Error('Region discovery disconnected before results arrived. Retry the scan.')
    finished = true
    return result
  } finally {
    try { if (!finished) await reader.cancel() }
    finally { reader.releaseLock() }
  }
}
