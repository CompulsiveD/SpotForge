param location string
param suffix string

resource control 'Microsoft.ManagedIdentity/userAssignedIdentities@2024-11-30' = {
  name: 'spotforge-control-${suffix}'
  location: location
}
resource aks 'Microsoft.ManagedIdentity/userAssignedIdentities@2024-11-30' = {
  name: 'spotforge-aks-${suffix}'
  location: location
}
resource kubelet 'Microsoft.ManagedIdentity/userAssignedIdentities@2024-11-30' = {
  name: 'spotforge-kubelet-${suffix}'
  location: location
}
resource worker 'Microsoft.ManagedIdentity/userAssignedIdentities@2024-11-30' = {
  name: 'spotforge-worker-${suffix}'
  location: location
}
resource web 'Microsoft.ManagedIdentity/userAssignedIdentities@2024-11-30' = {
  name: 'spotforge-web-${suffix}'
  location: location
}
module dataAccess 'data-access.bicep' = [for (identityName, i) in ['control', 'worker']: {
  name: 'spotforge-${identityName}-data-access'
  params: {
    storageAccountName: 'spotforge${suffix}'
    cosmosAccountName: 'spotforge-cosmos-${suffix}'
    principalId: i == 0 ? control.properties.principalId : worker.properties.principalId
  }
}]
var identityOperatorRole = subscriptionResourceId('Microsoft.Authorization/roleDefinitions', 'f1a07417-d97a-45cb-824c-7a7467783830')
resource controlAksOperator 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(aks.id, control.id, identityOperatorRole)
  scope: aks
  properties: {
    principalId: control.properties.principalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: identityOperatorRole
  }
}
resource controlKubeletOperator 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(kubelet.id, control.id, identityOperatorRole)
  scope: kubelet
  properties: {
    principalId: control.properties.principalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: identityOperatorRole
  }
}
resource aksKubeletOperator 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(kubelet.id, aks.id, identityOperatorRole)
  scope: kubelet
  properties: {
    principalId: aks.properties.principalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: identityOperatorRole
  }
}
resource workerIdentityContributor 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(worker.id, control.id, 'managed-identity-contributor')
  scope: worker
  properties: {
    principalId: control.properties.principalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', 'e40ec5ca-96e0-45a2-b4ff-59039f2c2b59')
  }
}
resource acr 'Microsoft.ContainerRegistry/registries@2025-04-01' existing = {
  name: 'spotforgeacr${suffix}'
}
resource logs 'Microsoft.OperationalInsights/workspaces@2025-02-01' existing = {
  name: 'spotforge-logs-${suffix}'
}
resource acrPull 'Microsoft.Authorization/roleAssignments@2022-04-01' = [for (identityName, i) in ['kubelet', 'control']: {
  name: guid(acr.id, resourceId('Microsoft.ManagedIdentity/userAssignedIdentities', 'spotforge-${identityName}-${suffix}'), '7f951dda-4ed3-4680-a7ca-43fe172d538d')
  scope: acr
  properties: {
    principalId: i == 0 ? kubelet.properties.principalId : control.properties.principalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '7f951dda-4ed3-4680-a7ca-43fe172d538d')
  }
}]
resource logsContributor 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(logs.id, control.id, 'log-analytics-contributor')
  scope: logs
  properties: {
    principalId: control.properties.principalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '92aaf0da-9dab-42b6-94a3-d43ce8d16293')
  }
}
resource webAcrPull 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(acr.id, web.id, '7f951dda-4ed3-4680-a7ca-43fe172d538d')
  scope: acr
  properties: {
    principalId: web.properties.principalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '7f951dda-4ed3-4680-a7ca-43fe172d538d')
  }
}
output controlPrincipalId string = control.properties.principalId
output controlIdentityClientId string = control.properties.clientId
output aksIdentityClientId string = aks.properties.clientId
output kubeletIdentityClientId string = kubelet.properties.clientId
output workerIdentityClientId string = worker.properties.clientId
