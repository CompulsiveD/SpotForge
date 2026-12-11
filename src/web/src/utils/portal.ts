import type { BatchJob, PortalResources } from '../types'

export function portalUrl(resourceId?: string): string | null {
  if (!resourceId || resourceId.length > 1024 || !/^\/subscriptions\/[a-f0-9-]{36}\/resourceGroups\/[a-z0-9_.()-]+(?:\/providers\/[a-z0-9.]+(?:\/[a-z0-9_.()-]+\/[a-z0-9_.()-]+)+)?$/i.test(resourceId)) return null
  if (resourceId.split('/').some(part => part === '.' || part === '..')) return null
  return `https://portal.azure.com/#resource${resourceId.split('/').map(encodeURIComponent).join('/')}/overview`
}

export function clusterResourceId(job: Pick<BatchJob, 'cluster'>, resources?: PortalResources): string | undefined {
  if (job.cluster?.resourceId && portalUrl(job.cluster.resourceId)) return job.cluster.resourceId
  const subscription = resources?.computeResourceGroup?.match(/^\/subscriptions\/([a-f0-9-]{36})\/resourceGroups\//i)?.[1]
  if (!subscription || !job.cluster) return undefined
  const id = `/subscriptions/${subscription}/resourceGroups/${job.cluster.resourceGroup}/providers/Microsoft.ContainerService/managedClusters/${job.cluster.name}`
  return portalUrl(id) ? id : undefined
}
