<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { api } from '../services/api'
import type { BenchmarkRow } from '../types'
import { archLabel, formatCurrency, formatDateTime, formatMinutes, formatNumber, formatPercent, taskLabel } from '../utils/format'
import BarChart from './BarChart.vue'
import type { Bar } from '../types'
import { useActivity } from '../composables/useActivity'
import { useRouter } from '../composables/useRouter'
import ActivityLog from './ActivityLog.vue'

const rows = ref<BenchmarkRow[]>([])
const loaded = ref(false)
const error = ref('')
const loading = ref(false)
const activity = useActivity()
const { go } = useRouter()
const ctrl = new AbortController()
onBeforeUnmount(() => ctrl.abort())
const archFilter = ref('')
const regionFilter = ref('')
const taskFilter = ref('')
const groupBy = ref<'run' | 'architecture' | 'region'>('run')

const ARCH_COLORS: Record<string, string> = {
  intel: '#4a8fd0',
  amd: '#d9694a',
  arm64: '#3f9f6a',
  gpu: '#8a63c9',
}

async function load() {
  if (loading.value) return
  loading.value = true
  activity.begin()
  activity.step('load', 'Read completed run benchmarks', 'running', 'Fetching recorded cost, runtime and output counts; no Azure compute is created.')
  try {
    rows.value = await api.listBenchmarks(ctrl.signal)
    error.value = ''
    activity.step('load', 'Read completed run benchmarks', 'completed', `${rows.value.length} finished runs returned.`)
    activity.step('compare', 'Prepare comparable metrics', 'completed', `${rows.value.filter(row => row.items > 0).length} runs have outputs for per-output comparisons. Runs with zero outputs are excluded from charts, not from the table.`)
    activity.finish()
  } catch (e) {
    if (ctrl.signal.aborted) return
    error.value = e instanceof Error ? e.message : String(e)
    activity.fail(e)
  } finally {
    loaded.value = true
    loading.value = false
  }
}
onMounted(load)

const regions = computed(() => [...new Set(rows.value.map((r) => r.region))].sort())
const tasks = computed(() => [...new Set(rows.value.map((r) => r.taskType))].sort())
const filtered = computed(() =>
  rows.value.filter(
    (r) =>
      (!archFilter.value || r.architecture === archFilter.value) &&
      (!regionFilter.value || r.region === regionFilter.value) &&
      (!taskFilter.value || r.taskType === taskFilter.value),
  ),
)

interface Group {
  label: string
  color: string
  costPer100: number
  avgSecondsPerItem: number
  runtimeMinutes: number
  savingsPct: number
}

const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0)

// Runs with no completed outputs have no meaningful per-output metrics; keep them in the table only.
const hasOutputs = (r: BenchmarkRow) => r.items > 0
const scored = computed(() => filtered.value.filter(hasOutputs))

// "run" keeps each benchmark row; other groupings average rows sharing the key.
const groups = computed<Group[]>(() => {
  if (groupBy.value === 'run') {
    return scored.value.map((r) => ({
      label: `${r.name} · ${archLabel(r.architecture)}`,
      color: ARCH_COLORS[r.architecture] ?? 'var(--color-accent)',
      costPer100: r.costPer100,
      avgSecondsPerItem: r.avgSecondsPerItem,
      runtimeMinutes: r.runtimeMinutes,
      savingsPct: r.savingsPct,
    }))
  }
  const map = new Map<string, BenchmarkRow[]>()
  for (const r of scored.value) {
    const k = groupBy.value === 'architecture' ? r.architecture : r.region
    map.set(k, [...(map.get(k) ?? []), r])
  }
  return [...map.entries()].map(([k, rs]) => ({
    label: groupBy.value === 'architecture' ? `${archLabel(k)} (${rs.length})` : `${k} (${rs.length})`,
    color: groupBy.value === 'architecture' ? (ARCH_COLORS[k] ?? 'var(--color-accent)') : 'var(--color-accent)',
    costPer100: avg(rs.map((r) => r.costPer100)),
    avgSecondsPerItem: avg(rs.map((r) => r.avgSecondsPerItem)),
    runtimeMinutes: avg(rs.map((r) => r.runtimeMinutes)),
    savingsPct: avg(rs.map((r) => r.savingsPct)),
  }))
})

function bars(pick: (g: Group) => number): Bar[] {
  return groups.value.map((g) => ({ label: g.label, value: pick(g), color: g.color }))
}
const charts = computed(() => [
  { title: '$ per 100 outputs (lower is better)', bars: bars((g) => g.costPer100), format: (v: number) => formatCurrency(v, 3) },
  { title: 'Avg seconds per output (lower is better)', bars: bars((g) => g.avgSecondsPerItem), format: (v: number) => `${formatNumber(v, 1)}s` },
  { title: 'Total runtime', bars: bars((g) => g.runtimeMinutes), format: (v: number) => formatMinutes(v) },
  { title: 'Savings vs pay-as-you-go', bars: bars((g) => g.savingsPct), format: (v: number) => formatPercent(v) },
])
</script>

<template>
  <div class="page">
    <header class="page-head">
      <div>
        <h1>Benchmarks</h1>
        <p>Compare completed runs across architecture and region.</p>
      </div>
      <div class="filters">
        <button class="btn" :disabled="loading" @click="load"><span v-if="loading" class="spinner" /> Refresh</button>
        <select v-model="groupBy" aria-label="Group by">
          <option value="run">Per run</option>
          <option value="architecture">Group by architecture</option>
          <option value="region">Group by region</option>
        </select>
        <select v-model="archFilter" aria-label="Architecture">
          <option value="">All architectures</option>
          <option v-for="a in ['intel', 'amd', 'arm64', 'gpu']" :key="a" :value="a">{{ archLabel(a) }}</option>
        </select>
        <select v-model="regionFilter" aria-label="Region">
          <option value="">All regions</option>
          <option v-for="r in regions" :key="r" :value="r">{{ r }}</option>
        </select>
        <select v-model="taskFilter" aria-label="Task">
          <option value="">All tasks</option>
          <option v-for="t in tasks" :key="t" :value="t">{{ taskLabel(t) }}</option>
        </select>
      </div>
    </header>

    <p v-if="error" class="banner error">{{ error }}</p>
    <p v-if="error && rows.length" class="banner warn">Showing the last successful benchmark snapshot.</p>
    <ActivityLog :activity="activity.state" title="Benchmark preparation" />
    <p v-if="loaded && !error" class="hint results-summary">{{ filtered.length }} of {{ rows.length }} runs match · {{ scored.length }} runs included in charts. Changing filters and grouping recalculates comparisons locally.</p>
    <div v-if="!loaded" class="empty"><span class="spinner" /> Loading…</div>
    <div v-else-if="!filtered.length && !error" class="empty card">No completed runs match. Finish a batch to see comparisons.</div>
    <template v-else>
      <div class="legend">
        <span v-for="(c, a) in ARCH_COLORS" :key="a"><i :style="{ background: c }" />{{ archLabel(a) }}</span>
      </div>
      <p v-if="!scored.length" class="banner info">No run in this selection has completed outputs yet, so there is nothing to chart.</p>
      <div v-else class="charts">
        <div v-for="c in charts" :key="c.title" class="card"><BarChart :title="c.title" :bars="c.bars" :format="c.format" /></div>
      </div>

      <div class="card">
        <div class="table-wrap">
          <table class="data">
            <thead>
              <tr><th>Run</th><th>Task</th><th>Arch</th><th>Region</th><th>SKU</th><th>Model</th><th>Items</th><th>$/100</th><th>Sec/item</th><th>Runtime</th><th>Savings</th><th>Completed</th></tr>
            </thead>
            <tbody>
              <tr v-for="r in filtered" :key="r.jobId">
                <td><button class="btn ghost small" @click="go({ view: 'job', jobId: r.jobId })">{{ r.name }} ↗</button></td>
                <td>{{ taskLabel(r.taskType) }}</td>
                <td>{{ archLabel(r.architecture) }}</td>
                <td>{{ r.region }}</td>
                <td class="mono">{{ r.vmSize.replace('Standard_', '') }}</td>
                <td class="mono">{{ r.modelId }}</td>
                <td>{{ r.items }}</td>
                <td>{{ hasOutputs(r) ? formatCurrency(r.costPer100, 3) : '—' }}</td>
                <td>{{ hasOutputs(r) ? formatNumber(r.avgSecondsPerItem, 1) : '—' }}</td>
                <td>{{ formatMinutes(r.runtimeMinutes) }}</td>
                <td>{{ hasOutputs(r) ? formatPercent(r.savingsPct) : '—' }}</td>
                <td class="muted">{{ formatDateTime(r.completedAt) }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </template>
  </div>
</template>

<style scoped>
.filters {
  display: flex;
  gap: var(--space-sm);
  flex-wrap: wrap;
}
.results-summary { margin-bottom: var(--space-md); }
.filters select {
  width: auto;
}
.legend {
  display: flex;
  gap: var(--space-md);
  font-size: var(--text-xs);
  color: var(--color-text-secondary);
  margin-bottom: var(--space-sm);
}
.legend i {
  display: inline-block;
  width: 10px;
  height: 10px;
  border-radius: 2px;
  margin-right: 6px;
}
.charts {
  display: grid;
  grid-template-columns: repeat(2, 1fr);
  gap: var(--space-md);
  margin-bottom: var(--space-lg);
}
@media (max-width: 900px) {
  .charts {
    grid-template-columns: 1fr;
  }
}
</style>
