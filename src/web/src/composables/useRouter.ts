import { computed, ref } from 'vue'

export type View = 'setup' | 'jobs' | 'job' | 'benchmarks' | 'gallery'

export interface Route {
  view: View
  jobId?: string
  query: Record<string, string>
}

export function parseHash(hash: string): Route {
  const raw = hash.replace(/^#\/?/, '')
  const [pathPart = '', queryPart = ''] = raw.split('?')
  const segs = pathPart.split('/').filter(Boolean)
  const query: Record<string, string> = {}
  new URLSearchParams(queryPart).forEach((v, k) => (query[k] = v))
  const head = segs[0] ?? 'setup'
  if (head === 'jobs' && segs[1]) return { view: 'job', jobId: decodeURIComponent(segs[1]), query }
  if (head === 'jobs') return { view: 'jobs', query }
  if (head === 'benchmarks') return { view: 'benchmarks', query }
  if (head === 'gallery') return { view: 'gallery', query }
  return { view: 'setup', query }
}

export function buildHash(r: { view: View; jobId?: string; query?: Record<string, string> }): string {
  let path = '/setup'
  if (r.view === 'jobs') path = '/jobs'
  else if (r.view === 'job') path = `/jobs/${encodeURIComponent(r.jobId ?? '')}`
  else if (r.view === 'benchmarks') path = '/benchmarks'
  else if (r.view === 'gallery') path = '/gallery'
  const q = new URLSearchParams(r.query ?? {}).toString()
  return `#${path}${q ? `?${q}` : ''}`
}

const route = ref<Route>(parseHash(typeof location !== 'undefined' ? location.hash : ''))

if (typeof window !== 'undefined') {
  window.addEventListener('hashchange', () => {
    route.value = parseHash(location.hash)
  })
}

export function useRouter() {
  return {
    route: computed(() => route.value),
    go(r: { view: View; jobId?: string; query?: Record<string, string> }) {
      location.hash = buildHash(r)
    },
  }
}
