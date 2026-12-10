<script setup lang="ts">
import { ref } from 'vue'
import { api, downloadBlob } from '../services/api'
import { usePolling } from '../composables/usePolling'
import { useRouter } from '../composables/useRouter'
import type { BatchJob } from '../types'
import { archLabel, formatCurrency, formatDateTime, formatPercent, shortId, taskLabel } from '../utils/format'
import { isTerminal } from '../utils/timeline'
import StatusPill from './StatusPill.vue'
import ConfirmDialog from './ConfirmDialog.vue'

const { go } = useRouter()
const jobs = ref<BatchJob[]>([])
const loaded = ref(false)
const error = ref('')
const toDelete = ref<BatchJob | null>(null)
const exporting = ref<string | null>(null)

async function load(): Promise<void> {
  try {
    jobs.value = await api.listJobs()
    error.value = ''
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    loaded.value = true
  }
}

usePolling({ intervalMs: 8000, tick: load })

const canDelete = (j: BatchJob) => isTerminal(j.status) || j.status === 'draft'

async function confirmDelete() {
  const j = toDelete.value
  toDelete.value = null
  if (!j) return
  try {
    await api.deleteJob(j.id)
    jobs.value = jobs.value.filter((x) => x.id !== j.id)
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  }
}

async function exportZip(j: BatchJob) {
  exporting.value = j.id
  try {
    downloadBlob(await api.fetchExportBlob(j.id), `spotforge-${shortId(j.id)}.zip`)
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    exporting.value = null
  }
}

function open(j: BatchJob) {
  if (j.status === 'draft' || j.status === 'initializing') go({ view: 'gallery', query: { jobId: j.id } })
  else go({ view: 'job', jobId: j.id })
}
</script>

<template>
  <div class="page">
    <header class="page-head">
      <div>
        <h1>Jobs</h1>
        <p>History of every batch run.</p>
      </div>
      <div class="row">
        <button class="btn" @click="load">Refresh</button>
        <button class="btn primary" @click="go({ view: 'setup' })">New run</button>
      </div>
    </header>

    <p v-if="error" class="banner error">{{ error }}</p>
    <div v-if="!loaded" class="empty"><span class="spinner" /> Loading…</div>
    <div v-else-if="!jobs.length" class="empty card">
      <p>No jobs yet.</p>
      <button class="btn primary" @click="go({ view: 'setup' })">Create your first batch</button>
    </div>
    <div v-else class="card">
      <div class="table-wrap">
        <table class="data">
          <thead>
            <tr><th>Name</th><th>Status</th><th>Task</th><th>Compute</th><th>Progress</th><th>Cost</th><th>Savings</th><th>Created</th><th /></tr>
          </thead>
          <tbody>
            <tr v-for="j in jobs" :key="j.id">
              <td><button class="link" @click="open(j)">{{ j.name }}</button><div class="hint mono">{{ shortId(j.id) }}</div></td>
              <td><StatusPill :status="j.status" /></td>
              <td>{{ taskLabel(j.taskType) }}</td>
              <td>{{ archLabel(j.compute.architecture) }}<div v-if="j.selection" class="hint">{{ j.selection.region }}</div></td>
              <td>{{ j.counts.completed }}/{{ j.counts.total }}<span v-if="j.counts.failed" class="fail"> · {{ j.counts.failed }} failed</span></td>
              <td>{{ formatCurrency(j.costs.spotCost + j.costs.systemPoolCost) }}</td>
              <td>{{ j.costs.paygEquivalentCost > 0 ? formatPercent(j.costs.savingsPct) : '—' }}</td>
              <td class="muted">{{ formatDateTime(j.createdAt) }}</td>
              <td class="acts">
                <button v-if="isTerminal(j.status)" class="btn small" :disabled="exporting === j.id" @click="exportZip(j)">ZIP</button>
                <button class="btn small" @click="go({ view: 'gallery', query: { jobId: j.id } })">Outputs</button>
                <button v-if="canDelete(j)" class="btn small danger" @click="toDelete = j">Delete</button>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>

    <ConfirmDialog
      v-if="toDelete"
      title="Delete this job?"
      :message="`“${toDelete.name}” and its items, events and outputs will be permanently removed.`"
      confirm-label="Delete"
      danger
      @confirm="confirmDelete"
      @cancel="toDelete = null"
    />
  </div>
</template>

<style scoped>
.row {
  display: flex;
  gap: var(--space-sm);
}
.link {
  background: none;
  border: 0;
  padding: 0;
  color: var(--color-accent);
  font-weight: 600;
  cursor: pointer;
}
.fail {
  color: var(--color-danger);
}
.acts {
  display: flex;
  gap: 6px;
  justify-content: flex-end;
}
</style>
