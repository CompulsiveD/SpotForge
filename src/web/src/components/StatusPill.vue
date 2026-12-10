<script setup lang="ts">
import { computed } from 'vue'
import type { JobStatus } from '../types'
import { STATUS_LABELS } from '../utils/format'

const props = defineProps<{ status: JobStatus }>()

const tone = computed(() => {
  switch (props.status) {
    case 'completed':
      return 'good'
    case 'failed':
      return 'bad'
    case 'cancelled':
    case 'initializing':
    case 'draft':
      return 'muted'
    case 'scheduled':
    case 'deleting':
    case 'draining':
      return 'warn'
    default:
      return ''
  }
})
</script>

<template>
  <span class="pill" :class="tone">{{ STATUS_LABELS[status] ?? status }}</span>
</template>
