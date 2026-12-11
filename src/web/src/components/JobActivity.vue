<script setup lang="ts">
import { computed } from 'vue'
import type { JobEvent, JobMetrics, JobStatus } from '../types'
import { formatDurationSeconds, formatTime } from '../utils/format'
import { isTerminal } from '../utils/timeline'
import { useSession } from '../composables/useSession'
import { clusterResourceId } from '../utils/portal'
import ResourceLink from './ResourceLink.vue'
import ElapsedTime from './ElapsedTime.vue'

const props = defineProps<{
  metrics: JobMetrics
  events: JobEvent[]
  now: number
  updatedAt: number | null
  refreshError: boolean
}>()

const job = computed(() => props.metrics.job)
const { config } = useSession()
const resources = computed(() => config.value?.portalResources)
const clusterId = computed(() => clusterResourceId(job.value, resources.value))
const terminal = computed(() => isTerminal(job.value.status))
const stale = computed(() => props.refreshError || props.updatedAt == null || props.now - props.updatedAt > 15_000)
const animated = computed(() => !terminal.value && !job.value.cancelRequested && !stale.value)
const stage = computed(() => job.value.status)
const working = computed(() => stage.value === 'processing' || stage.value === 'draining')
const movingWork = computed(() => animated.value && working.value && job.value.counts.inFlight > 0)
const starting = computed(() => ['provisioning', 'pulling-model'].includes(stage.value))
const settled = computed(() => job.value.counts.completed + job.value.counts.failed)
const progress = computed(() => job.value.counts.total ? Math.min(100, settled.value / job.value.counts.total * 100) : 0)

const descriptions: Record<JobStatus, { title: string; detail: string; next: string }> = {
  initializing: {
    title: 'Preparing your batch',
    detail: 'The control plane is creating work items and adding them to the job queue.',
    next: 'Once all items are queued, the batch is ready to launch.',
  },
  draft: {
    title: 'Your batch is ready to launch',
    detail: 'Work items are queued. No compute has been started for this batch.',
    next: 'Launch the batch to validate capacity and create an AKS cluster.',
  },
  scheduled: {
    title: 'Watching for your Spot window',
    detail: 'The scheduler is waiting for your price and placement targets. No compute is running yet.',
    next: 'Revalidate quota and pricing, then provision AKS when the launch conditions are met.',
  },
  provisioning: {
    title: 'Building your temporary compute',
    detail: 'Azure is provisioning AKS, Spot capacity and the worker deployment. This can take several minutes; queued items wait until workers start.',
    next: 'Start workers and load the Hugging Face model.',
  },
  'pulling-model': {
    title: 'Getting the model ready',
    detail: 'The worker deployment is in place. Workers are starting and loading the model before inference begins.',
    next: 'Workers pick up queued items as they become ready.',
  },
  processing: {
    title: 'Turning queued work into outputs',
    detail: 'Workers claim queue messages, run model inference and save successful outputs to Blob Storage.',
    next: 'Finish the remaining items, then release the temporary compute.',
  },
  draining: {
    title: 'Waiting for the final work to settle',
    detail: 'The queue has drained. Work already claimed by workers must finish or fail before cleanup can begin.',
    next: 'Delete the AKS cluster once every item is settled.',
  },
  deleting: {
    title: 'Releasing temporary resources',
    detail: 'The control plane is cleaning up the AKS cluster, worker identity federation and job queues. Saved outputs are retained.',
    next: 'Confirm cleanup and record the final job status.',
  },
  completed: {
    title: 'Batch finished. Compute released.',
    detail: 'The run has ended and temporary resources have been cleaned up. Successful outputs remain available.',
    next: 'Explore saved outputs and their provenance in Outputs.',
  },
  failed: {
    title: 'The run ended with a failure',
    detail: 'The job is no longer running. Check the error and lifecycle events for the cause; any successful outputs are retained.',
    next: 'Review the events below and inspect any saved outputs.',
  },
  cancelled: {
    title: 'Run cancelled',
    detail: 'Temporary resources have been cleaned up. Completed outputs are kept; unfinished items were not processed.',
    next: 'Inspect the outputs saved before cancellation.',
  },
}

const description = computed(() => job.value.cancelRequested && !terminal.value ? {
  title: 'Stopping the run and cleaning up',
  detail: 'Cancellation was requested. The control plane will stop workers and remove temporary resources; saved outputs are kept.',
  next: 'Wait for cleanup to finish and the final cancellation status.',
} : descriptions[stage.value])

const phaseSince = computed(() => {
  if (job.value.cancelRequested && !terminal.value) return null
  const event = [...props.events].reverse().find((event) => event.phase === stage.value)
  const timestamp = event?.timestamp
    ?? (stage.value === 'provisioning' ? job.value.launchedAt : undefined)
    ?? (stage.value === 'initializing' ? job.value.createdAt : undefined)
  if (!timestamp || terminal.value) return null
  const since = Date.parse(timestamp)
  return Number.isFinite(since) ? Math.max(0, (props.now - since) / 1000) : null
})

const latestEvent = computed(() => props.events.at(-1))
const computeLabel = computed(() => {
  if (terminal.value) return 'Released'
  if (job.value.cancelRequested || stage.value === 'deleting') return 'Cleaning up'
  if (stage.value === 'provisioning') return 'Provisioning'
  if (stage.value === 'pulling-model') return 'Starting workers'
  if (working.value) return 'Running'
  return 'Not started'
})
const controlLabel = computed(() => {
  if (terminal.value) return 'Run closed'
  if (job.value.cancelRequested || stage.value === 'deleting') return 'Cleaning up'
  if (stage.value === 'scheduled') return 'Watching Spot signals'
  if (stage.value === 'initializing') return 'Enqueuing work'
  if (stage.value === 'draft') return 'Awaiting launch'
  return 'Reconciling job state'
})
const workerSlots = computed(() => Math.min(8, Math.max(3, job.value.activePods)))
</script>

<template>
  <section class="activity" :class="{ animated, 'moving-work': movingWork, starting, working, cleanup: stage === 'deleting' || job.cancelRequested }" aria-label="Job activity">
    <header class="activity-head">
      <div class="eyebrow">Live architecture <span class="divider">/</span> Job activity</div>
      <span class="freshness" :class="{ stale: stale && !terminal }">
        <span class="signal" aria-hidden="true" />
        <template v-if="terminal">Final snapshot</template>
        <template v-else-if="stale">Updates delayed · animation paused</template>
        <template v-else>Live · refreshed {{ formatDurationSeconds(Math.max(0, (now - (updatedAt ?? now)) / 1000)) }} ago</template>
      </span>
    </header>

    <div class="summary">
      <div>
        <h2 aria-live="polite">{{ description.title }}</h2>
        <p>{{ description.detail }}</p>
      </div>
      <div class="clocks">
        <ElapsedTime :start="job.launchedAt ?? job.createdAt" :end="terminal ? job.completedAt : undefined" :running="!terminal" :label="job.launchedAt ? 'Total run elapsed' : 'Since created'" prominent />
        <div v-if="phaseSince != null" class="phase-clock">
          <strong>{{ formatDurationSeconds(phaseSince) }}</strong>
          <span>in this phase</span>
        </div>
      </div>
    </div>

    <div class="architecture">
      <article class="lane control" :class="{ engaged: animated }">
        <div class="lane-label"><span>01</span> Control plane</div>
        <div class="service-heading">
          <span class="service-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="6" rx="2" /><rect x="3" y="14" width="18" height="6" rx="2" /><path d="M7 7h.01M7 17h.01M12 10v4" /></svg>
          </span>
          <div><h3><ResourceLink :resource-id="resources?.controlResourceGroup">Orchestrator</ResourceLink></h3><span>{{ controlLabel }}</span></div>
        </div>
        <div class="signals"><span>Quota</span><span>Spot score</span><span>Price</span></div>
        <div class="queue">
          <div class="queue-head"><h4>Job queue</h4><span>{{ job.counts.pending }} pending</span></div>
          <div class="queue-items" aria-hidden="true">
            <i v-for="i in 12" :key="i" :class="{ filled: i <= Math.ceil(job.counts.pending / Math.max(1, job.counts.total) * 12) }" :style="{ '--i': i }" />
          </div>
          <p>{{ job.counts.inFlight }} in flight <span>·</span> {{ job.counts.retried }} retried</p>
        </div>
        <p class="state-store"><ResourceLink :resource-id="resources?.cosmosAccount">Cosmos DB</ResourceLink> <span>· job state + provenance</span></p>
      </article>

      <div class="connector inbound" aria-hidden="true"><span /><i /><small>{{ starting ? 'provision' : stage === 'deleting' || job.cancelRequested ? 'release' : 'dispatch' }}</small></div>

      <article class="lane compute" :class="{ engaged: animated && (starting || working || stage === 'deleting') }">
        <div class="lane-label"><span>02</span> Ephemeral compute <b>{{ computeLabel }}</b></div>
        <div class="service-heading">
          <span class="service-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24"><path d="m12 2 9 5v10l-9 5-9-5V7Zm0 10 9-5M12 12 3 7m9 5v10M7.5 4.5l9 5v5" /></svg>
          </span>
          <div><h3><ResourceLink :resource-id="clusterId">AKS Spot cluster</ResourceLink></h3><span>{{ job.selection?.region ?? job.cluster?.region ?? 'Region not selected' }}</span></div>
        </div>
        <div class="model" :class="{ loading: stage === 'pulling-model' }">
          <span class="model-indicator" aria-hidden="true" />
          <div><span class="model-label">Hugging Face model</span><strong :title="job.modelId">{{ job.modelId }}</strong></div>
          <span v-if="stage === 'pulling-model'" class="model-state">Loading</span>
        </div>
        <div class="workers" aria-hidden="true">
          <div v-for="i in workerSlots" :key="i" class="worker" :class="{ online: i <= job.activePods }" :style="{ '--i': i }">
            <svg viewBox="0 0 24 24"><rect x="6" y="6" width="12" height="12" rx="2" /><path d="M9 2v4m6-4v4M9 18v4m6-4v4M2 9h4m-4 6h4m12-6h4m-4 6h4" /></svg>
            <span />
          </div>
        </div>
        <div class="compute-stats"><span><strong>{{ job.activeNodes }}</strong> Spot nodes</span><span><strong>{{ job.activePods }}</strong> worker pods</span></div>
        <p class="capacity-note">{{ starting ? 'Waiting for workers to begin inference' : working ? `${job.counts.inFlight} items currently in flight` : 'Temporary capacity · automatic teardown' }}</p>
      </article>

      <div class="connector outbound" aria-hidden="true"><span /><i /><small>save</small></div>

      <article class="lane outputs" :class="{ engaged: movingWork }">
        <div class="lane-label"><span>03</span> Durable outputs</div>
        <div class="service-heading">
          <span class="service-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24"><ellipse cx="12" cy="5" rx="8" ry="3" /><path d="M4 5v14c0 4 16 4 16 0V5M4 12c0 4 16 4 16 0" /></svg>
          </span>
          <div><h3><ResourceLink :resource-id="resources?.storageAccount">Blob Storage</ResourceLink></h3><span>Successful artifacts</span></div>
        </div>
        <div class="output-count"><strong>{{ job.counts.completed }}</strong><span>outputs saved</span></div>
        <div class="settled-track" role="progressbar" aria-label="Items settled" :aria-valuenow="settled" :aria-valuemin="0" :aria-valuemax="job.counts.total" :aria-valuetext="`${settled} of ${job.counts.total} items settled, ${job.counts.failed} failed`">
          <span :style="{ width: progress + '%' }" />
        </div>
        <p class="output-detail">{{ settled }} / {{ job.counts.total }} settled <span v-if="job.counts.failed">· {{ job.counts.failed }} failed</span></p>
        <p class="retention"><span aria-hidden="true">&#10003;</span> Saved outputs survive cluster teardown</p>
      </article>
    </div>

    <footer>
      <p class="next"><span>{{ terminal ? 'Review' : 'Up next' }}</span>{{ description.next }}</p>
      <div v-if="latestEvent" class="latest-event"><span class="event-dot" aria-hidden="true" /><time :datetime="latestEvent.timestamp">{{ formatTime(latestEvent.timestamp) }}</time><span>{{ latestEvent.message }}</span></div>
      <p class="animation-note">Phase animation illustrates activity, not measured transfer or download progress.</p>
    </footer>
  </section>
</template>

<style scoped>
.activity {
  --flow-color: #69d6c9;
  border: 1px solid var(--color-accent-border);
  border-radius: var(--radius-lg);
  padding: 22px;
  background: radial-gradient(ellipse at 50% 30%, #4fc3b80a, transparent 70%), var(--color-surface);
  overflow: hidden;
}
.activity-head, .service-heading, .lane-label, .queue-head, .compute-stats, .freshness { display: flex; align-items: center; }
.activity-head { justify-content: space-between; gap: 12px; flex-wrap: wrap; }
.eyebrow, .lane-label, .model-label { font-size: 10px; text-transform: uppercase; letter-spacing: 0.1em; color: var(--color-text-secondary); }
.divider { color: var(--color-accent); margin: 0 8px; }
.freshness { gap: 7px; color: var(--color-text-secondary); font-size: var(--text-xs); }
.signal, .event-dot { width: 6px; height: 6px; border-radius: 50%; background: var(--color-text-secondary); flex-shrink: 0; }
.animated .signal { background: var(--flow-color); box-shadow: 0 0 9px #69d6c980; }
.freshness.stale { color: #e4b85e; }
.freshness.stale .signal { background: #e4b85e; }
.summary { display: flex; justify-content: space-between; gap: 24px; margin: 16px 0 24px; }
.clocks { display: flex; align-items: center; gap: 18px; flex-shrink: 0; }
.summary h2 { font-size: 23px; line-height: 1.3; }
.summary p { color: var(--color-text-secondary); font-size: var(--text-sm); max-width: 760px; margin-top: 7px; }
.phase-clock { display: flex; flex-direction: column; text-align: right; white-space: nowrap; padding-top: 2px; }
.phase-clock strong { font-family: var(--font-mono); color: var(--flow-color); font-size: 21px; font-weight: 500; font-variant-numeric: tabular-nums; }
.phase-clock span { font-size: var(--text-xs); color: var(--color-text-secondary); }
.architecture { display: grid; grid-template-columns: minmax(0, 1fr) 44px minmax(0, 1.35fr) 44px minmax(0, 1fr); align-items: stretch; }
.lane { min-width: 0; border: 1px solid var(--color-border); background: var(--color-bg); border-radius: 12px; padding: 16px; transition: border-color 0.4s, box-shadow 0.4s; }
.lane.engaged { border-color: var(--color-accent-border); }
.compute { background: linear-gradient(145deg, #4fc3b809, transparent), var(--color-bg); }
.animated .compute.engaged { animation: cluster-glow 3s ease-in-out infinite; }
.lane-label { gap: 7px; min-height: 22px; flex-wrap: wrap; }
.lane-label > span { color: var(--color-text-secondary); font-family: var(--font-mono); opacity: 0.75; }
.lane-label b { margin-left: auto; font-size: 9px; font-weight: 500; letter-spacing: 0; text-transform: none; padding: 2px 6px; border-radius: 20px; background: var(--color-accent-light); color: var(--flow-color); }
.service-heading { gap: 10px; margin: 15px 0; }
.service-heading > div { min-width: 0; }
.service-heading h3 { font-size: var(--text-base); }
.service-heading span:not(.service-icon) { font-size: var(--text-xs); color: var(--color-text-secondary); overflow-wrap: anywhere; }
.service-icon { display: grid; place-items: center; width: 36px; height: 40px; flex-shrink: 0; border: 1px solid var(--color-accent-border); border-radius: 9px; color: var(--flow-color); background: var(--color-accent-light); }
svg { width: 23px; height: 23px; fill: none; stroke: currentColor; stroke-width: 1.4; stroke-linecap: round; stroke-linejoin: round; }
.signals { display: flex; gap: 5px; flex-wrap: wrap; margin-bottom: 20px; }
.signals span { font-size: 10px; padding: 3px 7px; border: 1px solid var(--color-border); border-radius: 5px; color: var(--color-text-secondary); }
.queue { border-top: 1px solid var(--color-border); padding-top: 12px; }
.queue-head { gap: 8px; justify-content: space-between; flex-wrap: wrap; }
.queue-head h4 { font-size: var(--text-xs); }
.queue-head > span, .queue p { font-size: var(--text-xs); color: var(--color-text-secondary); }
.queue-items { display: flex; gap: 4px; margin: 12px 0; height: 22px; }
.queue-items i { flex: 1; background: var(--color-border-light); border: 1px solid var(--color-border); border-radius: 3px; }
.queue-items i.filled { background: #69d6c929; border-color: #69d6c956; }
.moving-work .queue-items i.filled { animation: queue-shimmer 2.4s ease-in-out infinite; animation-delay: calc(var(--i) * 90ms); }
.queue p > span { margin: 0 4px; }
.state-store { margin-top: 14px; font-size: 10px; color: var(--color-text-secondary); }
.state-store > span { opacity: 0.8; }
.connector { position: relative; display: flex; align-items: center; color: var(--flow-color); }
.connector > span { width: 100%; height: 1px; background: var(--color-border); }
.connector > span::after { content: ''; position: absolute; right: 2px; width: 6px; height: 6px; border-right: 1px solid var(--color-text-secondary); border-top: 1px solid var(--color-text-secondary); transform: translateY(-2.5px) rotate(45deg); }
.connector small { position: absolute; top: calc(50% + 10px); width: 100%; text-align: center; font-size: 9px; color: var(--color-text-secondary); }
.connector i { display: none; position: absolute; width: 12px; height: 3px; border-radius: 4px; background: var(--flow-color); box-shadow: 0 0 8px var(--flow-color); }
.animated.starting .inbound i, .moving-work .connector i, .animated.cleanup .inbound i { display: block; animation: flow 1.8s linear infinite; }
.animated.cleanup .inbound i { animation-direction: reverse; }
.model { display: flex; align-items: center; gap: 9px; border: 1px solid var(--color-border); border-radius: 8px; background: var(--color-surface); padding: 10px; }
.model > div { min-width: 0; flex: 1; }
.model-label { font-size: 9px; }
.model strong { display: block; font-size: var(--text-xs); font-weight: 500; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.model-indicator { width: 7px; height: 7px; flex-shrink: 0; border-radius: 50%; background: var(--color-text-tertiary); }
.working .model-indicator { background: var(--flow-color); }
.animated .loading .model-indicator { background: #b6a4ef; animation: model-pulse 1.4s ease-in-out infinite; }
.model-state { font-size: 10px; color: #c6b5fa; }
.workers { display: flex; flex-wrap: wrap; gap: 6px; margin: 14px 0 10px; }
.worker { flex: 1; min-width: 28px; display: grid; place-items: center; gap: 5px; padding: 9px 3px 6px; border: 1px dashed var(--color-border); border-radius: 6px; color: var(--color-text-tertiary); }
.worker.online { border-style: solid; border-color: var(--color-accent-border); color: var(--flow-color); background: var(--color-accent-light); }
.worker > span { width: 12px; height: 2px; background: currentColor; border-radius: 3px; opacity: 0.5; }
.moving-work .worker.online > span { animation: model-pulse 1.5s ease-in-out infinite; animation-delay: calc(var(--i) * 170ms); }
.compute-stats { justify-content: space-between; gap: 8px; color: var(--color-text-secondary); font-size: var(--text-xs); flex-wrap: wrap; }
.compute-stats strong { color: var(--color-text); font-variant-numeric: tabular-nums; margin-right: 3px; }
.capacity-note { font-size: 10px; color: var(--color-text-secondary); margin-top: 8px; }
.outputs .service-icon { color: #9abfff; border-color: #9abfff55; background: #9abfff12; }
.output-count { display: flex; align-items: baseline; gap: 9px; margin: 13px 0 11px; flex-wrap: wrap; }
.output-count strong { font-size: 38px; font-weight: 500; letter-spacing: -0.05em; line-height: 1; color: #a9caff; font-variant-numeric: tabular-nums; }
.output-count > span, .output-detail { font-size: var(--text-xs); color: var(--color-text-secondary); }
.settled-track { height: 5px; border-radius: 8px; background: var(--color-border); overflow: hidden; }
.settled-track > span { height: 100%; display: block; background: linear-gradient(90deg, var(--flow-color), #a9caff); transition: width 0.6s ease; }
.output-detail { margin-top: 7px; }
.output-detail > span { color: #e4b85e; }
.retention { border-top: 1px solid var(--color-border); padding-top: 12px; margin-top: 18px; font-size: 10px; color: var(--color-text-secondary); }
.retention > span { color: var(--flow-color); margin-right: 4px; }
footer { margin-top: 18px; }
.next { display: flex; gap: 10px; font-size: var(--text-xs); color: var(--color-text-secondary); }
.next > span { flex-shrink: 0; color: var(--flow-color); font-weight: 600; }
.latest-event { display: flex; gap: 8px; align-items: baseline; margin-top: 12px; padding-top: 12px; border-top: 1px solid var(--color-border); font-size: var(--text-xs); color: var(--color-text-secondary); }
.latest-event time { flex-shrink: 0; font-family: var(--font-mono); }
.latest-event > span:last-child { overflow-wrap: anywhere; }
.animation-note { margin-top: 8px; font-size: 10px; color: var(--color-text-secondary); }
@keyframes flow { from { left: 0; opacity: 0; } 20%, 80% { opacity: 1; } to { left: calc(100% - 12px); opacity: 0; } }
@keyframes cluster-glow { 50% { box-shadow: inset 0 0 24px #69d6c909, 0 0 18px #69d6c90b; border-color: #69d6c975; } }
@keyframes queue-shimmer { 50% { background: #69d6c965; } }
@keyframes model-pulse { 50% { opacity: 0.3; } }
@media (max-width: 1000px) and (min-width: 701px) {
  .architecture { grid-template-columns: minmax(0, 1fr) 28px minmax(0, 1.2fr) 28px minmax(0, 1fr); }
  .lane { padding: 12px; }
  .service-heading { gap: 7px; }
  .service-heading h3 { font-size: var(--text-sm); }
  .service-icon { width: 28px; }
  .connector small { font-size: 8px; }
}
@media (max-width: 700px) {
  .activity { padding: 16px; }
  .summary { gap: 12px; margin-bottom: 18px; flex-direction: column; }
  .clocks { justify-content: space-between; }
  .summary h2 { font-size: 20px; }
  .phase-clock strong { font-size: var(--text-base); }
  .architecture { grid-template-columns: minmax(0, 1fr); }
  .connector { height: 32px; justify-content: center; }
  .connector > span { width: 1px; height: 100%; }
  .connector > span::after { right: calc(50% - 3px); bottom: 3px; transform: rotate(135deg); }
  .connector small { top: 8px; left: calc(50% + 10px); width: auto; }
  .connector i { width: 3px; height: 9px; }
  .animated.starting .inbound i, .moving-work .connector i, .animated.cleanup .inbound i { animation-name: flow-down; }
  .latest-event { flex-wrap: wrap; }
}
@keyframes flow-down { from { top: 0; opacity: 0; } 20%, 80% { opacity: 1; } to { top: calc(100% - 9px); opacity: 0; } }
@media (prefers-reduced-motion: reduce) {
  .activity *, .activity *::before, .activity *::after { animation: none !important; transition: none !important; }
  .connector i { display: none !important; }
}
</style>
