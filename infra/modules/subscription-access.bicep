targetScope = 'subscription'
param principalId string
@allowed(['User', 'Group', 'ServicePrincipal'])
param principalType string = 'ServicePrincipal'

var roles = [
  'acdd72a7-3385-48ef-bd42-f606fba81ae7' // Reader (includes Compute quota/usage reads)
  'e82342c9-ac7f-422b-af64-e426d2e12b2d' // Compute Recommendations Role
]
// Recreated identities have new principal IDs even when subscription assignments survive cleanup.
resource access 'Microsoft.Authorization/roleAssignments@2022-04-01' = [for role in roles: {
  name: guid(subscription().id, principalId, role)
  properties: {
    principalId: principalId
    principalType: principalType
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', role)
  }
}]
