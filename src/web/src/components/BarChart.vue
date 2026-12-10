<script setup lang="ts">
import { computed } from 'vue'
import type { Bar } from '../types'

const props = defineProps<{
  title: string
  bars: Bar[]
  format: (v: number) => string
}>()

const max = computed(() => Math.max(0, ...props.bars.map((b) => b.value)) || 1)
const rowH = 26
const labelW = 150
const valueW = 70
const W = 520
const H = computed(() => Math.max(props.bars.length, 1) * rowH + 8)
const barArea = W - labelW - valueW
</script>

<template>
  <figure class="chart">
    <figcaption>{{ title }}</figcaption>
    <svg v-if="bars.length" :viewBox="`0 0 ${W} ${H}`" role="img" :aria-label="title">
      <g v-for="(b, i) in bars" :key="i" :transform="`translate(0, ${i * rowH + 4})`">
        <title>{{ b.title ?? `${b.label}: ${format(b.value)}` }}</title>
        <text :x="labelW - 8" y="14" text-anchor="end" class="lbl">{{ b.label.length > 24 ? b.label.slice(0, 23) + '…' : b.label }}</text>
        <rect :x="labelW" y="3" :width="barArea" height="14" rx="3" class="track" />
        <rect
          :x="labelW"
          y="3"
          :width="Math.max(2, (b.value / max) * barArea)"
          height="14"
          rx="3"
          :fill="b.color ?? 'var(--color-accent)'"
        />
        <text :x="labelW + barArea + 8" y="14" class="val">{{ format(b.value) }}</text>
      </g>
    </svg>
    <p v-else class="muted none">No data</p>
  </figure>
</template>

<style scoped>
.chart {
  margin: 0;
}
figcaption {
  font-size: var(--text-sm);
  font-weight: 600;
  margin-bottom: var(--space-sm);
}
svg {
  width: 100%;
  height: auto;
}
.lbl,
.val {
  font-size: 11px;
  fill: var(--color-text-secondary);
}
.val {
  fill: var(--color-text);
  font-weight: 600;
}
.track {
  fill: var(--color-border-light);
}
.none {
  font-size: var(--text-sm);
}
</style>
