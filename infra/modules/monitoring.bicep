param location string
param suffix string

resource logs 'Microsoft.OperationalInsights/workspaces@2025-02-01' = {
  name: 'spotforge-logs-${suffix}'
  location: location
  properties: {
    sku: {
      name: 'PerGB2018'
    }
    retentionInDays: 30
  }
}

output logAnalyticsWorkspaceId string = logs.id
