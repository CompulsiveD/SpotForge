<script setup lang="ts">
import { onBeforeUnmount, ref } from 'vue'
import { api, downloadBlob } from '../services/api'
import { usePolling } from '../composables/usePolling'
import { useRouter } from '../composables/useRouter'
import type { BatchJob } from '../types'
import { archLabel, formatCurrency, formatDateTime, formatPercent, shortId, taskLabel } from '../utils/format'
import { isTerminal } from '../utils/timeline'
import StatusPill from './StatusPill.vue'
import ConfirmDialog from './ConfirmDialog.vue'
import { useActivity } from '../composables/useActivity'
import { useSession } from '../composables/useSession'
import { clusterResourceId } from '../utils/portal'
import ActivityLog from './ActivityLog.vue'
import ElapsedTime from './ElapsedTime.vue'
import ResourceLink from './ResourceLink.vue'

const { go } = useRouter()
const jobs = ref<BatchJob[]>([])
const loaded = ref(false)
const error = ref('')
const toDelete = ref<BatchJob | null>(null)
const exporting = ref<string | null>(null)
const deleting = ref<string | null>(null)
const loading = ref(false)
const refreshActivity = useActivity()
const actionActivity = useActivity()
const { config } = useSession()
const ctrl = new AbortController()
let listVersion = 0
onBeforeUnmount(() => ctrl.abort())

async function load(): Promise<void> {
  if (loading.value || ctrl.signal.aborted) return
  loading.value = true
  const version = listVersion
  refreshActivity.begin()
  refreshActivity.step('jobs', 'Read batch history', 'running', 'Fetching current job states, counts and costs from the control plane.')
  try {
    const result = await api.listJobs(ctrl.signal)
    if (version !== listVersion) {
      refreshActivity.step('jobs', 'Read batch history', 'warning', 'A job was deleted during this refresh. Ignored the older response; the next refresh will read the updated history.')
      refreshActivity.finish()
      return
    }
    jobs.value = result
    error.value = ''
    refreshActivity.step('jobs', 'Read batch history', 'completed', `${jobs.value.length} jobs returned; ${jobs.value.filter(job => !isTerminal(job.status) && job.status !== 'draft').length} not yet finished. Refreshes every 8 seconds.`)
    refreshActivity.finish()
  } catch (e) {
    if (ctrl.signal.aborted) return
    error.value = e instanceof Error ? e.message : String(e)
    refreshActivity.fail(e)
  } finally {
    loaded.value = true
    loading.value = false
  }
}

usePolling({ intervalMs: 8000, tick: load })

const canDelete = (j: BatchJob) => isTerminal(j.status) || j.status === 'draft'

async function confirmDelete() {
  const j = toDelete.value
  toDelete.value = null
  if (!j) return
  deleting.value = j.id
  actionActivity.begin()
  actionActivity.step('delete', `Delete ${j.name}`, 'running', 'Removing stored items, events, outputs and queues. Waiting for the API to confirm removal.')
  try {
    await api.deleteJob(j.id)
    listVersion++
    jobs.value = jobs.value.filter((x) => x.id !== j.id)
    actionActivity.step('delete', `Delete ${j.name}`, 'completed', 'The API confirmed that the job and its stored data were removed.')
    actionActivity.finish()
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
    actionActivity.fail(e)
  } finally {
    deleting.value = null
  }
}

async function exportZip(j: BatchJob) {
  if (exporting.value || deleting.value) return
  exporting.value = j.id
  actionActivity.begin()
  actionActivity.step('export', 'Assemble ZIP and provenance manifest', 'running', `Reading saved outputs for ${j.name}. Large archives can take longer; the download starts after the archive is received.`)
  try {
    downloadBlob(await api.fetchExportBlob(j.id), `spotforge-${shortId(j.id)}.zip`)
    actionActivity.step('export', 'Assemble ZIP and provenance manifest', 'completed', 'Archive received and handed to your browser for download.')
    actionActivity.finish()
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
    actionActivity.fail(e)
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
        <button class="btn" :disabled="loading" @click="load"><span v-if="loading" class="spinner" /> Refresh</button>
        <button class="btn primary" @click="go({ view: 'setup' })">New run</button>
      </div>
    </header>

    <p v-if="error" class="banner error">{{ error }}</p>
    <p v-if="error && jobs.length" class="banner warn">Showing the last successful job snapshot. Counts may be out of date.</p>
    <ActivityLog :activity="actionActivity.state" title="Job action" />
    <ActivityLog :activity="refreshActivity.state" title="Job history · refresh activity" />
    <div v-if="!loaded" class="empty"><span class="spinner" /> Loading…</div>
    <div v-else-if="!jobs.length && !error" class="empty card">
      <p>No jobs yet.</p>
      <button class="btn primary" @click="go({ view: 'setup' })">Create your first batch</button>
    </div>
    <div v-else class="card">
      <div class="table-wrap">
        <table class="data">
          <thead>
            <tr><th>Name</th><th>Status</th><th>Elapsed</th><th>Task</th><th>Compute</th><th>Progress</th><th>Cost</th><th>Savings</th><th>Created</th><th /></tr>
          </thead>
          <tbody>
            <tr v-for="j in jobs" :key="j.id">
              <td><button class="link" @click="open(j)">{{ j.name }}</button><div class="hint mono">{{ shortId(j.id) }}</div></td>
              <td><StatusPill :status="j.status" /></td>
              <td><ElapsedTime :start="j.launchedAt ?? j.createdAt" :end="j.completedAt" :running="!isTerminal(j.status)" :label="j.launchedAt ? 'Run' : 'Since created'" /></td>
              <td>{{ taskLabel(j.taskType) }}</td>
              <td><ResourceLink :resource-id="clusterResourceId(j, config?.portalResources)">{{ archLabel(j.compute.architecture) }}</ResourceLink><div v-if="j.selection" class="hint">{{ j.selection.region }}</div></td>
              <td>{{ j.counts.completed }}/{{ j.counts.total }}<span v-if="j.counts.failed" class="fail"> · {{ j.counts.failed }} failed</span></td>
              <td>{{ formatCurrency(j.costs.spotCost + j.costs.systemPoolCost) }}</td>
              <td>{{ j.costs.paygEquivalentCost > 0 ? formatPercent(j.costs.savingsPct) : '—' }}</td>
              <td class="muted">{{ formatDateTime(j.createdAt) }}</td>
              <td class="acts">
                <button v-if="isTerminal(j.status)" class="btn small" :disabled="!!exporting || !!deleting" @click="exportZip(j)"><span v-if="exporting === j.id" class="spinner" /> ZIP</button>
                <button class="btn small" @click="go({ view: 'gallery', query: { jobId: j.id } })">Outputs</button>
                <button v-if="canDelete(j)" class="btn small danger" :disabled="!!deleting || !!exporting" @click="toDelete = j"><span v-if="deleting === j.id" class="spinner" /> Delete</button>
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
