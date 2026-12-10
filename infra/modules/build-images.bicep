// Portal "Deploy to Azure" path: builds every SpotForge image inside ACR from a Git context.
param location string
param suffix string
param sourceRepoUrl string
param sourceRef string
param buildCudaWorker bool
param imageTag string

var contributorRole = subscriptionResourceId('Microsoft.Authorization/roleDefinitions', 'b24988ac-6180-42a0-ab88-20f7382dd24c')

resource acr 'Microsoft.ContainerRegistry/registries@2025-04-01' existing = {
  name: 'spotforgeacr${suffix}'
}
resource deployIdentity 'Microsoft.ManagedIdentity/userAssignedIdentities@2024-11-30' = {
  name: 'spotforge-deploy-${suffix}'
  location: location
}
// az acr build/run need scheduleRun and run-log access on the registry only.
resource acrContributor 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(acr.id, deployIdentity.id, contributorRole)
  scope: acr
  properties: {
    principalId: deployIdentity.properties.principalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: contributorRole
  }
}
module providerRegistrar 'provider-registrar.bicep' = {
  name: 'spotforge-provider-registrar'
  scope: subscription()
  params: {
    principalId: deployIdentity.properties.principalId
  }
}
resource buildScript 'Microsoft.Resources/deploymentScripts@2023-08-01' = {
  name: 'spotforge-build-images-${suffix}'
  location: location
  kind: 'AzureCLI'
  identity: {
    type: 'UserAssigned'
    userAssignedIdentities: {
      '${deployIdentity.id}': {}
    }
  }
  properties: {
    // Certified image tag at least 30 days old (mcr.microsoft.com/azure-cli).
    azCliVersion: '2.92.0'
    scriptContent: loadTextContent('../scripts/build-images.sh')
    environmentVariables: [
      { name: 'ACR_NAME', value: acr.name }
      { name: 'RESOURCE_GROUP', value: resourceGroup().name }
      { name: 'SUBSCRIPTION_ID', value: subscription().subscriptionId }
      { name: 'SOURCE_REPO', value: sourceRepoUrl }
      { name: 'SOURCE_REF', value: sourceRef }
      { name: 'IMAGE_TAG', value: imageTag }
      { name: 'BUILD_CUDA', value: buildCudaWorker ? 'true' : 'false' }
      { name: 'PROVIDER_NAMESPACES', value: join(providerRegistrar.outputs.providerNamespaces, ' ') }
    ]
    timeout: 'PT90M'
    retentionInterval: 'PT2H'
    cleanupPreference: 'OnSuccess'
    forceUpdateTag: imageTag
  }
  dependsOn: [
    acrContributor
  ]
}

output deployIdentityName string = deployIdentity.name
output apiImage string = '${acr.properties.loginServer}/spotforge-api:${imageTag}'
output webImage string = '${acr.properties.loginServer}/spotforge-web:${imageTag}'
output workerImage string = '${acr.properties.loginServer}/spotforge-worker:v1'
output buildResult object = buildScript.properties.outputs
output workerArm64RunId string = buildScript.properties.outputs.?workerArm64RunId ?? ''
