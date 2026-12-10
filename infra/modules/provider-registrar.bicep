targetScope = 'subscription'

@description('Principal ID of the portal-path deploy identity (spotforge-deploy-<suffix>).')
param principalId string

// Runtime providers that SpotForge's API needs but ARM does not auto-register (no template resources use them).
var namespaces = [
  'Microsoft.ContainerService'
  'Microsoft.Compute'
  'Microsoft.Insights'
  'Microsoft.OperationsManagement'
  'Microsoft.ContainerInstance'
  'Microsoft.Network'
]

resource registrar 'Microsoft.Authorization/roleDefinitions@2022-04-01' = {
  name: guid(subscription().id, 'spotforge-provider-registrar')
  properties: {
    // Custom role names are tenant-unique, so include the subscription ID.
    roleName: 'SpotForge Provider Registrar (${subscription().subscriptionId})'
    description: 'Registers only the resource providers SpotForge needs at runtime.'
    type: 'CustomRole'
    assignableScopes: [
      subscription().id
    ]
    permissions: [
      {
        actions: concat(map(namespaces, ns => '${ns}/register/action'), [
          'Microsoft.Resources/subscriptions/providers/read'
        ])
        notActions: []
      }
    ]
  }
}

resource assignment 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(subscription().id, principalId, registrar.id)
  properties: {
    principalId: principalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: registrar.id
  }
}

output providerNamespaces array = namespaces
