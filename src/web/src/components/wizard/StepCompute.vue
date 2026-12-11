<script setup lang="ts">
import { computed, watch } from 'vue'
import { useWizard } from '../../composables/useWizard'
import { useSession } from '../../composables/useSession'
import type { Architecture } from '../../types'
import { ARCH_LABELS } from '../../utils/format'

const emit = defineEmits<{ next: []; back: [] }>()
const w = useWizard()
const f = w.form
const { config } = useSession()

const archs: { id: Architecture; note: string }[] = [
  { id: 'intel', note: 'Broad availability, balanced' },
  { id: 'amd', note: 'Often the best price/performance on x86' },
  { id: 'arm64', note: 'Lowest cost; model must support ARM' },
  { id: 'gpu', note: 'Fastest for diffusion; scarcer quota' },
]

const skuOptions = computed(() => config.value?.architectures[f.architecture] ?? [])
const napAvailable = computed(() => config.value?.features.nap !== false)

watch(
  () => f.architecture,
  () => {
    f.vmSkus = f.vmSkus.filter((s) => skuOptions.value.includes(s))
  },
)

function toggle(list: string[], v: string) {
  const i = list.indexOf(v)
  if (i >= 0) list.splice(i, 1)
  else list.push(v)
}

const uncapped = computed({
  get: () => f.maxSpotPricePerHour === -1,
  set: (v: boolean) => {
    f.maxSpotPricePerHour = v ? -1 : 0.1
  },
})

const priorityLabel = computed(() =>
  f.priority <= 20 ? 'Lowest cost' : f.priority >= 80 ? 'Fastest completion' : 'Balanced',
)
</script>

<template>
  <section class="step">
    <div class="head">
      <div>
        <h2>Compute strategy</h2>
        <p class="muted">Choose where and how the ephemeral Spot cluster should run.</p>
      </div>
      <div class="seg" role="tablist">
        <button :class="{ on: f.mode === 'basic' }" role="tab" :aria-selected="f.mode === 'basic'" @click="f.mode = 'basic'">Basic</button>
        <button :class="{ on: f.mode === 'advanced' }" role="tab" :aria-selected="f.mode === 'advanced'" @click="f.mode = 'advanced'">Advanced</button>
      </div>
    </div>

    <div class="archs" role="radiogroup" aria-label="Architecture">
      <button
        v-for="a in archs"
        :key="a.id"
        class="arch"
        :class="{ active: f.architecture === a.id }"
        role="radio"
        :aria-checked="f.architecture === a.id"
        @click="f.architecture = a.id"
      >
        <strong>{{ ARCH_LABELS[a.id] }}</strong>
        <span class="muted small">{{ a.note }}</span>
      </button>
    </div>

    <div class="card prio">
      <div class="plabel">
        <span>Lowest Cost</span>
        <strong>{{ priorityLabel }}</strong>
        <span>Fastest Completion</span>
      </div>
      <input v-model.number="f.priority" type="range" min="0" max="100" step="5" aria-label="Priority" />
    </div>

    <div v-if="f.mode === 'advanced'" class="card adv">
      <div class="field wide">
        <span class="field-label">VM SKUs <span class="hint">(none selected = all {{ ARCH_LABELS[f.architecture] }} SKUs)</span></span>
        <div class="chips">
          <label v-for="s in skuOptions" :key="s" class="chip" :class="{ on: f.vmSkus.includes(s) }">
            <input type="checkbox" :checked="f.vmSkus.includes(s)" @change="toggle(f.vmSkus, s)" />
            {{ s }}
          </label>
          <span v-if="!skuOptions.length" class="muted small">No SKUs listed for this architecture.</span>
        </div>
      </div>

      <div class="field">
        <label for="maxp">Max Spot price ($/hr per node)</label>
        <input id="maxp" v-model.number="f.maxSpotPricePerHour" type="number" step="0.005" min="0" :disabled="uncapped" />
        <label class="check"><input v-model="uncapped" type="checkbox" /> Uncapped (-1, up to pay-as-you-go)</label>
      </div>

      <div class="field">
        <label for="nodes">Spot nodes: {{ f.nodeCount }}</label>
        <input id="nodes" v-model.number="f.nodeCount" type="range" min="1" max="10" step="1" />
        <span class="hint">Worker parallelism, 1–10.</span>
      </div>

      <div class="field">
        <span class="field-label">Availability zones</span>
        <div class="chips">
          <label v-for="z in ['1', '2', '3']" :key="z" class="chip" :class="{ on: f.zones.includes(z) }">
            <input type="checkbox" :checked="f.zones.includes(z)" @change="toggle(f.zones, z)" /> Zone {{ z }}
          </label>
        </div>
        <span class="hint">None selected = regional (no zone pinning).</span>
      </div>

      <div class="field wide">
        <label class="check">
          <input v-model="f.napEnabled" type="checkbox" :disabled="!napAvailable" />
          <span>Node Auto-Provisioning (Karpenter) for multi-SKU Spot fallback</span>
        </label>
        <p v-if="f.napEnabled" class="banner info small">
          NAP cannot enforce a Spot price cap. The cap is applied best-effort by only allowing SKUs whose current Spot
          price is at or below it.
        </p>
      </div>

      <div class="field wide">
        <span class="field-label">Schedule</span>
        <div class="seg inline">
          <button :class="{ on: f.scheduleType === 'immediate' }" @click="f.scheduleType = 'immediate'">Run immediately</button>
          <button :class="{ on: f.scheduleType === 'spot-window' }" @click="f.scheduleType = 'spot-window'">Wait for Spot window</button>
        </div>
      </div>

      <template v-if="f.scheduleType === 'spot-window'">
        <div class="field">
          <label for="tp">Target Spot price ($/hr per node)</label>
          <input id="tp" v-model.number="f.targetMaxPricePerHour" type="number" step="0.005" min="0" placeholder="e.g. 0.03" />
        </div>
        <div class="field">
          <label for="ms">Minimum placement score</label>
          <select id="ms" v-model="f.minPlacementScore">
            <option>High</option>
            <option>Medium</option>
            <option>Low</option>
          </select>
        </div>
        <div class="field">
          <label for="dl">Latest start (deadline)</label>
          <input id="dl" v-model="f.deadline" type="datetime-local" />
          <span class="hint">At the deadline the best available option launches; quota and price caps still apply.</span>
        </div>
      </template>
    </div>

    <p v-if="w.computeError.value" class="banner error">{{ w.computeError.value }}</p>
    <details class="card strategy-feedback">
      <summary>What happens next: check {{ config?.regions.length ?? 0 }} regions for {{ ARCH_LABELS[f.architecture] }}</summary>
      <p class="muted small">{{ priorityLabel }} ranking · {{ w.computeConfig.value.nodeCount ?? 2 }} Spot nodes per option. The next step checks quota, SKU restrictions, placement scores and prices before recommending eligible regions. No cluster is created by a region search.</p>
    </details>

    <div class="nav">
      <button class="btn" @click="emit('back')">Back</button>
      <button class="btn primary" :disabled="!!w.computeError.value" @click="emit('next')">Find best regions</button>
    </div>
  </section>
</template>

<style scoped>
.step {
  display: flex;
  flex-direction: column;
  gap: var(--space-lg);
}
.strategy-feedback summary { cursor: pointer; font-size: var(--text-sm); font-weight: 500; }
.strategy-feedback p { margin-top: 10px; }
.head {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: var(--space-md);
  flex-wrap: wrap;
}
.seg {
  display: inline-flex;
  background: var(--color-border-light);
  border-radius: var(--radius-md);
  padding: 3px;
}
.seg button {
  border: 0;
  background: transparent;
  padding: 6px 16px;
  border-radius: 8px;
  cursor: pointer;
  font-size: var(--text-sm);
}
.seg button.on {
  background: var(--color-surface);
  box-shadow: var(--shadow-sm);
  font-weight: 600;
}
.archs {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(170px, 1fr));
  gap: var(--space-md);
}
.arch {
  display: flex;
  flex-direction: column;
  gap: 4px;
  text-align: left;
  padding: var(--space-md);
  background: var(--color-surface);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-lg);
  cursor: pointer;
}
.arch.active {
  border-color: var(--color-accent);
  box-shadow: 0 0 0 3px var(--color-accent-light);
}
.small {
  font-size: var(--text-xs);
}
.plabel {
  display: flex;
  justify-content: space-between;
  font-size: var(--text-sm);
  color: var(--color-text-secondary);
  margin-bottom: var(--space-sm);
}
.plabel strong {
  color: var(--color-accent);
}
.prio input[type='range'] {
  width: 100%;
}
.adv {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
  gap: var(--space-lg);
}
.wide {
  grid-column: 1 / -1;
}
.chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 10px;
  border: 1px solid var(--color-border);
  border-radius: 999px;
  font-size: var(--text-xs);
  cursor: pointer;
  font-family: var(--font-mono);
}
.chip.on {
  background: var(--color-accent-light);
  border-color: var(--color-accent);
}
.chip input {
  margin: 0;
}
.check {
  display: flex;
  gap: 8px;
  align-items: center;
  font-size: var(--text-sm);
  cursor: pointer;
}
.nav {
  display: flex;
  justify-content: space-between;
}
</style>
