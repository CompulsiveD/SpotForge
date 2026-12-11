<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { api } from '../services/api'
import type { WorkItem } from '../types'
import { archLabel, formatDateTime, formatMs, formatPricePerHour, shortId, taskLabel } from '../utils/format'
import AuthImage from './AuthImage.vue'
import Sparkline from './Sparkline.vue'
import ElapsedTime from './ElapsedTime.vue'

const props = defineProps<{ item: WorkItem }>()
const emit = defineEmits<{ close: [] }>()

const output = ref<unknown>(null)
const rawText = ref('')
const outputError = ref('')
const zoom = ref(false)
const outputLoading = ref(false)
const outputStartedAt = ref<number | null>(null)

const isImage = computed(() => props.item.taskType === 'image-generation')
const hasOutput = computed(() => props.item.status === 'completed' && !!props.item.outputBlob)

const ctrl = new AbortController()

onMounted(async () => {
  window.addEventListener('keydown', onKey)
  if (!hasOutput.value || isImage.value) return
  outputLoading.value = true
  outputStartedAt.value = Date.now()
  try {
    rawText.value = await api.fetchOutputText(props.item.jobId, props.item.id, ctrl.signal)
    try {
      output.value = JSON.parse(rawText.value)
    } catch {
      output.value = null
    }
  } catch (e) {
    if (!ctrl.signal.aborted) outputError.value = e instanceof Error ? e.message : String(e)
  } finally {
    outputLoading.value = false
  }
})
onBeforeUnmount(() => {
  ctrl.abort()
  window.removeEventListener('keydown', onKey)
})

function onKey(e: KeyboardEvent) {
  if (e.key === 'Escape') {
    if (zoom.value) zoom.value = false
    else emit('close')
  }
}

const out = computed(() => (output.value ?? {}) as Record<string, unknown>)
const vector = computed(() => (Array.isArray(out.value.vector) ? (out.value.vector as number[]) : []))
const prompt = computed(() => (typeof props.item.input.prompt === 'string' ? props.item.input.prompt : ''))
const retries = computed(() => Math.max(0, props.item.attempts - 1))

const rows = computed(() => [
  ['Status', props.item.status],
  ['Model', props.item.modelId],
  ['Region', props.item.region],
  ['VM SKU', props.item.vmSize],
  ['Architecture', props.item.architecture ? archLabel(props.item.architecture) : undefined],
  ['Priority', props.item.priority],
  ['Spot price at run', props.item.spotPricePerHour != null ? formatPricePerHour(props.item.spotPricePerHour) : undefined],
  ['Inference time', props.item.inferenceMs != null ? formatMs(props.item.inferenceMs) : undefined],
  ['Attempts', `${props.item.attempts} (${retries.value} ${retries.value === 1 ? 'retry' : 'retries'})`],
  ['Node', props.item.nodeName],
  ['Pod', props.item.podName],
  ['Started', props.item.startedAt ? formatDateTime(props.item.startedAt) : undefined],
  ['Completed', props.item.completedAt ? formatDateTime(props.item.completedAt) : undefined],
])
</script>

<template>
  <div class="overlay" role="dialog" aria-modal="true" aria-label="Provenance card" @click.self="emit('close')">
    <div class="card pc">
      <header>
        <div>
          <h2>{{ taskLabel(item.taskType) }} #{{ item.index }}</h2>
          <p class="hint mono">item {{ shortId(item.id) }} · job {{ shortId(item.jobId) }}</p>
        </div>
        <button class="btn small ghost" aria-label="Close" @click="emit('close')">✕</button>
      </header>

      <div class="body">
        <div class="left">
          <button v-if="isImage && hasOutput" class="img" title="Click to enlarge" @click="zoom = true">
            <AuthImage :job-id="item.jobId" :item-id="item.id" :alt="prompt || 'Output'" eager />
          </button>
          <div v-else-if="hasOutput" class="viewer">
            <p v-if="outputLoading" class="muted" role="status">Reading the saved output from Blob Storage… <ElapsedTime :start="outputStartedAt" running /></p>
            <template v-if="outputError"><p class="banner error">{{ outputError }}</p></template>
            <template v-else-if="item.taskType === 'embeddings' && vector.length">
              <p class="muted">{{ out.dimensions ?? vector.length }} dimensions · norm {{ typeof out.norm === 'number' ? out.norm.toFixed(4) : '—' }}</p>
              <Sparkline :values="vector.slice(0, 128)" :width="360" :height="60" :fill="false" label="First 128 dimensions" />
              <pre>[{{ vector.slice(0, 12).map((v) => v.toFixed(4)).join(', ') }}, …]</pre>
            </template>
            <template v-else-if="item.taskType === 'audio-transcription' && typeof out.text === 'string'">
              <h4>Transcript</h4>
              <p class="transcript">{{ out.text }}</p>
              <template v-if="out.reference"><h4>Reference</h4><p class="transcript muted">{{ out.reference }}</p></template>
            </template>
            <pre v-else>{{ output ? JSON.stringify(output, null, 2) : rawText || 'Loading…' }}</pre>
          </div>
          <div v-else class="viewer">
            <p class="muted">No output ({{ item.status }}).</p>
            <p v-if="item.error" class="banner error">{{ item.error }}</p>
          </div>

          <h4>Input</h4>
          <pre>{{ JSON.stringify(item.input, null, 2) }}</pre>
          <template v-if="item.outputPreview && !isImage"><h4>Preview</h4><p class="transcript">{{ item.outputPreview }}</p></template>
        </div>

        <dl class="right">
          <template v-for="[k, v] in rows" :key="k">
            <template v-if="v !== undefined && v !== ''">
              <dt>{{ k }}</dt>
              <dd>{{ v }}</dd>
            </template>
          </template>
        </dl>
      </div>
    </div>

    <div v-if="zoom" class="zoom" @click="zoom = false">
      <AuthImage :job-id="item.jobId" :item-id="item.id" :alt="prompt" eager class="zimg" />
    </div>
  </div>
</template>

<style scoped>
.overlay {
  position: fixed;
  inset: 0;
  background: var(--color-overlay);
  display: grid;
  place-items: center;
  z-index: 100;
  padding: var(--space-md);
}
.pc {
  width: 100%;
  max-width: 860px;
  max-height: 92vh;
  overflow-y: auto;
  box-shadow: var(--shadow-lg);
}
header {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  margin-bottom: var(--space-md);
}
.body {
  display: grid;
  grid-template-columns: minmax(0, 1.4fr) minmax(0, 1fr);
  gap: var(--space-lg);
}
.img {
  border: 0;
  padding: 0;
  width: 100%;
  aspect-ratio: 1;
  border-radius: var(--radius-md);
  overflow: hidden;
  cursor: zoom-in;
  background: none;
}
h4 {
  font-size: var(--text-xs);
  text-transform: uppercase;
  letter-spacing: 0.05em;
  color: var(--color-text-secondary);
  margin: var(--space-md) 0 4px;
}
pre {
  margin: 0;
  padding: 10px;
  background: var(--color-surface-hover);
  border-radius: var(--radius-md);
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  overflow: auto;
  max-height: 220px;
  white-space: pre-wrap;
  word-break: break-word;
}
.transcript {
  font-size: var(--text-sm);
}
.right {
  display: grid;
  grid-template-columns: max-content 1fr;
  gap: 6px var(--space-md);
  align-content: start;
  margin: 0;
  font-size: var(--text-sm);
}
dt {
  color: var(--color-text-secondary);
}
dd {
  margin: 0;
  overflow-wrap: anywhere;
}
.zoom {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.88);
  display: grid;
  place-items: center;
  z-index: 110;
  cursor: zoom-out;
}
.zimg {
  width: min(92vw, 92vh);
  height: min(92vw, 92vh);
}
@media (max-width: 768px) {
  .body {
    grid-template-columns: 1fr;
  }
}
</style>
