<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, computed } from 'vue'
import { api } from '../services/api'
import { useBlobUrl } from '../composables/useObjectUrl'

const props = defineProps<{ jobId: string; itemId: string; alt?: string; eager?: boolean }>()
const emit = defineEmits<{ loaded: [] }>()

const el = ref<HTMLElement | null>(null)
const visible = ref(!!props.eager)
let observer: IntersectionObserver | null = null

onMounted(() => {
  if (visible.value || !el.value || typeof IntersectionObserver === 'undefined') {
    visible.value = true
    return
  }
  observer = new IntersectionObserver(
    (entries) => {
      if (entries.some((e) => e.isIntersecting)) {
        visible.value = true
        observer?.disconnect()
      }
    },
    { rootMargin: '200px' },
  )
  observer.observe(el.value)
})
onBeforeUnmount(() => observer?.disconnect())

const key = computed(() => (visible.value ? `${props.jobId}/${props.itemId}` : null))
const { url, loading, error } = useBlobUrl(key, (_k, signal) => api.fetchOutputBlob(props.jobId, props.itemId, signal))
</script>

<template>
  <div ref="el" class="ai">
    <img v-if="url" :src="url" :alt="alt ?? 'Generated output'" @load="emit('loaded')" />
    <span v-else-if="error" class="state err">Unavailable</span>
    <span v-else-if="loading || !visible" class="state"><span class="spinner" /></span>
  </div>
</template>

<style scoped>
.ai {
  width: 100%;
  height: 100%;
  display: grid;
  place-items: center;
  background: var(--color-border-light);
}
img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}
.state {
  font-size: var(--text-xs);
  color: var(--color-text-tertiary);
}
.err {
  color: var(--color-danger);
}
</style>
