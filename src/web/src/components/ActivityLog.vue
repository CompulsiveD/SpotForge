<script setup lang="ts">
import { computed } from 'vue'
import type { ActivityState } from '../composables/useActivity'
import { formatTime } from '../utils/format'
import ElapsedTime from './ElapsedTime.vue'

const props = withDefaults(defineProps<{ activity: ActivityState; title?: string }>(), { title: 'Activity' })
const roots = computed(() => props.activity.steps.filter(step => !step.parentId))
const statusLabel = computed(() => props.activity.status === 'running' ? 'In progress' : props.activity.status === 'failed' ? 'Needs attention' : 'Finished')
const children = (id: string) => props.activity.steps.filter(step => step.parentId === id)
</script>

<template>
  <section v-if="activity.status !== 'idle'" class="activity-log" :aria-label="title" :aria-busy="activity.status === 'running'">
    <header>
      <div><h3>{{ title }}</h3><span class="activity-status" role="status"><i :class="activity.status" aria-hidden="true" />{{ statusLabel }} <span v-if="activity.status === 'completed'">· {{ roots.length }} steps</span></span></div>
      <ElapsedTime :start="activity.startedAt" :end="activity.finishedAt" :running="activity.status === 'running'" prominent />
    </header>
    <ol class="step-log">
      <li v-for="step in roots" :key="step.id">
        <details :class="step.status">
          <summary>
            <span class="step-indicator" aria-hidden="true">{{ step.status === 'completed' ? '✓' : step.status === 'failed' ? '!' : step.status === 'warning' ? '!' : '↻' }}</span>
            <strong>{{ step.label }}</strong>
            <span class="step-state">{{ step.status === 'running' ? 'Running' : step.status === 'completed' ? 'Done' : step.status === 'warning' ? 'Check details' : 'Failed' }}</span>
            <span v-if="children(step.id).length" class="detail-count">{{ children(step.id).length }} details</span>
            <span class="expand" aria-hidden="true">⌄</span>
          </summary>
          <div class="step-detail">
            <p v-if="step.detail">{{ step.detail }}</p>
            <time :datetime="step.timestamp">Updated {{ formatTime(step.timestamp) }}</time>
            <ol v-if="children(step.id).length">
              <li v-for="child in children(step.id)" :key="child.id" :class="child.status">
                <span class="child-state">{{ child.status === 'running' ? 'Running' : child.status === 'completed' ? 'Done' : child.status === 'warning' ? 'Warning' : 'Failed' }}</span>
                <div><strong>{{ child.label }}</strong><p v-if="child.detail">{{ child.detail }}</p></div>
              </li>
            </ol>
          </div>
        </details>
      </li>
    </ol>
    <p class="log-hint">Expand a step to see its details. Times measure observed activity, not an estimated finish time.</p>
  </section>
</template>

<style scoped>
.activity-log { padding: 18px; border: 1px solid var(--color-border); border-radius: var(--radius-lg); background: var(--color-surface); margin-bottom: var(--space-md); }
header { display: flex; justify-content: space-between; align-items: center; gap: 16px; margin-bottom: 14px; }
h3 { font-size: var(--text-base); }
.activity-status { display: flex; align-items: center; gap: 7px; color: var(--color-text-secondary); font-size: var(--text-xs); margin-top: 5px; }
.activity-status i { width: 7px; height: 7px; border-radius: 50%; background: var(--color-accent); }
.activity-status i.running { animation: status-glow 1.6s ease-in-out infinite; }
.activity-status i.failed { background: var(--color-danger); }
.step-log { list-style: none; margin: 0; padding: 0; max-height: 350px; overflow: auto; }
.step-log > li + li { margin-top: 6px; }
details { border: 1px solid var(--color-border); border-radius: 8px; overflow: hidden; }
summary { display: flex; align-items: center; gap: 9px; padding: 10px 12px; cursor: pointer; list-style: none; font-size: var(--text-sm); }
summary::-webkit-details-marker { display: none; }
summary:focus-visible { outline: 2px solid var(--color-accent); outline-offset: -2px; }
summary > strong { flex: 1; font-weight: 500; overflow-wrap: anywhere; }
.step-indicator { display: grid; place-items: center; width: 22px; height: 22px; flex-shrink: 0; border-radius: 50%; background: var(--color-accent-light); color: var(--color-accent); }
.running .step-indicator { animation: status-glow 1.6s ease-in-out infinite; }
.warning > summary .step-indicator, .warning .child-state { color: var(--color-warn); background: var(--color-warn-light); }
.failed > summary .step-indicator, .failed .child-state { color: var(--color-danger); background: var(--color-danger-light); }
.step-state, .detail-count { font-size: 10px; color: var(--color-text-secondary); white-space: nowrap; }
.expand { color: var(--color-accent); transition: transform 0.15s; }
details[open] .expand { transform: rotate(180deg); }
.step-detail { padding: 0 12px 12px 43px; font-size: var(--text-xs); color: var(--color-text-secondary); overflow-wrap: anywhere; }
.step-detail time { display: block; font-size: 10px; margin-top: 5px; opacity: 0.8; }
.step-detail ol { list-style: none; padding: 0; margin: 10px 0 0; display: grid; gap: 9px; }
.step-detail li { display: flex; align-items: baseline; gap: 9px; padding: 8px; border-radius: 6px; background: var(--color-surface-hover); }
.step-detail li strong { color: var(--color-text); font-weight: 500; }
.step-detail li p { margin-top: 3px; }
.child-state { font-size: 9px; color: var(--color-accent); white-space: nowrap; min-width: 40px; }
.log-hint { font-size: 10px; color: var(--color-text-secondary); margin-top: 10px; }
@keyframes status-glow { 50% { opacity: 0.4; } }
@media (max-width: 600px) {
  .activity-log { padding: 12px; }
  summary { gap: 6px; flex-wrap: wrap; }
  .detail-count { display: none; }
  .step-detail { padding-left: 12px; }
}
@media (prefers-reduced-motion: reduce) {
  .activity-log * { animation: none !important; transition: none !important; }
}
</style>
