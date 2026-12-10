param location string
param suffix string

resource acr 'Microsoft.ContainerRegistry/registries@2025-04-01' = {
  name: 'spotforgeacr${suffix}'
  location: location
  sku: {
    name: 'Standard'
  }
  properties: {
    adminUserEnabled: false
    anonymousPullEnabled: false
    // AcrPull requires the default RBAC registry permissions mode, not ABAC.
    policies: {
      azureADAuthenticationAsArmPolicy: {
        status: 'enabled'
      }
    }
  }
}
output acrName string = acr.name
output acrLoginServer string = acr.properties.loginServer
