<script setup lang="ts">
import { computed } from 'vue'

const props = withDefaults(
  defineProps<{
    values: number[]
    width?: number
    height?: number
    color?: string
    fill?: boolean
    label?: string
  }>(),
  { width: 160, height: 36, color: 'var(--color-accent)', fill: true, label: 'trend' },
)

const pts = computed(() => {
  const v = props.values
  if (v.length < 2) return []
  const min = Math.min(...v)
  const max = Math.max(...v)
  const span = max - min || 1
  const pad = 2
  return v.map((y, i) => [
    pad + (i / (v.length - 1)) * (props.width - pad * 2),
    props.height - pad - ((y - min) / span) * (props.height - pad * 2),
  ])
})
const line = computed(() => pts.value.map(([x, y]) => `${x!.toFixed(1)},${y!.toFixed(1)}`).join(' '))
const area = computed(() =>
  pts.value.length
    ? `${pts.value[0]![0]},${props.height} ${line.value} ${pts.value[pts.value.length - 1]![0]},${props.height}`
    : '',
)
</script>

<template>
  <svg
    :viewBox="`0 0 ${width} ${height}`"
    :width="width"
    :height="height"
    preserveAspectRatio="none"
    role="img"
    :aria-label="label"
    class="spark"
  >
    <template v-if="pts.length">
      <polygon v-if="fill" :points="area" :fill="color" opacity="0.12" />
      <polyline :points="line" fill="none" :stroke="color" stroke-width="1.6" stroke-linejoin="round" />
    </template>
    <line v-else x1="0" :y1="height - 2" :x2="width" :y2="height - 2" stroke="var(--color-border)" stroke-dasharray="3 3" />
  </svg>
</template>

<style scoped>
.spark {
  display: block;
  max-width: 100%;
}
</style>
