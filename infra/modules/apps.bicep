param location string
param suffix string
param candidateRegions string
param maxClusterTtlMinutes int
param schedulerIntervalSeconds int
param reaperIntervalSeconds int
param apiExists bool
param webExists bool
@description('True when apiImage/webImage were built from source by build-images.bicep (portal path).')
param imagesFromSource bool = false
param apiImage string
param webImage string
param bootstrapImage string
param easyAuthEnabled bool
param entraClientId string
param allowedPrincipalId string
@secure()
param entraClientSecret string
@secure()
param labPin string
@secure()
param authSecret string
@secure()
param proxySharedSecret string
@secure()
param hfToken string

var apiBootstrapping = !imagesFromSource && (!apiExists || apiImage == bootstrapImage)
var webBootstrapping = !imagesFromSource && (!webExists || webImage == bootstrapImage)

resource control 'Microsoft.ManagedIdentity/userAssignedIdentities@2024-11-30' existing = {
  name: 'spotforge-control-${suffix}'
}
resource web 'Microsoft.ManagedIdentity/userAssignedIdentities@2024-11-30' existing = {
  name: 'spotforge-web-${suffix}'
}
resource aks 'Microsoft.ManagedIdentity/userAssignedIdentities@2024-11-30' existing = {
  name: 'spotforge-aks-${suffix}'
}
resource kubelet 'Microsoft.ManagedIdentity/userAssignedIdentities@2024-11-30' existing = {
  name: 'spotforge-kubelet-${suffix}'
}
resource worker 'Microsoft.ManagedIdentity/userAssignedIdentities@2024-11-30' existing = {
  name: 'spotforge-worker-${suffix}'
}
resource storage 'Microsoft.Storage/storageAccounts@2025-01-01' existing = {
  name: 'spotforge${suffix}'
}
resource cosmos 'Microsoft.DocumentDB/databaseAccounts@2025-04-15' existing = {
  name: 'spotforge-cosmos-${suffix}'
}
resource acr 'Microsoft.ContainerRegistry/registries@2025-04-01' existing = {
  name: 'spotforgeacr${suffix}'
}
resource logs 'Microsoft.OperationalInsights/workspaces@2025-02-01' existing = {
  name: 'spotforge-logs-${suffix}'
}
resource appEnvironment 'Microsoft.App/managedEnvironments@2025-01-01' = {
  name: 'spotforge-env-${suffix}'
  location: location
  properties: {
    appLogsConfiguration: {
      destination: 'log-analytics'
      logAnalyticsConfiguration: {
        customerId: logs.properties.customerId
        sharedKey: logs.listKeys().primarySharedKey
      }
    }
  }
}
resource backend 'Microsoft.App/containerApps@2025-01-01' = {
  name: 'spotforge-api-${suffix}'
  location: location
  tags: {
    'azd-service-name': 'api'
  }
  identity: {
    type: 'UserAssigned'
    userAssignedIdentities: {
      '${control.id}': {}
    }
  }
  properties: {
    managedEnvironmentId: appEnvironment.id
    configuration: {
      activeRevisionsMode: 'Single'
      ingress: {
        external: false
        targetPort: 3001
        transport: 'http'
        // HTTP is only accepted inside the environment, for nginx's internal proxy.
        allowInsecure: true
      }
      registries: [
        {
          server: acr.properties.loginServer
          identity: control.id
        }
      ]
      secrets: concat([
        { name: 'lab-pin', value: labPin }
        { name: 'auth-secret', value: authSecret }
        { name: 'proxy-shared-secret', value: proxySharedSecret }
      ], empty(hfToken) ? [] : [{ name: 'hf-token', value: hfToken }])
    }
    template: {
      containers: [
        {
          name: 'api'
          image: apiImage
          resources: {
            cpu: json('0.5')
            memory: '1Gi'
          }
          env: concat([
            { name: 'NODE_ENV', value: 'production' }
            { name: 'PORT', value: '3001' }
            { name: 'AZURE_SUBSCRIPTION_ID', value: subscription().subscriptionId }
            { name: 'AZURE_CLIENT_ID', value: control.properties.clientId }
            { name: 'STORAGE_ACCOUNT_NAME', value: storage.name }
            { name: 'ARTIFACTS_CONTAINER', value: 'artifacts' }
            { name: 'COSMOS_ENDPOINT', value: cosmos.properties.documentEndpoint }
            { name: 'COSMOS_DATABASE', value: 'spotforge' }
            { name: 'AUTH_MODE', value: easyAuthEnabled ? 'easyauth' : 'pin' }
            { name: 'LAB_PIN', secretRef: 'lab-pin' }
            { name: 'AUTH_SECRET', secretRef: 'auth-secret' }
            { name: 'PROXY_SHARED_SECRET', secretRef: 'proxy-shared-secret' }
            { name: 'COMPUTE_RESOURCE_GROUP', value: 'rg-spotforge-compute-${suffix}' }
            { name: 'AKS_CLUSTER_IDENTITY_ID', value: aks.id }
            { name: 'AKS_KUBELET_IDENTITY_ID', value: kubelet.id }
            { name: 'WORKER_IDENTITY_ID', value: worker.id }
            { name: 'WORKER_IDENTITY_CLIENT_ID', value: worker.properties.clientId }
            { name: 'ACR_LOGIN_SERVER', value: acr.properties.loginServer }
            // manifests.ts prefixes ACR_LOGIN_SERVER; these must remain repository:tag values.
            { name: 'WORKER_IMAGE', value: 'spotforge-worker:v1' }
            { name: 'WORKER_IMAGE_CUDA', value: 'spotforge-worker:v1-cuda' }
            { name: 'LOG_ANALYTICS_WORKSPACE_ID', value: logs.id }
            { name: 'SYSTEM_POOL_VM_SIZES', value: 'Standard_D4as_v5,Standard_D4s_v5,Standard_D4ads_v5' }
            { name: 'MAX_CLUSTER_TTL_MINUTES', value: string(maxClusterTtlMinutes) }
            { name: 'SCHEDULER_INTERVAL_SECONDS', value: string(schedulerIntervalSeconds) }
            { name: 'MONITOR_INTERVAL_SECONDS', value: '15' }
            { name: 'REAPER_INTERVAL_SECONDS', value: string(reaperIntervalSeconds) }
            { name: 'SNAPSHOT_TTL_MINUTES', value: '20' }
          ], empty(hfToken) ? [] : [{ name: 'HF_TOKEN', secretRef: 'hf-token' }],
            empty(trim(candidateRegions)) ? [] : [{ name: 'CANDIDATE_REGIONS', value: candidateRegions }],
            apiBootstrapping ? [{ name: 'ASPNETCORE_HTTP_PORTS', value: '3001' }] : [])
          // Retried bootstrap revisions must keep TCP defaults, not real application HTTP paths.
          probes: !apiBootstrapping ? [
            {
              type: 'Liveness'
              httpGet: { path: '/api/health', port: 3001, scheme: 'HTTP' }
              initialDelaySeconds: 30
              periodSeconds: 30
            }
            {
              type: 'Readiness'
              httpGet: { path: '/api/health', port: 3001, scheme: 'HTTP' }
              initialDelaySeconds: 10
              periodSeconds: 10
            }
          ] : []
        }
      ]
      scale: {
        minReplicas: 1
        maxReplicas: 1
      }
    }
  }
}
resource frontend 'Microsoft.App/containerApps@2025-01-01' = {
  name: 'spotforge-web-${suffix}'
  location: location
  tags: {
    'azd-service-name': 'web'
  }
  identity: {
    type: 'UserAssigned'
    userAssignedIdentities: {
      '${web.id}': {}
    }
  }
  properties: {
    managedEnvironmentId: appEnvironment.id
    configuration: {
      activeRevisionsMode: 'Single'
      identitySettings: [
        {
          identity: web.id
          lifecycle: 'None'
        }
      ]
      ingress: {
        external: true
        targetPort: 8080
        transport: 'http'
        allowInsecure: false
      }
      registries: [
        {
          server: acr.properties.loginServer
          identity: web.id
        }
      ]
      secrets: concat([
        { name: 'proxy-shared-secret', value: proxySharedSecret }
      ], easyAuthEnabled && !empty(trim(entraClientSecret)) ? [{ name: 'entra-client-secret', value: entraClientSecret }] : [])
    }
    template: {
      containers: [
        {
          name: 'web'
          image: webImage
          resources: {
            cpu: json('0.25')
            memory: '0.5Gi'
          }
          env: concat([
            { name: 'BACKEND_URL', value: 'http://${backend.name}' }
            { name: 'PROXY_SHARED_SECRET', secretRef: 'proxy-shared-secret' }
            { name: 'EASYAUTH_ENABLED', value: easyAuthEnabled ? 'true' : 'false' }
          ], webBootstrapping ? [{ name: 'ASPNETCORE_HTTP_PORTS', value: '8080' }] : [])
          probes: !webBootstrapping ? [
            {
              type: 'Liveness'
              httpGet: { path: '/healthz', port: 8080, scheme: 'HTTP' }
              initialDelaySeconds: 30
              periodSeconds: 30
            }
            {
              type: 'Readiness'
              httpGet: { path: '/healthz', port: 8080, scheme: 'HTTP' }
              initialDelaySeconds: 10
              periodSeconds: 10
            }
          ] : []
        }
      ]
      scale: {
        minReplicas: 1
        maxReplicas: 1
      }
    }
  }
}
// Always write authConfigs so disabling EasyAuth removes its previous policy.
resource frontendAuth 'Microsoft.App/containerApps/authConfigs@2025-01-01' = {
  parent: frontend
  name: 'current'
  properties: {
    platform: {
      enabled: easyAuthEnabled
    }
    globalValidation: easyAuthEnabled ? {
      unauthenticatedClientAction: 'RedirectToLoginPage'
      redirectToProvider: 'azureActiveDirectory'
    } : {
      unauthenticatedClientAction: 'AllowAnonymous'
    }
    httpSettings: {
      requireHttps: true
    }
    identityProviders: easyAuthEnabled ? {
      azureActiveDirectory: {
        enabled: true
        registration: {
          clientId: entraClientId
          clientSecretSettingName: 'entra-client-secret'
          openIdIssuer: '${environment().authentication.loginEndpoint}${subscription().tenantId}/v2.0'
        }
        validation: {
          allowedAudiences: [
            entraClientId
            'api://${entraClientId}'
          ]
          defaultAuthorizationPolicy: {
            allowedPrincipals: {
              identities: [allowedPrincipalId]
            }
          }
        }
      }
    } : {}
    login: {
      tokenStore: {
        enabled: false
      }
    }
  }
}
output environmentName string = appEnvironment.name
output frontendUrl string = 'https://${frontend.properties.configuration.ingress.fqdn}'
output backendAppName string = backend.name
output frontendAppName string = frontend.name
