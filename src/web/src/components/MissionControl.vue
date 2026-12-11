<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue'
import { api, ApiError } from '../services/api'
import { usePolling } from '../composables/usePolling'
import { useRouter } from '../composables/useRouter'
import type { JobEvent, JobMetrics } from '../types'
import { buildTimeline, isTerminal, reachedPhaseFromEvents } from '../utils/timeline'
import {
  archLabel,
  elapsedSeconds,
  formatCurrency,
  formatDateTime,
  formatDurationSeconds,
  formatNumber,
  formatPercent,
  formatPricePerHour,
  formatTime,
  taskLabel,
} from '../utils/format'
import StatusPill from './StatusPill.vue'
import Sparkline from './Sparkline.vue'
import ConfirmDialog from './ConfirmDialog.vue'
import JobActivity from './JobActivity.vue'
import AzureResources from './AzureResources.vue'
import ActivityLog from './ActivityLog.vue'
import type { ActivityState } from '../composables/useActivity'
import { STATUS_LABELS } from '../utils/format'

const props = defineProps<{ jobId: string }>()
const { go } = useRouter()

const metrics = ref<JobMetrics | null>(null)
const events = ref<JobEvent[]>([])
const error = ref('')
const eventsError = ref('')
const metricsUpdatedAt = ref<number | null>(null)
const confirmCancel = ref(false)
const cancelling = ref(false)
const now = ref(Date.now())

const job = computed(() => metrics.value?.job ?? null)
const terminal = computed(() => (job.value ? isTerminal(job.value.status) : false))

const timeline = computed(() =>
  job.value ? buildTimeline(job.value.status, reachedPhaseFromEvents(events.value)) : [],
)

const ctrl = new AbortController()
let permanentFailure = false

function isPermanent(e: unknown): boolean {
  return e instanceof ApiError && e.status >= 400 && e.status < 500 && ![401, 408, 429].includes(e.status)
}

async function loadMetrics(): Promise<boolean> {
  try {
    metrics.value = await api.getMetrics(props.jobId, ctrl.signal)
    metricsUpdatedAt.value = Date.now()
    error.value = ''
    return !isTerminal(metrics.value.job.status)
  } catch (e) {
    if (ctrl.signal.aborted) return false
    error.value = e instanceof Error ? e.message : String(e)
    if (isPermanent(e)) {
      permanentFailure = true
      return false
    }
    return true
  }
}

async function loadEvents(): Promise<boolean> {
  // Terminal status seen before this fetch means the fetch below is the final one.
  const wasTerminal = terminal.value
  try {
    events.value = await api.getEvents(props.jobId, ctrl.signal)
    eventsError.value = ''
  } catch (e) {
    if (ctrl.signal.aborted) return false
    eventsError.value = e instanceof Error ? e.message : String(e)
    if (isPermanent(e)) return false
  }
  return !wasTerminal && !permanentFailure
}

const metricsPoll = usePolling({ intervalMs: 3000, tick: loadMetrics })
usePolling({ intervalMs: 5000, tick: loadEvents })

const clock = setInterval(() => (now.value = Date.now()), 1000)
onBeforeUnmount(() => {
  clearInterval(clock)
  ctrl.abort()
})

const counts = computed(() => job.value?.counts)
const done = computed(() => (counts.value ? counts.value.completed + counts.value.failed : 0))
const progressPct = computed(() => (counts.value?.total ? (done.value / counts.value.total) * 100 : 0))

const elapsed = computed(() => {
  const j = job.value
  if (!j) return null
  const start = j.launchedAt ?? j.createdAt
  return elapsedSeconds(start, terminal.value ? j.completedAt : undefined, now.value)
})
const ttlLeft = computed(() => {
  const j = job.value
  if (!j?.expiresAt || terminal.value) return null
  return Math.max(0, (Date.parse(j.expiresAt) - now.value) / 1000)
})

const totalSpend = computed(() => (job.value ? job.value.costs.spotCost + job.value.costs.systemPoolCost : 0))
const costPer100 = computed(() => {
  const c = counts.value?.completed ?? 0
  return c > 0 ? (totalSpend.value / c) * 100 : null
})
const saved = computed(() => (job.value ? Math.max(0, job.value.costs.paygEquivalentCost - totalSpend.value) : 0))

const series = computed(() => metrics.value?.series ?? [])
const spCompleted = computed(() => series.value.map((p) => p.completed))
const spThroughput = computed(() => series.value.map((p) => p.throughputPerMin))
const spCost = computed(() => series.value.map((p) => p.spotCost))

const canCancel = computed(() => !!job.value && !terminal.value && job.value.status !== 'deleting' && !job.value.cancelRequested)
const sched = computed(() => job.value?.compute.schedule)
const lifecycleActivity = computed<ActivityState>(() => {
  const steps: ActivityState['steps'] = []
  let parentId: string | undefined
  for (const event of events.value) {
    const detailEvent = ['info', 'error', 'eviction'].includes(event.phase)
    if (!detailEvent) parentId = event.id
    steps.push({
      id: event.id, parentId: detailEvent ? parentId : undefined,
      label: detailEvent ? event.phase === 'eviction' ? 'Spot eviction' : event.phase === 'error' ? 'Error' : 'Update'
        : event.phase === 'quota-checked' ? 'Quota checked' : STATUS_LABELS[event.phase as keyof typeof STATUS_LABELS],
      detail: event.message, timestamp: event.timestamp,
      status: event.phase === 'error' || event.phase === 'failed' ? 'failed' : event.phase === 'eviction' ? 'warning' : 'completed',
    })
  }
  const current = [...steps].reverse().find(step => !step.parentId)
  if (current && !terminal.value && current.status === 'completed'
    && events.value.find(event => event.id === current.id)?.phase === job.value?.status) current.status = 'running'
  if (current && job.value && metrics.value) {
    const timestamp = new Date(metricsUpdatedAt.value ?? Date.now()).toISOString()
    steps.push({
      id: 'observed-capacity', parentId: current.id, label: 'Latest observed compute capacity',
      status: 'completed', timestamp,
      detail: `${job.value.activeNodes} Spot nodes; ${job.value.activePods} worker pods. ${metrics.value.nodes.filter(node => node.ready).length} of ${metrics.value.nodes.length} reported nodes ready. Cluster state: ${job.value.cluster?.status ?? 'not recorded'}.`,
    }, {
      id: 'observed-work', parentId: current.id, label: 'Latest observed work item state',
      status: job.value.counts.failed ? 'warning' : 'completed', timestamp,
      detail: `${job.value.counts.pending} pending; ${job.value.counts.inFlight} in flight; ${job.value.counts.completed} completed; ${job.value.counts.failed} failed; ${job.value.counts.retried} retried. Queue: ${metrics.value.queue.visible} visible, ${metrics.value.queue.poison} poison.`,
    })
    if (job.value.status === 'pulling-model') steps.push({
      id: 'model-observation', parentId: current.id, label: 'Model startup visibility',
      status: 'completed', timestamp,
      detail: `Configured model: ${job.value.modelId}. Worker startup is observed through job status and item records; per-file model download progress is not reported.`,
    })
  }
  return {
    status: !job.value ? 'idle' : terminal.value ? job.value.status === 'failed' ? 'failed' : 'completed' : 'running',
    startedAt: job.value ? Date.parse(job.value.launchedAt ?? job.value.createdAt) : null,
    finishedAt: job.value?.completedAt ? Date.parse(job.value.completedAt) : null,
    steps,
  }
})

async function doCancel() {
  confirmCancel.value = false
  cancelling.value = true
  try {
    const j = await api.cancelJob(props.jobId)
    if (metrics.value) metrics.value = { ...metrics.value, job: j }
    metricsPoll.start()
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    cancelling.value = false
  }
}

function toneFor(phase: string): string {
  return phase === 'error' ? 'bad' : phase === 'eviction' ? 'warn' : phase === 'quota-checked' ? 'good' : ''
}
</script>

<template>
  <div class="mc theme-mc">
    <div class="wrap">
      <header class="top">
        <div>
          <button class="back" @click="go({ view: 'jobs' })">← Jobs</button>
          <h1 v-if="job">{{ job.name }}</h1>
          <h1 v-else>Mission Control</h1>
          <p v-if="job" class="sub">
            {{ taskLabel(job.taskType) }} · <span class="mono">{{ job.modelId }}</span> · {{ archLabel(job.compute.architecture) }}
            <template v-if="job.selection"> · {{ job.selection.region }} · <span class="mono">{{ job.selection.vmSize }}</span></template>
            <template v-if="job.cluster?.nap"> · NAP</template>
          </p>
        </div>
        <div class="actions">
          <AzureResources v-if="job" :job="job" />
          <StatusPill v-if="job" :status="job.status" />
          <button class="btn small" @click="go({ view: 'gallery', query: { jobId: jobId } })">Outputs</button>
          <button v-if="canCancel" class="btn small danger" :disabled="cancelling" @click="confirmCancel = true">Cancel run</button>
          <span v-else-if="job?.cancelRequested && !terminal" class="pill warn">Cancelling…</span>
        </div>
      </header>

      <p v-if="error" class="banner error">{{ error }}</p>
      <p v-if="eventsError" class="banner error">Lifecycle events could not be refreshed: {{ eventsError }}</p>
      <p v-if="job?.error" class="banner error">{{ job.error }}</p>

      <div v-if="!job && !error" class="empty"><span class="spinner" /> Connecting…</div>

      <template v-if="job">
        <JobActivity
          v-if="metrics"
          :metrics="metrics"
          :events="events"
          :now="now"
          :updated-at="metricsUpdatedAt"
          :refresh-error="!!error"
        />
        <section class="panel">
          <div class="tl-head">
            <h2>Lifecycle</h2>
            <span v-if="job.status === 'scheduled'" class="pill warn">Waiting for Spot window</span>
          </div>
          <ol class="timeline">
            <li v-for="p in timeline" :key="p.key" :class="p.state">
              <span class="node" />
              <span class="name">{{ p.label }}</span>
            </li>
          </ol>
          <p v-if="job.status === 'scheduled' && sched" class="hint sched">
            Launches when Spot ≤ {{ formatPricePerHour(sched.targetMaxPricePerHour) }} and placement ≥
            {{ sched.minPlacementScore ?? 'any' }}<template v-if="sched.deadline">; latest start {{ formatDateTime(sched.deadline) }}</template>.
          </p>
        </section>

        <section class="grid counters">
          <div class="stat"><span class="k">Pending</span><strong>{{ counts?.pending }}</strong></div>
          <div class="stat"><span class="k">In flight</span><strong class="acc">{{ counts?.inFlight }}</strong></div>
          <div class="stat"><span class="k">Completed</span><strong class="ok">{{ counts?.completed }}</strong></div>
          <div class="stat"><span class="k">Failed</span><strong :class="{ bad: (counts?.failed ?? 0) > 0 }">{{ counts?.failed }}</strong></div>
          <div class="stat"><span class="k">Retried</span><strong :class="{ warn: (counts?.retried ?? 0) > 0 }">{{ counts?.retried }}</strong></div>
        </section>
        <ActivityLog :activity="lifecycleActivity" title="Lifecycle · expandable activity log" />

        <section class="panel">
          <div class="prog-head">
            <span>{{ done }} / {{ counts?.total }} items settled</span>
            <span class="mono">{{ progressPct.toFixed(0) }}%</span>
          </div>
          <div class="bar" role="progressbar" aria-label="Batch items settled" :aria-valuenow="progressPct" aria-valuemin="0" aria-valuemax="100">
            <span class="fill" :style="{ width: progressPct + '%' }" />
          </div>
          <p class="hint">
            Queue: {{ metrics?.queue.visible ?? 0 }} visible · {{ metrics?.queue.poison ?? 0 }} poison
            <template v-if="elapsed != null"> · elapsed {{ formatDurationSeconds(elapsed) }}</template>
            <template v-if="ttlLeft != null"> · max-TTL in {{ formatDurationSeconds(ttlLeft) }}</template>
          </p>
        </section>

        <section class="grid kpis">
          <div class="stat"><span class="k">Throughput</span><strong>{{ formatNumber(job.throughputPerMin, 1) }}</strong><span class="u">items/min</span><Sparkline :values="spThroughput" :width="120" :height="28" label="Throughput trend" /></div>
          <div class="stat"><span class="k">Latency</span><strong>{{ formatNumber(job.avgSecondsPerItem, 1) }}</strong><span class="u">sec/item</span></div>
          <div class="stat"><span class="k">Spot nodes</span><strong>{{ job.activeNodes }}</strong><span class="u">{{ job.activePods }} pods</span></div>
          <div class="stat"><span class="k">Evictions</span><strong :class="{ warn: job.evictions > 0 }">{{ job.evictions }}</strong><span class="u">Spot reclaimed</span></div>
        </section>

        <section class="grid costs">
          <div class="stat big">
            <span class="k">Spot spend (live)</span>
            <strong class="tick">{{ formatCurrency(totalSpend, 4) }}</strong>
            <span class="u">workers {{ formatCurrency(job.costs.spotCost, 4) }} + system {{ formatCurrency(job.costs.systemPoolCost, 4) }}</span>
            <Sparkline :values="spCost" :width="200" :height="30" label="Spend trend" />
          </div>
          <div class="stat big">
            <span class="k">Pay-as-you-go equivalent</span>
            <strong>{{ formatCurrency(job.costs.paygEquivalentCost, 4) }}</strong>
            <span class="u">{{ formatNumber(job.costs.nodeHours, 2) }} node-hours</span>
          </div>
          <div class="stat big">
            <span class="k">Saved</span>
            <strong class="ok">{{ formatCurrency(saved, 4) }}</strong>
            <span class="u">{{ formatPercent(job.costs.savingsPct) }} vs PAYG</span>
          </div>
          <div class="stat big">
            <span class="k">$ / 100 items</span>
            <strong>{{ costPer100 == null ? '—' : formatCurrency(costPer100, 3) }}</strong>
            <Sparkline :values="spCompleted" :width="200" :height="30" label="Completed items" />
          </div>
        </section>

        <div class="cols">
          <section class="panel">
            <h2>Nodes</h2>
            <div v-if="!metrics?.nodes.length" class="hint pad">No nodes yet.</div>
            <div v-else class="table-wrap">
              <table class="data">
                <thead><tr><th>Name</th><th>SKU</th><th>Arch</th><th>Priority</th><th>Ready</th></tr></thead>
                <tbody>
                  <tr v-for="n in metrics.nodes" :key="n.name">
                    <td class="mono">{{ n.name }}</td>
                    <td class="mono">{{ n.vmSize }}</td>
                    <td>{{ n.arch }}</td>
                    <td><span class="pill" :class="n.priority.toLowerCase() === 'spot' ? '' : 'muted'">{{ n.priority }}</span></td>
                    <td><span class="pill" :class="n.ready ? 'good' : 'warn'">{{ n.ready ? 'Ready' : 'Not ready' }}</span></td>
                  </tr>
                </tbody>
              </table>
            </div>
          </section>

          <section class="panel">
            <h2>Events</h2>
            <ul class="events">
              <li v-for="e in [...events].reverse()" :key="e.id">
                <span class="t mono">{{ formatTime(e.timestamp) }}</span>
                <span class="pill" :class="toneFor(e.phase)">{{ e.phase }}</span>
                <span class="m">{{ e.message }}</span>
              </li>
              <li v-if="!events.length" class="hint">No events yet.</li>
            </ul>
          </section>
        </div>
      </template>
    </div>

    <ConfirmDialog
      v-if="confirmCancel"
      title="Cancel this run?"
      message="Workers stop and the AKS cluster is torn down. Completed outputs are kept; unfinished items stay unprocessed."
      confirm-label="Cancel run"
      danger
      @confirm="doCancel"
      @cancel="confirmCancel = false"
    />
  </div>
</template>

<style scoped>
.mc {
  min-height: calc(100vh - var(--nav-height));
}
.wrap {
  max-width: 1280px;
  margin: 0 auto;
  padding: var(--space-lg);
  display: flex;
  flex-direction: column;
  gap: var(--space-md);
}
.top {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: var(--space-md);
  flex-wrap: wrap;
}
.top h1 {
  font-size: var(--text-xl);
}
.sub {
  color: var(--color-text-secondary);
  font-size: var(--text-sm);
  margin-top: 2px;
}
.back {
  background: none;
  border: 0;
  color: var(--color-text-secondary);
  cursor: pointer;
  padding: 0;
  font-size: var(--text-xs);
  margin-bottom: 4px;
}
.actions {
  display: flex;
  align-items: center;
  gap: var(--space-sm);
  flex-wrap: wrap;
  max-width: 100%;
}
.panel {
  background: var(--color-surface);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  padding: var(--space-md);
}
.panel h2 {
  font-size: var(--text-sm);
  text-transform: uppercase;
  letter-spacing: 0.06em;
  color: var(--color-text-secondary);
  margin-bottom: var(--space-sm);
}
.tl-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
}
.timeline {
  list-style: none;
  display: grid;
  grid-template-columns: repeat(6, 1fr);
  margin: var(--space-sm) 0 0;
  padding: 0;
}
.timeline li {
  position: relative;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  font-size: var(--text-xs);
  color: var(--color-text-tertiary);
  text-align: center;
}
.timeline li::before {
  content: '';
  position: absolute;
  top: 7px;
  left: -50%;
  width: 100%;
  height: 2px;
  background: var(--color-border);
}
.timeline li:first-child::before {
  display: none;
}
.timeline li.done::before,
.timeline li.active::before {
  background: var(--color-accent);
}
.node {
  position: relative;
  z-index: 1;
  width: 16px;
  height: 16px;
  border-radius: 50%;
  background: var(--color-surface);
  border: 2px solid var(--color-border);
}
.done .node {
  background: var(--color-accent);
  border-color: var(--color-accent);
}
.active .node {
  border-color: var(--color-accent);
  box-shadow: 0 0 0 4px var(--color-accent-light);
  animation: pulse 1.4s ease-in-out infinite;
}
.done .name {
  color: var(--color-text-secondary);
}
.active .name {
  color: var(--color-accent);
  font-weight: 600;
}
@keyframes pulse {
  50% {
    box-shadow: 0 0 0 7px transparent;
  }
}
.sched {
  margin-top: var(--space-md);
}
.grid {
  display: grid;
  gap: var(--space-sm);
}
.counters {
  grid-template-columns: repeat(5, 1fr);
}
.kpis {
  grid-template-columns: repeat(4, 1fr);
}
.costs {
  grid-template-columns: repeat(4, 1fr);
}
.stat {
  background: var(--color-surface);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  padding: var(--space-md);
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.stat .k {
  font-size: var(--text-xs);
  text-transform: uppercase;
  letter-spacing: 0.06em;
  color: var(--color-text-secondary);
}
.stat strong {
  font-size: var(--text-2xl);
  font-variant-numeric: tabular-nums;
  line-height: 1.2;
}
.stat.big strong {
  font-size: var(--text-xl);
}
.stat .u {
  font-size: var(--text-xs);
  color: var(--color-text-tertiary);
}
.acc {
  color: var(--color-accent);
}
.ok {
  color: var(--color-success);
}
.bad {
  color: var(--color-danger);
}
.warn {
  color: var(--color-warn);
}
.tick {
  font-family: var(--font-mono);
}
.prog-head {
  display: flex;
  justify-content: space-between;
  font-size: var(--text-sm);
  margin-bottom: 6px;
}
.bar {
  height: 8px;
  background: var(--color-border-light);
  border-radius: 999px;
  overflow: hidden;
}
.fill {
  display: block;
  height: 100%;
  background: linear-gradient(90deg, var(--color-accent), var(--color-success));
  transition: width 0.6s ease;
}
.cols {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--space-md);
}
.events {
  list-style: none;
  margin: 0;
  padding: 0;
  max-height: 320px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 6px;
  font-size: var(--text-sm);
}
.events li {
  display: flex;
  gap: 8px;
  align-items: baseline;
}
.events .t {
  color: var(--color-text-tertiary);
  font-size: var(--text-xs);
}
.events .m {
  color: var(--color-text);
  min-width: 0;
  overflow-wrap: anywhere;
}
.pad {
  padding: var(--space-sm) 0;
}
@media (max-width: 900px) {
  .counters {
    grid-template-columns: repeat(3, 1fr);
  }
  .kpis,
  .costs {
    grid-template-columns: repeat(2, 1fr);
  }
  .cols {
    grid-template-columns: minmax(0, 1fr);
  }
}
@media (max-width: 600px) {
  .timeline {
    grid-template-columns: 1fr;
    gap: 10px;
  }
  .timeline li {
    flex-direction: row;
  }
  .timeline li::before {
    display: none;
  }
}
@media (prefers-reduced-motion: reduce) {
  .active .node { animation: none; }
  .fill { transition: none; }
}
</style>
