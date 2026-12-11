import type {
  AppConfig,
  ActivityStep,
  ArbitrageRequest,
  ArbitrageResult,
  AuthStatus,
  BatchJob,
  BenchmarkRow,
  CreateJobRequest,
  ItemFilters,
  ItemsPage,
  JobEvent,
  JobMetrics,
  LaunchRequest,
  UnlockResponse,
} from '../types'
import { readArbitrageStream } from './progress'

const BASE = ((import.meta.env.VITE_API_BASE_URL as string | undefined) || '/api').replace(/\/+$/, '')
const TOKEN_KEY = 'spotforge.token'

type UnauthorizedHandler = () => void
let onUnauthorized: UnauthorizedHandler = () => {}

export function setUnauthorizedHandler(fn: UnauthorizedHandler) {
  onUnauthorized = fn
}

export function getToken(): string | null {
  return sessionStorage.getItem(TOKEN_KEY)
}

export function setToken(token: string | null) {
  if (token) sessionStorage.setItem(TOKEN_KEY, token)
  else sessionStorage.removeItem(TOKEN_KEY)
}

export class ApiError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

async function errorMessage(res: Response): Promise<string> {
  try {
    const text = await res.text()
    try {
      const body = JSON.parse(text)
      return body.error?.message ?? body.error ?? body.message ?? text
    } catch {
      return text || res.statusText
    }
  } catch {
    return res.statusText
  }
}

async function rawFetch(path: string, init: RequestInit = {}, auth = true): Promise<Response> {
  const headers = new Headers(init.headers)
  const sentToken = auth ? getToken() : null
  if (sentToken) headers.set('Authorization', `Bearer ${sentToken}`)
  if (init.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json')
  const res = await fetch(`${BASE}${path}`, { ...init, headers })
  // A late 401 from a request sent with an older token must not log out a newer session.
  if (res.status === 401 && auth && getToken() === sentToken) {
    setToken(null)
    onUnauthorized()
  }
  if (!res.ok) throw new ApiError(res.status, String(await errorMessage(res)))
  return res
}

async function json<T>(path: string, init?: RequestInit, auth = true): Promise<T> {
  const res = await rawFetch(path, init, auth)
  return (await res.json()) as T
}

function qs(params: Record<string, string | number | undefined | null>): string {
  const sp = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') sp.set(k, String(v))
  }
  const s = sp.toString()
  return s ? `?${s}` : ''
}

export const api = {
  authStatus: () => json<AuthStatus>('/auth/status', undefined, false),
  unlock: (pin: string) =>
    json<UnlockResponse>('/auth/unlock', { method: 'POST', body: JSON.stringify({ pin }) }, false),

  getConfig: () => json<AppConfig>('/config'),

  createJob: (req: CreateJobRequest, signal?: AbortSignal) =>
    json<BatchJob>('/jobs', { method: 'POST', body: JSON.stringify(req), signal }),
  listJobs: (signal?: AbortSignal) => json<BatchJob[]>('/jobs', { signal }),
  getJob: (id: string) => json<BatchJob>(`/jobs/${id}`),
  deleteJob: async (id: string) => {
    await rawFetch(`/jobs/${id}`, { method: 'DELETE' })
  },
  arbitrage: (req: ArbitrageRequest, signal?: AbortSignal) =>
    json<ArbitrageResult>('/arbitrage', { method: 'POST', body: JSON.stringify(req), signal }),
  arbitrageWithProgress: async (req: ArbitrageRequest, onProgress: (step: ActivityStep) => void, signal?: AbortSignal) =>
    readArbitrageStream(await rawFetch('/arbitrage', {
      method: 'POST', body: JSON.stringify(req), headers: { Accept: 'application/x-ndjson' }, signal,
    }), onProgress),
  launchJob: (id: string, req: LaunchRequest) =>
    json<BatchJob>(`/jobs/${id}/launch`, { method: 'POST', body: JSON.stringify(req) }),
  cancelJob: (id: string) => json<BatchJob>(`/jobs/${id}/cancel`, { method: 'POST' }),
  getEvents: (id: string, signal?: AbortSignal) => json<JobEvent[]>(`/jobs/${id}/events`, { signal }),
  getMetrics: (id: string, signal?: AbortSignal) => json<JobMetrics>(`/jobs/${id}/metrics`, { signal }),

  listItems: (f: ItemFilters, signal?: AbortSignal) =>
    json<ItemsPage>(
      `/items${qs({
        jobId: f.jobId,
        taskType: f.taskType,
        architecture: f.architecture,
        region: f.region,
        modelId: f.modelId,
        status: f.status,
        limit: f.limit,
        continuation: f.continuation,
      })}`,
      { signal },
    ),
  // Authenticated blob fetch; the caller owns (and must revoke) the object URL.
  fetchOutputBlob: async (jobId: string, itemId: string, signal?: AbortSignal): Promise<Blob> => {
    const res = await rawFetch(`/items/${encodeURIComponent(jobId)}/${encodeURIComponent(itemId)}/output`, { signal })
    return res.blob()
  },
  fetchOutputText: async (jobId: string, itemId: string, signal?: AbortSignal): Promise<string> => {
    const res = await rawFetch(`/items/${encodeURIComponent(jobId)}/${encodeURIComponent(itemId)}/output`, { signal })
    return res.text()
  },
  fetchExportBlob: async (jobId: string): Promise<Blob> => {
    const res = await rawFetch(`/jobs/${jobId}/export`)
    return res.blob()
  },

  listBenchmarks: (signal?: AbortSignal) => json<BenchmarkRow[]>('/benchmarks', { signal }),
}

export function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 10_000)
}
