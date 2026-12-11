<script setup lang="ts">
import { computed, watch } from 'vue'
import { useWizard } from '../../composables/useWizard'
import { useSession } from '../../composables/useSession'
import { modelIdError } from '../../utils/models'
import { archLabel, formatCurrency, formatMinutes, taskLabel } from '../../utils/format'
import ActivityLog from '../ActivityLog.vue'

const emit = defineEmits<{ back: []; launched: [id: string] }>()
const w = useWizard()
const { config } = useSession()

const curated = computed(() => config.value?.taskTypes[w.taskType.value]?.curatedModels ?? [])
const defaultModel = computed(() => config.value?.taskTypes[w.taskType.value]?.defaultModel ?? '')
const advanced = computed(() => w.form.mode === 'advanced')
const hfAvailable = computed(() => !!config.value?.features.hfToken)
const aksReady = computed(() => !!config.value?.features.aks)
const customError = computed(() => modelIdError(w.customModel.value))
const scheduled = computed(() => w.computeConfig.value.schedule.type === 'spot-window')

watch(
  [defaultModel, curated],
  () => {
    const ok = w.modelChoice.value === '__custom__' || curated.value.includes(w.modelChoice.value)
    if (!ok) w.modelChoice.value = defaultModel.value || curated.value[0] || ''
  },
  { immediate: true },
)

watch(advanced, (a) => {
  if (!a && w.modelChoice.value === '__custom__') w.modelChoice.value = defaultModel.value
})

const needsSelection = computed(() => !(scheduled.value && w.autoPick.value))
const canLaunch = computed(
  () =>
    aksReady.value &&
    w.modelValid.value &&
    (!needsSelection.value || !!w.selectedOption.value) &&
    !w.launching.value &&
    !w.arbitrageLoading.value,
)

async function go() {
  const j = await w.launch()
  if (j) emit('launched', j.id)
}
</script>

<template>
  <section class="step">
    <h2>Model &amp; launch</h2>
    <p class="muted">Curated models are ungated and small enough to finish quickly on CPU Spot nodes.</p>

    <div class="card models">
      <div class="field-label">Model for {{ taskLabel(w.taskType.value).toLowerCase() }}</div>
      <label v-for="m in curated" :key="m" class="radio" :class="{ on: w.modelChoice.value === m }">
        <input v-model="w.modelChoice.value" type="radio" :value="m" />
        <span class="mono">{{ m }}</span>
        <span v-if="m === defaultModel" class="pill">Default</span>
      </label>
      <label v-if="advanced" class="radio" :class="{ on: w.modelChoice.value === '__custom__' }">
        <input v-model="w.modelChoice.value" type="radio" value="__custom__" />
        <span>Custom Hugging Face model</span>
      </label>
      <div v-if="advanced && w.modelChoice.value === '__custom__'" class="field">
        <input v-model="w.customModel.value" type="text" placeholder="owner/model-name" aria-label="Custom model id" spellcheck="false" />
        <span v-if="customError" class="err">{{ customError }}</span>
        <span v-else class="hint">The server verifies the model matches this task when it can reach Hugging Face.</span>
      </div>
      <label v-if="hfAvailable" class="check">
        <input v-model="w.useHfToken.value" type="checkbox" /> Use the configured Hugging Face token (for gated models)
      </label>
    </div>

    <div v-if="scheduled" class="card">
      <label class="check">
        <input v-model="w.autoPick.value" type="checkbox" /> Automatically pick the best eligible option at launch time
      </label>
      <p class="muted sm">
        Recommended for scheduled runs: today's eligible row may not be the best one when the Spot window opens. Untick to pin
        the region and SKU you selected.
      </p>
    </div>

    <div class="card summary">
      <h3>Summary</h3>
      <dl>
        <dt>Task</dt><dd>{{ taskLabel(w.taskType.value) }} · {{ w.job.value?.counts.total }} items</dd>
        <dt>Architecture</dt><dd>{{ archLabel(w.form.architecture) }}</dd>
        <dt>Region / SKU</dt>
        <dd v-if="!needsSelection">Best eligible option, chosen when the Spot window opens</dd>
        <dd v-else>{{ w.selectedOption.value?.region }} · {{ w.selectedOption.value?.vmSize }} × {{ w.selectedOption.value?.nodeCount }}</dd>
        <dt>Estimate</dt>
        <dd>{{ w.selectedOption.value && needsSelection ? `${formatCurrency(w.selectedOption.value.estimatedCost)} · ${formatMinutes(w.selectedOption.value.estimatedMinutes)}` : '—' }}</dd>
        <dt>Schedule</dt>
        <dd>{{ scheduled ? 'Wait for Spot window' : 'Run immediately' }}</dd>
      </dl>
    </div>

    <p v-if="!aksReady" class="banner info">
      AKS compute is not configured on this control plane yet. Re-run <code>azd provision</code> (Activity 1) so the API
      gets its compute identities and resource group. You can still explore the arbitrage table.
    </p>
    <p v-if="w.launchError.value" class="banner error">{{ w.launchError.value }}</p>
    <ActivityLog :activity="w.launchActivity" title="Launch request" />

    <div class="nav">
      <button class="btn" :disabled="w.launching.value" @click="emit('back')">Back</button>
      <button class="btn primary" :disabled="!canLaunch" @click="go">
        <span v-if="w.launching.value" class="spinner" />
        {{ scheduled ? 'Arm scheduler' : 'Launch' }}
      </button>
    </div>
  </section>
</template>

<style scoped>
.step {
  display: flex;
  flex-direction: column;
  gap: var(--space-lg);
}
.models {
  display: flex;
  flex-direction: column;
  gap: var(--space-sm);
}
.radio {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 12px;
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  cursor: pointer;
  font-size: var(--text-sm);
}
.radio.on {
  border-color: var(--color-accent);
  background: var(--color-accent-light);
}
.err {
  color: var(--color-danger);
  font-size: var(--text-xs);
}
.check {
  display: flex;
  gap: 8px;
  font-size: var(--text-sm);
  align-items: center;
  margin-top: var(--space-sm);
}
.summary dl {
  display: grid;
  grid-template-columns: max-content 1fr;
  gap: 6px var(--space-lg);
  margin: var(--space-sm) 0 0;
  font-size: var(--text-sm);
}
.summary dt {
  color: var(--color-text-secondary);
}
.summary dd {
  margin: 0;
}
.nav {
  display: flex;
  justify-content: space-between;
}
</style>
