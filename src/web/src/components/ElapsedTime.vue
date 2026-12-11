<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { formatDurationSeconds } from '../utils/format'

const props = withDefaults(defineProps<{
  start?: string | number | null
  end?: string | number | null
  running?: boolean
  label?: string
  prominent?: boolean
}>(), { label: 'Elapsed', running: false, prominent: false })
const now = ref(Date.now())
let clock: ReturnType<typeof setInterval> | undefined
onMounted(() => watch(() => props.running, running => {
  if (clock) clearInterval(clock)
  clock = undefined
  if (running) {
    now.value = Date.now()
    clock = setInterval(() => { now.value = Date.now() }, 1000)
  }
}, { immediate: true }))
onBeforeUnmount(() => { if (clock) clearInterval(clock) })
const parsed = (value: string | number | null | undefined) => typeof value === 'number' ? value : value ? Date.parse(value) : NaN
const seconds = computed(() => {
  const start = parsed(props.start)
  const end = props.end != null ? parsed(props.end) : props.running ? now.value : NaN
  return Number.isFinite(start) && Number.isFinite(end) ? Math.max(0, (end - start) / 1000) : null
})
</script>

<template>
  <div class="elapsed-time" :class="{ prominent, ticking: running }" role="timer" :aria-label="label">
    <span>{{ label }}</span><strong>{{ formatDurationSeconds(seconds) }}</strong>
  </div>
</template>

<style scoped>
.elapsed-time { display: inline-flex; gap: 8px; align-items: baseline; color: var(--color-text-secondary); font-size: var(--text-xs); }
.elapsed-time strong { color: var(--color-text); font-family: var(--font-mono); font-size: var(--text-base); font-variant-numeric: tabular-nums; white-space: nowrap; }
.prominent { flex-direction: column; align-items: flex-start; gap: 0; padding: 10px 16px; border: 1px solid var(--color-accent-border); border-radius: var(--radius-md); background: var(--color-accent-light); }
.prominent > span { text-transform: uppercase; letter-spacing: 0.08em; font-size: 10px; }
.prominent strong { font-size: clamp(24px, 3vw, 36px); letter-spacing: -0.04em; line-height: 1.25; }
.ticking strong { color: var(--color-accent); }
</style>
