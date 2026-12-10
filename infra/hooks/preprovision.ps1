$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

if (-not (Get-Command az -ErrorAction SilentlyContinue)) {
    throw 'Azure CLI is required. Install az and run az login before azd up.'
}
& az account show --output none --only-show-errors 2>$null
if ($LASTEXITCODE -ne 0) {
    throw 'Azure CLI is not logged in. Run az login (azd auth login alone is not sufficient), then retry azd up.'
}
$subscription = $env:AZURE_SUBSCRIPTION_ID
if ([string]::IsNullOrWhiteSpace($subscription)) {
    $subscription = & azd env get-value AZURE_SUBSCRIPTION_ID 2>$null
    if ($LASTEXITCODE -ne 0) { throw 'Set AZURE_SUBSCRIPTION_ID in your azd environment before provisioning.' }
}
& az account set --subscription $subscription --only-show-errors
if ($LASTEXITCODE -ne 0) {
    throw "Azure CLI cannot access subscription $subscription. Run az login with an account that can access this subscription."
}

$rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
try {
    foreach ($name in @('LAB_PIN', 'AUTH_SECRET', 'PROXY_SHARED_SECRET')) {
        $existing = & azd env get-value $name 2>$null
        if ($LASTEXITCODE -eq 0 -and -not [string]::IsNullOrWhiteSpace(($existing -join ''))) { continue }
        if ($name -eq 'LAB_PIN') {
            $value = '{0:D8}' -f [System.Security.Cryptography.RandomNumberGenerator]::GetInt32(100000000)
        } else {
            $bytes = [byte[]]::new(32)
            $rng.GetBytes($bytes)
            $value = [BitConverter]::ToString($bytes).Replace('-', '').ToLowerInvariant()
        }
        & azd env set $name $value
        if ($LASTEXITCODE -ne 0) { throw "Could not persist $name in the azd environment." }
        Write-Host "Initialized $name (preserved on future runs)."
    }
} finally {
    $rng.Dispose()
}

$providers = @(
    'Microsoft.App', 'Microsoft.ContainerService', 'Microsoft.ContainerRegistry',
    'Microsoft.DocumentDB', 'Microsoft.OperationalInsights', 'Microsoft.ManagedIdentity',
    'Microsoft.Storage', 'Microsoft.Compute',
    'Microsoft.Insights', 'Microsoft.OperationsManagement'
)
foreach ($provider in $providers) {
    $state = & az provider show --namespace $provider --subscription $subscription --query registrationState --output tsv --only-show-errors
    if ($LASTEXITCODE -ne 0) { throw "Could not check provider $provider." }
    if ($state -eq 'Registered') { continue }
    Write-Host "Registering $provider and waiting until ready..."
    & az provider register --namespace $provider --subscription $subscription --wait --only-show-errors
    if ($LASTEXITCODE -ne 0) { throw "Could not register provider $provider." }
}
