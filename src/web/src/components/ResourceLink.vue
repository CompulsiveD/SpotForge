<script setup lang="ts">
import { computed } from 'vue'
import { portalUrl } from '../utils/portal'
const props = defineProps<{ resourceId?: string }>()
const href = computed(() => portalUrl(props.resourceId))
</script>

<template>
  <a v-if="href" :href="href" target="_blank" rel="noopener noreferrer" class="resource-link" title="Open resource in Azure portal"><slot /><span aria-hidden="true"> ↗</span><span class="sr-only"> (opens Azure portal in a new tab)</span></a>
  <span v-else><slot /></span>
</template>

<style scoped>
.resource-link { position: relative; color: var(--color-accent); text-decoration: none; }
.resource-link:hover { text-decoration: underline; }
.resource-link:focus-visible { outline: 2px solid var(--color-accent); outline-offset: 3px; }
.sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
</style>
