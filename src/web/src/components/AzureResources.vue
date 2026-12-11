<script setup lang="ts">
import { computed } from 'vue'
import { useSession } from '../composables/useSession'
import type { BatchJob, PortalResources } from '../types'
import { clusterResourceId, portalUrl } from '../utils/portal'
import ResourceLink from './ResourceLink.vue'
const props = defineProps<{ job?: BatchJob }>()
const { config } = useSession()
const labels: Record<keyof PortalResources, string> = {
  controlResourceGroup: 'Control plane resource group',
  computeResourceGroup: 'Compute resource group',
  storageAccount: 'Storage · queues and outputs',
  cosmosAccount: 'Cosmos DB · job state and provenance',
  containerRegistry: 'Container registry · images',
  logs: 'Log Analytics · diagnostics',
}
const links = computed(() => {
  const resources = config.value?.portalResources
  const result = (Object.keys(labels) as (keyof PortalResources)[])
    .map(key => ({ label: labels[key], id: resources?.[key] })).filter(value => portalUrl(value.id))
  const cluster = props.job && clusterResourceId(props.job, resources)
  if (cluster) result.unshift({ label: `AKS · ${props.job?.cluster?.name}`, id: cluster })
  return result
})
</script>

<template>
  <details v-if="links.length" class="azure-resources">
    <summary>Azure resources <span aria-hidden="true">↗</span></summary>
    <div class="resource-list">
      <p>Open in Azure portal. Your Azure permissions still apply.</p>
      <ResourceLink v-for="link in links" :key="link.id" :resource-id="link.id">{{ link.label }}</ResourceLink>
      <p v-if="job?.cluster?.status === 'Deleted'">The AKS cluster has been deleted; its portal page may no longer be available.</p>
    </div>
  </details>
</template>

<style scoped>
.azure-resources { position: relative; font-size: var(--text-xs); }
summary { cursor: pointer; color: var(--color-accent); padding: 6px 10px; border: 1px solid var(--color-accent-border); border-radius: 8px; list-style: none; white-space: nowrap; }
summary::-webkit-details-marker { display: none; }
.resource-list { position: absolute; right: 0; top: calc(100% + 6px); z-index: 60; width: min(320px, 80vw); display: grid; gap: 10px; padding: 16px; border: 1px solid var(--color-border); border-radius: var(--radius-md); background: var(--color-surface); box-shadow: var(--shadow-lg); color: var(--color-text); }
.resource-list p { color: var(--color-text-secondary); font-size: 10px; }
@media (max-width: 600px) {
  .resource-list { position: fixed; top: calc(var(--nav-height) + 10px); left: 16px; right: 16px; width: auto; max-height: calc(100dvh - var(--nav-height) - 32px); overflow-y: auto; }
}
</style>
