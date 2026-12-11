<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { api, downloadBlob } from '../services/api'
import { useRouter } from '../composables/useRouter'
import { useSession } from '../composables/useSession'
import type { BatchJob, ItemFilters, WorkItem } from '../types'
import { archLabel, shortId, taskLabel } from '../utils/format'
import AuthImage from './AuthImage.vue'
import ProvenanceCard from './ProvenanceCard.vue'
import { useActivity } from '../composables/useActivity'
import { isTerminal } from '../utils/timeline'
import ActivityLog from './ActivityLog.vue'
import ElapsedTime from './ElapsedTime.vue'
import AzureResources from './AzureResources.vue'

const { route, go } = useRouter()
const { config } = useSession()

const filters = reactive({
  jobId: route.value.query.jobId ?? '',
  taskType: '',
  architecture: '',
  region: '',
  modelId: '',
  status: '',
})
const jobs = ref<BatchJob[]>([])
const items = ref<WorkItem[]>([])
const continuation = ref<string | undefined>()
const loading = ref(false)
const error = ref('')
const selected = ref<WorkItem | null>(null)
const exporting = ref(false)
let seq = 0
let ctrl: AbortController | null = null
const firstPageLoaded = ref(false)
const jobsError = ref('')
const activity = useActivity()
const exportActivity = useActivity()
const jobsUpdatedAt = ref<number | null>(null)
const jobsCtrl = new AbortController()

const regions = computed(() => config.value?.regions ?? [])
const selectedJob = computed(() => jobs.value.find((j) => j.id === filters.jobId))

async function load(append = false) {
  const mine = ++seq
  ctrl?.abort()
  ctrl = new AbortController()
  const signal = ctrl.signal
  loading.value = true
  error.value = ''
  activity.begin()
  activity.step('query', append ? 'Load the next page of outputs' : 'Find matching work items', 'running',
    `Reading up to 24 items${filters.jobId ? ' from the selected job' : ' across jobs'}; active filters are applied by the API.`)
  try {
    const f: ItemFilters = {
      jobId: filters.jobId || undefined,
      taskType: (filters.taskType as ItemFilters['taskType']) || undefined,
      architecture: filters.architecture || undefined,
      region: filters.region || undefined,
      modelId: filters.modelId.trim() || undefined,
      status: (filters.status as ItemFilters['status']) || undefined,
      limit: 24,
      continuation: append ? continuation.value : undefined,
    }
    const page = await api.listItems(f, signal)
    if (mine !== seq) return
    items.value = append ? [...items.value, ...page.items] : page.items
    continuation.value = page.continuation
    firstPageLoaded.value = true
    activity.step('query', append ? 'Load the next page of outputs' : 'Find matching work items', 'completed', `${page.items.length} items received; ${items.value.length} loaded in this view.${page.continuation ? ' More items are available.' : ' No further pages.'}`)
    activity.step('previews', 'Display outputs and provenance', 'completed', 'Saved image previews load individually. Select an item to inspect its input, attempts, worker and output details.')
    activity.finish()
  } catch (e) {
    if (mine === seq && !signal.aborted) {
      error.value = e instanceof Error ? e.message : String(e)
      activity.fail(e)
    }
  } finally {
    if (mine === seq) loading.value = false
  }
}

let debounce: ReturnType<typeof setTimeout> | null = null
watch(filters, () => {
  // Drop the old cursor and in-flight request now so a stale "Load more" can't mix filters.
  seq++
  ctrl?.abort()
  continuation.value = undefined
  firstPageLoaded.value = false
  loading.value = true
  activity.begin()
  activity.step('filters', 'Apply updated filters', 'running', 'Waiting briefly for your input before starting a new query.')
  if (debounce) clearTimeout(debounce)
  debounce = setTimeout(() => void load(), 300)
})

onBeforeUnmount(() => {
  if (debounce) clearTimeout(debounce)
  seq++
  ctrl?.abort()
  jobsCtrl.abort()
})

async function loadJobs() {
  try {
    jobs.value = await api.listJobs(jobsCtrl.signal)
    jobsUpdatedAt.value = Date.now()
    jobsError.value = ''
  } catch (e) {
    if (jobsCtrl.signal.aborted) return
    jobsError.value = `Job names could not be loaded: ${e instanceof Error ? e.message : String(e)}`
  }
}
function refresh() {
  void load()
  void loadJobs()
}
onMounted(() => {
  refresh()
})

async function exportZip() {
  if (!filters.jobId || exporting.value) return
  const jobId = filters.jobId
  exporting.value = true
  exportActivity.begin()
  exportActivity.step('export', 'Assemble outputs and manifest', 'running', 'The API is reading saved artifacts and building a ZIP. The selected filters do not limit this job export.')
  try {
    downloadBlob(await api.fetchExportBlob(jobId), `spotforge-${shortId(jobId)}.zip`)
    exportActivity.step('export', 'Assemble outputs and manifest', 'completed', `Archive for job ${shortId(jobId)} received and handed to your browser for download.`)
    exportActivity.finish()
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
    exportActivity.fail(e)
  } finally {
    exporting.value = false
  }
}

function tilePreview(it: WorkItem): string {
  if (it.outputPreview) return it.outputPreview
  const i = it.input as Record<string, unknown>
  return String(i.text ?? i.prompt ?? it.status)
}
</script>

<template>
  <div class="page">
    <header class="page-head">
      <div>
        <h1>Provenance gallery</h1>
        <p>Every output with where, how and at what price it was produced.</p>
      </div>
      <div class="page-actions">
      <button class="btn" :disabled="loading" @click="refresh"><span v-if="loading" class="spinner" /> Refresh</button>
      <button class="btn primary" :disabled="!filters.jobId || exporting" :title="filters.jobId ? '' : 'Select a job to export'" @click="exportZip">
        <span v-if="exporting" class="spinner" /> Download ZIP + manifest
      </button>
      </div>
    </header>

    <div class="filters">
      <select v-model="filters.jobId" aria-label="Job">
        <option value="">All jobs</option>
        <option v-for="j in jobs" :key="j.id" :value="j.id">{{ j.name }} ({{ shortId(j.id) }})</option>
      </select>
      <select v-model="filters.taskType" aria-label="Task">
        <option value="">All tasks</option>
        <option v-for="t in ['image-generation', 'text-extraction', 'audio-transcription', 'embeddings']" :key="t" :value="t">{{ taskLabel(t) }}</option>
      </select>
      <select v-model="filters.architecture" aria-label="Architecture">
        <option value="">All architectures</option>
        <option v-for="a in ['intel', 'amd', 'arm64', 'gpu']" :key="a" :value="a">{{ archLabel(a) }}</option>
      </select>
      <select v-model="filters.region" aria-label="Region">
        <option value="">All regions</option>
        <option v-for="r in regions" :key="r" :value="r">{{ r }}</option>
      </select>
      <input v-model="filters.modelId" type="text" placeholder="Model id" aria-label="Model" />
      <select v-model="filters.status" aria-label="Status">
        <option value="">Any status</option>
        <option v-for="s in ['completed', 'failed', 'processing', 'pending']" :key="s" :value="s">{{ s }}</option>
      </select>
    </div>
    <div v-if="selectedJob" class="selected-job">
      <button class="btn small" @click="go({ view: 'job', jobId: selectedJob.id })">{{ selectedJob.name }} · {{ selectedJob.status }} ↗</button>
      <ElapsedTime :start="selectedJob.launchedAt ?? selectedJob.createdAt" :end="isTerminal(selectedJob.status) ? selectedJob.completedAt : jobsUpdatedAt" :label="isTerminal(selectedJob.status) ? 'Run duration' : 'Elapsed at last refresh'" />
      <AzureResources :job="selectedJob" />
    </div>

    <p v-if="error" class="banner error">{{ error }}</p>
    <p v-if="jobsError" class="banner warn">{{ jobsError }}</p>
    <p v-if="items.length && (loading || error)" class="banner warn">Showing previous results{{ loading ? ' while the query updates' : ' because the latest operation failed' }}.</p>
    <ActivityLog :activity="exportActivity.state" title="Output export" />
    <ActivityLog :activity="activity.state" title="Gallery · query activity" />
    <p v-if="firstPageLoaded && !loading" class="hint result-count">{{ items.length }} items loaded · {{ items.filter(item => item.status === 'completed').length }} completed · {{ continuation ? 'More pages available' : 'All matching items loaded' }}</p>
    <div v-if="loading && !items.length" class="empty"><span class="spinner" /> Loading…</div>
    <div v-else-if="!items.length && !error" class="empty card">No items match these filters.</div>
    <div v-else class="grid">
      <button v-for="it in items" :key="it.id" class="tile" :class="it.status" @click="selected = it">
        <div class="thumb">
          <AuthImage v-if="it.taskType === 'image-generation' && it.status === 'completed' && it.outputBlob" :job-id="it.jobId" :item-id="it.id" :alt="String(it.input.prompt ?? '')" />
          <p v-else class="txt">{{ tilePreview(it) }}</p>
        </div>
        <div class="meta">
          <span class="pill" :class="it.status === 'completed' ? 'good' : it.status === 'failed' ? 'bad' : 'muted'">{{ it.status }}</span>
          <span class="hint">#{{ it.index }}<template v-if="it.architecture"> · {{ it.architecture }}</template><template v-if="it.attempts > 1"> · ↻{{ it.attempts - 1 }}</template></span>
        </div>
      </button>
    </div>

    <div v-if="continuation && firstPageLoaded" class="more">
      <button class="btn" :disabled="loading || !firstPageLoaded" @click="load(true)"><span v-if="loading" class="spinner" /> Load more</button>
    </div>

    <ProvenanceCard v-if="selected" :item="selected" @close="selected = null" />
  </div>
</template>

<style scoped>
.filters {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
  gap: var(--space-sm);
  margin-bottom: var(--space-md);
}
.page-actions, .selected-job { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
.selected-job, .result-count { margin-bottom: var(--space-md); }
.grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(170px, 1fr));
  gap: var(--space-md);
}
.tile {
  background: var(--color-surface);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  padding: 0;
  text-align: left;
  cursor: pointer;
  overflow: hidden;
  transition: box-shadow 0.15s, border-color 0.15s;
}
.tile:hover {
  border-color: var(--color-accent-border);
  box-shadow: var(--shadow-md);
}
.thumb {
  aspect-ratio: 1;
  overflow: hidden;
  background: var(--color-border-light);
}
.txt {
  padding: 10px;
  font-size: var(--text-xs);
  color: var(--color-text-secondary);
  display: -webkit-box;
  -webkit-line-clamp: 8;
  line-clamp: 8;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.meta {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 8px 10px;
  gap: 6px;
}
.more {
  display: flex;
  justify-content: center;
  margin-top: var(--space-lg);
}
</style>
