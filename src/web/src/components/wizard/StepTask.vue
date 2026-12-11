<script setup lang="ts">
import { useWizard } from '../../composables/useWizard'
import type { TaskType, WorkItem } from '../../types'
import { TASK_LABELS } from '../../utils/format'
import ActivityLog from '../ActivityLog.vue'

const emit = defineEmits<{ next: [] }>()
const w = useWizard()

const tasks: { id: TaskType; blurb: string; primary?: boolean; icon: string }[] = [
  { id: 'image-generation', blurb: 'Generate images from prompts with a distilled diffusion model. The showcase workload.', primary: true, icon: '🖼️' },
  { id: 'text-extraction', blurb: 'Extract structured fields from text with a compact instruction model.', icon: '📄' },
  { id: 'audio-transcription', blurb: 'Transcribe speech clips with a compact Whisper model.', icon: '🎙️' },
  { id: 'embeddings', blurb: 'Compute document or genomic embeddings.', icon: '🧬' },
]

const ready = w.ready
const stale = w.stale

function itemSummary(it: WorkItem): string {
  const i = it.input as Record<string, unknown>
  if (typeof i.prompt === 'string') return i.prompt
  if (typeof i.text === 'string') return i.text
  if (i.dataset) return `${i.dataset} · ${i.split} #${i.index}`
  return JSON.stringify(i)
}
</script>

<template>
  <section class="step">
    <h2>What do you want to run?</h2>
    <p class="muted lead">Pick a batch task, then generate a themed sample dataset to queue.</p>

    <div class="tasks" role="radiogroup" aria-label="Task">
      <button
        v-for="t in tasks"
        :key="t.id"
        class="task"
        :class="{ active: w.taskType.value === t.id, primary: t.primary }"
        role="radio"
        :aria-checked="w.taskType.value === t.id"
        @click="w.taskType.value = t.id"
      >
        <span class="ico">{{ t.icon }}</span>
        <strong>{{ TASK_LABELS[t.id] }}</strong>
        <span v-if="t.primary" class="pill">Recommended</span>
        <span class="muted blurb">{{ t.blurb }}</span>
      </button>
    </div>

    <div class="gen card">
      <div class="field">
        <label for="cnt">Items: {{ w.itemCount.value }}</label>
        <input id="cnt" v-model.number="w.itemCount.value" type="range" min="10" max="200" step="1" />
        <span class="hint">10–200 items. Fewer items finish faster and cost less.</span>
      </div>
      <div class="field">
        <label for="theme">Theme <span class="hint">(optional)</span></label>
        <input id="theme" v-model="w.theme.value" type="text" maxlength="80" placeholder="e.g. medical imaging, product design" />
      </div>
      <button class="btn primary" :disabled="w.creating.value" @click="w.createJob()">
        <span v-if="w.creating.value" class="spinner" />
        {{ w.job.value ? 'Regenerate sample data' : 'Generate sample data' }}
      </button>
      <p v-if="w.createError.value" class="banner error">{{ w.createError.value }}</p>
    </div>

    <ActivityLog :activity="w.createActivity" title="Sample data preparation" />
    <div v-if="w.job.value" class="card preview">
      <div class="phead">
        <h3>{{ w.job.value.name }}</h3>
        <span class="pill">{{ w.job.value.counts.total }} items · {{ w.job.value.status === 'draft' ? 'queued' : w.job.value.status }}</span>
      </div>
      <p v-if="stale" class="banner warn">The task, item count or theme changed — regenerate sample data to match.</p>
      <ul v-else-if="w.previewItems.value.length">
        <li v-for="it in w.previewItems.value" :key="it.id">
          <span class="idx">#{{ it.index }}</span>
          <span class="txt">{{ itemSummary(it) }}</span>
        </li>
      </ul>
      <p v-else class="muted">Items are ready. Preview unavailable.</p>
    </div>

    <div class="nav">
      <span />
      <button class="btn primary" :disabled="!ready || w.job.value?.status === 'initializing'" @click="emit('next')">Continue</button>
    </div>
  </section>
</template>

<style scoped>
.step {
  display: flex;
  flex-direction: column;
  gap: var(--space-lg);
}
.lead {
  margin-top: -12px;
}
.tasks {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
  gap: var(--space-md);
}
.task {
  text-align: left;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 6px;
  padding: var(--space-md) var(--space-lg);
  background: var(--color-surface);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-lg);
  cursor: pointer;
  transition: border-color 0.15s, box-shadow 0.15s;
}
.task:hover {
  border-color: var(--color-accent-border);
}
.task.active {
  border-color: var(--color-accent);
  box-shadow: 0 0 0 3px var(--color-accent-light);
}
.ico {
  font-size: 22px;
}
.blurb {
  font-size: var(--text-sm);
}
.gen {
  display: grid;
  gap: var(--space-md);
  max-width: 560px;
}
.phead {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: var(--space-sm);
}
.preview ul {
  list-style: none;
  padding: 0;
  margin: 0;
  display: grid;
  gap: 6px;
}
.preview li {
  display: flex;
  gap: var(--space-sm);
  font-size: var(--text-sm);
  padding: 6px 0;
  border-bottom: 1px solid var(--color-border-light);
}
.idx {
  color: var(--color-text-tertiary);
  min-width: 32px;
}
.txt {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.nav {
  display: flex;
  justify-content: space-between;
}
</style>
