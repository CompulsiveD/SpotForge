import { describe, expect, it } from 'vitest'
import { createSSRApp } from 'vue'
import { renderToString } from 'vue/server-renderer'
import ResourceLink from '../components/ResourceLink.vue'
import { clusterResourceId, portalUrl } from './portal'

const scope = '/subscriptions/12345678-1234-1234-1234-123456789abc/resourceGroups/rg-spotforge'

describe('Azure resource links', () => {
  it('links known resource groups and nested ARM resources to the public portal', () => {
    expect(portalUrl(scope)).toBe(`https://portal.azure.com/#resource${scope}/overview`)
    expect(portalUrl(`${scope}/providers/Microsoft.ContainerService/managedClusters/sf-job`)).toContain('/managedClusters/sf-job/overview')
  })

  it.each([undefined, 'javascript:alert(1)', 'https://other.invalid/', `${scope}?token=secret`, `${scope}/../secrets`, `${scope}/providers/Microsoft.Storage/storageAccounts/a#token`])('does not turn unsafe or unknown IDs into links: %s', value => {
    expect(portalUrl(value)).toBeNull()
  })

  it('uses cluster metadata and known subscription rather than a guessed resource group', () => {
    const cluster = { name: 'sf-job', resourceGroup: 'actual-compute-rg', region: 'eastus2', status: 'Ready', nap: false }
    const job = { cluster }
    expect(clusterResourceId(job, { computeResourceGroup: scope })).toBe(scope.replace('rg-spotforge', 'actual-compute-rg') + '/providers/Microsoft.ContainerService/managedClusters/sf-job')
    expect(clusterResourceId(job)).toBeUndefined()
  })

  it('opens portal links safely and leaves unavailable resources as plain text', async () => {
    const linked = await renderToString(createSSRApp(ResourceLink, { resourceId: scope }))
    expect(linked).toContain('target="_blank"')
    expect(linked).toContain('rel="noopener noreferrer"')
    expect(await renderToString(createSSRApp(ResourceLink, { resourceId: 'invalid' }))).not.toContain('<a')
  })
})
