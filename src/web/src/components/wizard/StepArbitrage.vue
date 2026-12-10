<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useWizard } from '../../composables/useWizard'
import { computeHighlights, optionKey, sortOptions, type SortDir, type SortKey } from '../../utils/arbitrage'
import {
  formatCurrency,
  formatMinutes,
  formatNumber,
  formatPercent,
  formatPricePerHour,
  formatTime,
  placementTone,
} from '../../utils/format'

const emit = defineEmits<{ next: []; back: [] }>()
const w = useWizard()

const sortKey = ref<SortKey>('rank')
const sortDir = ref<SortDir>('asc')

const rows = computed(() => sortOptions(w.arbitrage.value?.options ?? [], sortKey.value, sortDir.value))
const highlights = computed(() => computeHighlights(w.arbitrage.value?.options ?? []))

const cols: { key: SortKey; label: string }[] = [
  { key: 'rank', label: '#' },
  { key: 'region', label: 'Region' },
  { key: 'vmSize', label: 'SKU' },
  { key: 'placementScore', label: 'Placement' },
  { key: 'spotPricePerHour', label: 'Spot' },
  { key: 'paygPricePerHour', label: 'PAYG' },
  { key: 'spotQuotaAvailable', label: 'Quota left' },
  { key: 'estimatedCost', label: 'Est. cost' },
  { key: 'savingsPct', label: 'Savings' },
  { key: 'estimatedMinutes', label: 'Est. time' },
]

function sortBy(k: SortKey) {
  if (sortKey.value === k) sortDir.value = sortDir.value === 'asc' ? 'desc' : 'asc'
  else {
    sortKey.value = k
    sortDir.value = k === 'savingsPct' || k === 'spotQuotaAvailable' || k === 'placementScore' ? 'desc' : 'asc'
  }
}

function pick(o: (typeof rows.value)[number]) {
  if (o.eligible) w.selectedKey.value = optionKey(o)
}

onMounted(() => {
  if (!w.arbitrage.value && !w.arbitrageLoading.value) void w.runArbitrage()
})
</script>

<template>
  <section class="step">
    <div class="head">
      <div>
        <h2>Live region arbitrage</h2>
        <p class="muted">
          Ranked by quota you already hold, Spot placement score and live prices.
          <template v-if="w.arbitrage.value">Updated {{ formatTime(w.arbitrage.value.generatedAt) }}.</template>
        </p>
      </div>
      <button class="btn" :disabled="w.arbitrageLoading.value" @click="w.runArbitrage()">
        <span v-if="w.arbitrageLoading.value" class="spinner" /> Refresh
      </button>
    </div>

    <p v-if="w.arbitrageError.value" class="banner error">{{ w.arbitrageError.value }}</p>
    <div v-if="w.arbitrage.value?.warnings.length" class="banner warn">
      <strong>Heads up</strong>
      <ul>
        <li v-for="(m, i) in w.arbitrage.value.warnings" :key="i">{{ m }}</li>
      </ul>
    </div>

    <div v-if="w.arbitrageLoading.value && !w.arbitrage.value" class="empty"><span class="spinner" /> Querying quota, placement scores and prices…</div>

    <div v-else-if="w.arbitrage.value" class="card tcard">
      <div v-if="!rows.length" class="empty">No candidate regions were returned.</div>
      <div v-else class="table-wrap">
        <table class="data">
          <thead>
            <tr>
              <th v-for="c in cols" :key="c.key">
                <button class="th" @click="sortBy(c.key)">
                  {{ c.label }}<span v-if="sortKey === c.key">{{ sortDir === 'asc' ? ' ▲' : ' ▼' }}</span>
                </button>
              </th>
              <th>Note</th>
            </tr>
          </thead>
          <tbody>
            <tr
              v-for="o in rows"
              :key="optionKey(o)"
              :class="{ off: !o.eligible, sel: optionKey(o) === w.selectedKey.value, pick: o.eligible }"
              :title="o.eligible ? 'Select this option' : o.ineligibleReason"
              :aria-selected="optionKey(o) === w.selectedKey.value"
              @click="pick(o)"
            >
              <td>
                {{ o.eligible ? o.rank : '–' }}
                <span v-if="optionKey(o) === highlights.best" class="pill good">Best</span>
              </td>
              <td>{{ o.region }}</td>
              <td class="mono">
                {{ o.vmSize.replace('Standard_', '') }}
                <span class="muted">×{{ o.nodeCount }}</span>
              </td>
              <td>
                <span class="pill" :class="placementTone(o.placementScore)">{{ o.placementScore === 'RestrictedSkuNotAvailable' ? 'Restricted' : o.placementScore === 'DataNotFoundOrStale' ? 'Stale' : o.placementScore }}</span>
              </td>
              <td>{{ formatPricePerHour(o.spotPricePerHour) }}</td>
              <td class="muted">{{ formatPricePerHour(o.paygPricePerHour) }}</td>
              <td>{{ formatNumber(o.spotQuotaAvailable) }} vCPU</td>
              <td>
                {{ formatCurrency(o.estimatedCost) }}
                <span v-if="optionKey(o) === highlights.cheapest" class="pill good">Cheapest</span>
              </td>
              <td>{{ formatPercent(o.savingsPct) }}</td>
              <td>
                {{ formatMinutes(o.estimatedMinutes) }}
                <span v-if="optionKey(o) === highlights.fastest" class="pill">Fastest</span>
              </td>
              <td v-if="!o.eligible" class="reason" colspan="1">{{ o.ineligibleReason ?? 'Ineligible' }}</td>
              <td v-else />
            </tr>
          </tbody>
        </table>
      </div>
      <p class="hint foot">Estimates include Spot workers, the regular system node and ~10 minutes provisioning. Greyed rows cannot run with your current quota.</p>
    </div>

    <div class="nav">
      <button class="btn" @click="emit('back')">Back</button>
      <div class="right">
        <span v-if="w.selectedOption.value" class="muted sm">
          {{ w.selectedOption.value.region }} · {{ w.selectedOption.value.vmSize }}
        </span>
        <button class="btn primary" :disabled="(!w.selectedOption.value && w.computeConfig.value.schedule.type !== 'spot-window') || w.arbitrageLoading.value" @click="emit('next')">Continue</button>
      </div>
    </div>
  </section>
</template>

<style scoped>
.step {
  display: flex;
  flex-direction: column;
  gap: var(--space-md);
}
.head {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: var(--space-md);
}
.banner ul {
  margin: 4px 0 0;
  padding-left: 18px;
}
.tcard {
  padding: var(--space-md);
}
.th {
  background: none;
  border: 0;
  padding: 0;
  font: inherit;
  text-transform: inherit;
  letter-spacing: inherit;
  color: inherit;
  cursor: pointer;
}
tr.pick {
  cursor: pointer;
}
tr.pick:hover {
  background: var(--color-surface-hover);
}
tr.sel {
  background: var(--color-accent-light);
  box-shadow: inset 3px 0 0 var(--color-accent);
}
tr.off {
  opacity: 0.5;
  cursor: not-allowed;
}
.reason {
  font-size: var(--text-xs);
  color: var(--color-danger);
  min-width: 160px;
}
.foot {
  margin-top: var(--space-sm);
}
.nav {
  display: flex;
  justify-content: space-between;
}
.right {
  display: flex;
  align-items: center;
  gap: var(--space-md);
}
.sm {
  font-size: var(--text-sm);
}
</style>
