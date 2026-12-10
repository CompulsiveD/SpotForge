<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { api, downloadBlob } from '../services/api'
import { useRouter } from '../composables/useRouter'
import { useSession } from '../composables/useSession'
import type { BatchJob, ItemFilters, WorkItem } from '../types'
import { archLabel, shortId, taskLabel } from '../utils/format'
import AuthImage from './AuthImage.vue'
import ProvenanceCard from './ProvenanceCard.vue'

const { route } = useRouter()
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

const regions = computed(() => config.value?.regions ?? [])
const selectedJob = computed(() => jobs.value.find((j) => j.id === filters.jobId))

async function load(append = false) {
  const mine = ++seq
  ctrl?.abort()
  ctrl = new AbortController()
  const signal = ctrl.signal
  loading.value = true
  error.value = ''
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
  } catch (e) {
    if (mine === seq && !signal.aborted) error.value = e instanceof Error ? e.message : String(e)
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
  if (debounce) clearTimeout(debounce)
  debounce = setTimeout(() => void load(), 300)
})

onBeforeUnmount(() => {
  if (debounce) clearTimeout(debounce)
  seq++
  ctrl?.abort()
})

onMounted(async () => {
  void load()
  try {
    jobs.value = await api.listJobs()
  } catch {
    // job filter just stays empty
  }
})

async function exportZip() {
  if (!filters.jobId) return
  exporting.value = true
  try {
    downloadBlob(await api.fetchExportBlob(filters.jobId), `spotforge-${shortId(filters.jobId)}.zip`)
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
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
      <button class="btn primary" :disabled="!filters.jobId || exporting" :title="filters.jobId ? '' : 'Select a job to export'" @click="exportZip">
        <span v-if="exporting" class="spinner" /> Download ZIP + manifest
      </button>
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
    <p v-if="selectedJob" class="hint">Showing outputs of “{{ selectedJob.name }}”.</p>

    <p v-if="error" class="banner error">{{ error }}</p>
    <div v-if="loading && !items.length" class="empty"><span class="spinner" /> Loading…</div>
    <div v-else-if="!items.length" class="empty card">No items match these filters.</div>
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
