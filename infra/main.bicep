targetScope = 'subscription'

@minLength(1)
@maxLength(64)
@description('Workshop/environment name; with the subscription and location it derives the resource suffix.')
param environmentName string = 'spotforge'
param location string = deployment().location
param principalId string = ''
@allowed(['User', 'Group', 'ServicePrincipal'])
param principalType string = 'User'
param apiExists bool = false
param webExists bool = false
@secure()
param labPin string
// Portal deployments generate fresh 64-hex secrets per deployment; azd always passes its persisted values.
@secure()
param authSecret string = toLower(replace('${newGuid()}${newGuid()}', '-', ''))
@secure()
param proxySharedSecret string = toLower(replace('${newGuid()}${newGuid()}', '-', ''))
@secure()
param hfToken string = ''
@allowed(['pin', 'easyauth'])
param authMode string = 'pin'
param enableEasyAuth bool = false
@description('EasyAuth requires an existing non-zero Entra application client GUID.')
param entraClientId string = '00000000-0000-0000-0000-000000000000'
@secure()
param entraClientSecret string = ''
@description('EasyAuth requires the attendee non-zero Entra user object GUID, not a UPN or client ID.')
param allowedPrincipalId string = '00000000-0000-0000-0000-000000000000'
@description('Comma-separated regions; empty uses the API default region list.')
param candidateRegions string = ''
@minValue(1)
param maxClusterTtlMinutes int = 120
@minValue(1)
param schedulerIntervalSeconds int = 300
@minValue(1)
param reaperIntervalSeconds int = 300
@description('Build the API, web and worker images inside Azure from sourceRepoUrl (portal path). azd passes false and builds via its hooks/services.')
param deployImagesFromSource bool = true
@description('Public Git repository cloned by the in-Azure image build.')
param sourceRepoUrl string = 'https://github.com/CompulsiveD/SpotForge.git'
@description('Branch, tag or commit of sourceRepoUrl to build.')
param sourceRef string = 'main'
@description('Also build the optional CUDA worker image (spotforge-worker:v1-cuda).')
param buildCudaWorker bool = false
@description('Tag for API/web images built from source; a new tag per deployment forces a rebuild.')
param imageTag string = utcNow('yyyyMMddHHmmss')

func isNonzeroGuid(value string) bool => length(value) == 36 && value != '00000000-0000-0000-0000-000000000000' && empty(filter(range(0, length(value)), i => !contains(contains([8, 13, 18, 23], i) ? '-' : '0123456789abcdef', toLower(substring(value, i, 1)))))

var suffix = take(uniqueString(subscription().id, environmentName, location), 4)
var easyAuthEnabled = enableEasyAuth || authMode == 'easyauth'

resource controlGroup 'Microsoft.Resources/resourceGroups@2025-04-01' = {
  name: 'rg-spotforge-${suffix}'
  location: location
  tags: {
    SecurityControl: 'Ignore'
    'azd-env-name': environmentName
  }
}
resource computeGroup 'Microsoft.Resources/resourceGroups@2025-04-01' = {
  name: 'rg-spotforge-compute-${suffix}'
  location: location
  tags: {
    SecurityControl: 'Ignore'
    'azd-env-name': environmentName
  }
}

// Read the previous image outside the deployment module that updates the app.
resource existingBackend 'Microsoft.App/containerApps@2025-01-01' existing = if (apiExists) {
  scope: controlGroup
  name: 'spotforge-api-${suffix}'
}
resource existingFrontend 'Microsoft.App/containerApps@2025-01-01' existing = if (webExists) {
  scope: controlGroup
  name: 'spotforge-web-${suffix}'
}
var bootstrapImage = 'mcr.microsoft.com/dotnet/samples:aspnetapp'

module data 'modules/data.bicep' = {
  name: 'spotforge-data'
  scope: controlGroup
  params: {
    location: location
    suffix: suffix
  }
}
module monitoring 'modules/monitoring.bicep' = {
  name: 'spotforge-monitoring'
  scope: controlGroup
  params: {
    location: location
    suffix: suffix
  }
}
module registry 'modules/registry.bicep' = {
  name: 'spotforge-acr'
  scope: controlGroup
  params: {
    location: location
    suffix: suffix
  }
}
module localDataAccess 'modules/data-access.bicep' = if (!empty(principalId)) {
  name: 'spotforge-local-data-access'
  scope: controlGroup
  params: {
    storageAccountName: data.outputs.storageAccountName
    cosmosAccountName: data.outputs.cosmosAccountName
    principalId: principalId
    principalType: principalType
  }
}
module localSubscriptionAccess 'modules/subscription-access.bicep' = if (!empty(principalId)) {
  name: 'spotforge-local-subscription-access'
  params: {
    principalId: principalId
    principalType: principalType
  }
}
module identities 'modules/identity.bicep' = {
  name: 'spotforge-identities'
  scope: controlGroup
  params: {
    location: location
    suffix: suffix
  }
  dependsOn: [
    data
    monitoring
    registry
  ]
}
module computeAccess 'modules/compute-access.bicep' = {
  name: 'spotforge-compute-access'
  scope: computeGroup
  params: {
    principalId: identities.outputs.controlPrincipalId
  }
}
module controlSubscriptionAccess 'modules/subscription-access.bicep' = {
  name: 'spotforge-control-subscription-access'
  params: {
    principalId: identities.outputs.controlPrincipalId
  }
}
// Portal path only: builds all images in ACR from Git before the apps are created.
module buildImages 'modules/build-images.bicep' = if (deployImagesFromSource) {
  name: 'spotforge-build-images'
  scope: controlGroup
  params: {
    location: location
    suffix: suffix
    sourceRepoUrl: sourceRepoUrl
    sourceRef: sourceRef
    buildCudaWorker: buildCudaWorker
    imageTag: imageTag
  }
  dependsOn: [
    registry
  ]
}
module apps 'modules/apps.bicep' = {
  name: 'spotforge-apps'
  scope: controlGroup
  params: {
    location: location
    suffix: suffix
    apiExists: apiExists
    webExists: webExists
    imagesFromSource: deployImagesFromSource
    apiImage: deployImagesFromSource
      ? buildImages!.outputs.apiImage
      : (apiExists ? existingBackend!.properties.template.containers[0].image : bootstrapImage)
    webImage: deployImagesFromSource
      ? buildImages!.outputs.webImage
      : (webExists ? existingFrontend!.properties.template.containers[0].image : bootstrapImage)
    bootstrapImage: bootstrapImage
    easyAuthEnabled: easyAuthEnabled
    entraClientId: !easyAuthEnabled || isNonzeroGuid(trim(entraClientId))
      ? trim(entraClientId)
      : fail('EasyAuth requires entraClientId to be a valid non-zero Entra application GUID.')
    allowedPrincipalId: !easyAuthEnabled || isNonzeroGuid(trim(allowedPrincipalId))
      ? trim(allowedPrincipalId)
      : fail('EasyAuth requires allowedPrincipalId to be a valid non-zero attendee Entra user object GUID.')
    entraClientSecret: !easyAuthEnabled || !empty(trim(entraClientSecret))
      ? entraClientSecret
      : fail('EasyAuth requires a nonempty entraClientSecret.')
    labPin: labPin
    authSecret: authSecret
    proxySharedSecret: proxySharedSecret
    hfToken: hfToken
    candidateRegions: candidateRegions
    maxClusterTtlMinutes: maxClusterTtlMinutes
    schedulerIntervalSeconds: schedulerIntervalSeconds
    reaperIntervalSeconds: reaperIntervalSeconds
  }
  dependsOn: [
    identities
    computeAccess
    controlSubscriptionAccess
  ]
}

output AZURE_LOCATION string = location
output AZURE_TENANT_ID string = subscription().tenantId
output AZURE_RESOURCE_GROUP string = controlGroup.name
output AZURE_CONTAINER_REGISTRY_ENDPOINT string = registry.outputs.acrLoginServer
output AZURE_CONTAINER_REGISTRY_NAME string = registry.outputs.acrName
output AZURE_CONTAINER_APPS_ENVIRONMENT_NAME string = apps.outputs.environmentName
output SPOTFORGE_SUFFIX string = suffix
output SPOTFORGE_COMPUTE_RG string = computeGroup.name
output SPOTFORGE_WEB_URL string = apps.outputs.frontendUrl
output SPOTFORGE_API_APP_NAME string = apps.outputs.backendAppName
output SPOTFORGE_WEB_APP_NAME string = apps.outputs.frontendAppName
output AZURE_COSMOS_ENDPOINT string = data.outputs.cosmosEndpoint
output AZURE_COSMOS_ACCOUNT_NAME string = data.outputs.cosmosAccountName
output AZURE_STORAGE_ACCOUNT_NAME string = data.outputs.storageAccountName
output SPOTFORGE_LOG_ANALYTICS_WORKSPACE_ID string = monitoring.outputs.logAnalyticsWorkspaceId
output SPOTFORGE_CONTROL_IDENTITY_CLIENT_ID string = identities.outputs.controlIdentityClientId
output SPOTFORGE_AKS_IDENTITY_CLIENT_ID string = identities.outputs.aksIdentityClientId
output SPOTFORGE_KUBELET_IDENTITY_CLIENT_ID string = identities.outputs.kubeletIdentityClientId
output SPOTFORGE_WORKER_IDENTITY_CLIENT_ID string = identities.outputs.workerIdentityClientId
@description('Button path: ACR run that builds the arm64 worker in the background (az acr task show-run -r <acr> --run-id <id>).')
output SPOTFORGE_ARM64_BUILD_RUN_ID string = deployImagesFromSource ? buildImages!.outputs.workerArm64RunId : ''
