<script setup lang="ts">
import { onMounted } from 'vue'
import { useWizard } from '../composables/useWizard'
import { useSession } from '../composables/useSession'
import { useRouter } from '../composables/useRouter'
import StepTask from './wizard/StepTask.vue'
import StepCompute from './wizard/StepCompute.vue'
import StepArbitrage from './wizard/StepArbitrage.vue'
import StepLaunch from './wizard/StepLaunch.vue'
import ElapsedTime from './ElapsedTime.vue'

const w = useWizard()
const { config, configError, configLoading, configStartedAt, loadConfig } = useSession()
const { go } = useRouter()

const steps = ['Sample data', 'Compute', 'Regions', 'Model & launch']

function toArbitrage() {
  w.invalidate()
  w.step.value = 3
}

function backFromArbitrage() {
  w.invalidate()
  w.step.value = 2
}

function launched(id: string) {
  w.reset()
  go({ view: 'job', jobId: id })
}

onMounted(() => {
  if (!config.value) void loadConfig()
})
</script>

<template>
  <div class="page wizard">
    <header class="page-head">
      <div>
        <h1>New batch run</h1>
        <p>A guided setup — from sample data to a running Spot cluster.</p>
      </div>
      <button v-if="w.job.value || w.creating.value" class="btn ghost small" :disabled="w.launching.value" @click="w.reset()">Start over</button>
    </header>

    <ol class="stepper" aria-label="Progress">
      <li v-for="(s, i) in steps" :key="s" :class="{ on: w.step.value === i + 1, done: w.step.value > i + 1 }">
        <span class="dot">{{ w.step.value > i + 1 ? '✓' : i + 1 }}</span>
        <span class="lbl">{{ s }}</span>
      </li>
    </ol>

    <div v-if="configError" class="banner error">Could not load configuration: {{ configError }} <button class="btn small" :disabled="configLoading" @click="loadConfig">Retry</button></div>
    <div v-else-if="!config" class="empty"><span class="spinner" /> Reading supported tasks, regions and Azure resource references… <ElapsedTime :start="configStartedAt" :running="configLoading" prominent /></div>
    <template v-else>
      <StepTask v-if="w.step.value === 1" @next="w.step.value = 2" />
      <StepCompute v-else-if="w.step.value === 2" @back="w.step.value = 1" @next="toArbitrage" />
      <StepArbitrage v-else-if="w.step.value === 3" @back="backFromArbitrage" @next="w.step.value = 4" />
      <StepLaunch v-else @back="w.step.value = 3" @launched="launched" />
    </template>
  </div>
</template>

<style scoped>
.wizard {
  max-width: 960px;
}
.stepper {
  display: flex;
  list-style: none;
  padding: 0;
  margin: 0 0 var(--space-xl);
  gap: var(--space-md);
}
.stepper li {
  flex: 1;
  display: flex;
  align-items: center;
  gap: 10px;
  color: var(--color-text-tertiary);
  font-size: var(--text-sm);
  border-bottom: 2px solid var(--color-border);
  padding-bottom: 10px;
}
.stepper li.on {
  color: var(--color-text);
  border-color: var(--color-accent);
  font-weight: 600;
}
.stepper li.done {
  color: var(--color-accent);
  border-color: var(--color-accent-border);
}
.dot {
  display: inline-grid;
  place-items: center;
  width: 22px;
  height: 22px;
  border-radius: 50%;
  background: var(--color-border-light);
  font-size: var(--text-xs);
}
.on .dot,
.done .dot {
  background: var(--color-accent);
  color: #fff;
}
@media (max-width: 768px) {
  .stepper .lbl {
    display: none;
  }
}
</style>
