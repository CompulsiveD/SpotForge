# PowerShell: .\activity-7\cleanup.ps1 [-Suffix ab12 -SubscriptionId <guid>] [-Force]
# Primary teardown: azd down --purge --force. This script is a backstop.
# Without explicit legacy scope, requires complete selected azd environment outputs.
# Never purges soft-deleted data or deletes subscription deployments/role assignments.
# -Force skips only the local confirmation, never environment-tag validation.
[CmdletBinding()]
param(
    [ValidatePattern('^[a-z0-9]{4}$')]
    [string] $Suffix,
    [Alias('Subscription')]
    [string] $SubscriptionId,
    [switch] $Force
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

function Invoke-Az {
    param([Parameter(ValueFromRemainingArguments)][string[]] $Arguments)
    $result = & az @Arguments
    if ($LASTEXITCODE -ne 0) {
        throw "Azure CLI failed (exit $LASTEXITCODE): az $($Arguments -join ' ')"
    }
    return $result
}

$azdValues = @{}
$azdMode = -not ($Suffix -or $SubscriptionId)
if ($azdMode) {
    if (-not (Get-Command azd -ErrorAction SilentlyContinue)) {
        throw 'No selected azd environment. Legacy cleanup requires both -Suffix and -SubscriptionId.'
    }
    $values = & azd env get-values 2>$null
    if ($LASTEXITCODE -ne 0) {
        throw 'Could not read the selected azd environment; refusing cleanup. Legacy cleanup requires explicit -Suffix and -SubscriptionId.'
    }
    foreach ($line in $values) {
        if ($line -match '^(AZURE_ENV_NAME|SPOTFORGE_SUFFIX|AZURE_RESOURCE_GROUP|SPOTFORGE_COMPUTE_RG|AZURE_SUBSCRIPTION_ID)="?([^"]*)"?$') {
            $azdValues[$Matches[1]] = $Matches[2].Trim()
        }
    }
    foreach ($key in @('AZURE_ENV_NAME', 'SPOTFORGE_SUFFIX', 'AZURE_RESOURCE_GROUP', 'SPOTFORGE_COMPUTE_RG', 'AZURE_SUBSCRIPTION_ID')) {
        if ([string]::IsNullOrWhiteSpace($azdValues[$key])) {
            throw "Selected azd environment is missing $key; refusing cleanup. Restore its outputs or supply explicit -Suffix and -SubscriptionId for legacy cleanup."
        }
    }
    $Suffix = $azdValues['SPOTFORGE_SUFFIX']
    $SubscriptionId = $azdValues['AZURE_SUBSCRIPTION_ID']
} elseif (-not $Suffix -or -not $SubscriptionId) {
    throw 'Legacy cleanup requires both -Suffix and -SubscriptionId; no values are inferred.'
}
if ($Suffix -cnotmatch '^[a-z0-9]{4}$') {
    throw 'Suffix must be exactly four lowercase letters/digits.'
}
$parsedSubscription = [guid]::Empty
if (-not [guid]::TryParseExact($SubscriptionId, 'D', [ref]$parsedSubscription) -or $parsedSubscription -eq [guid]::Empty) {
    throw 'SubscriptionId must be an explicit non-zero subscription GUID.'
}

$controlGroup = "rg-spotforge-$Suffix"
$computeGroup = "rg-spotforge-compute-$Suffix"
if ($azdValues['AZURE_RESOURCE_GROUP']) { $controlGroup = $azdValues['AZURE_RESOURCE_GROUP'] }
if ($azdValues['SPOTFORGE_COMPUTE_RG']) { $computeGroup = $azdValues['SPOTFORGE_COMPUTE_RG'] }
if ($controlGroup -cne "rg-spotforge-$Suffix" -or $computeGroup -cne "rg-spotforge-compute-$Suffix") {
    throw 'azd resource group names do not match SPOTFORGE_SUFFIX; refusing cleanup.'
}
$worker = "spotforge-worker-$Suffix"
$subscription = Invoke-Az account show --subscription $SubscriptionId --query id --output tsv --only-show-errors
if ($subscription -ine $SubscriptionId) { throw 'Azure CLI returned a different subscription; refusing cleanup.' }
$azArgs = @('--subscription', $subscription, '--only-show-errors')
$computeExists = (Invoke-Az group exists --name $computeGroup @azArgs --output tsv) -eq 'true'
$controlExists = (Invoke-Az group exists --name $controlGroup @azArgs --output tsv) -eq 'true'
if ($azdMode) {
    foreach ($group in @(
        @{ Name = $computeGroup; Exists = $computeExists },
        @{ Name = $controlGroup; Exists = $controlExists }
    )) {
        if (-not $group.Exists) { continue }
        $groupJson = (Invoke-Az group show --name $group.Name @azArgs --output json) -join "`n"
        $resourceGroup = $groupJson | ConvertFrom-Json
        if (-not $resourceGroup.PSObject.Properties['tags'] -or -not $resourceGroup.tags -or
            -not $resourceGroup.tags.PSObject.Properties['azd-env-name'] -or
            $resourceGroup.tags.'azd-env-name' -cne $azdValues['AZURE_ENV_NAME']) {
            throw "Resource group $($group.Name) does not carry azd-env-name=$($azdValues['AZURE_ENV_NAME']); refusing ALL cleanup."
        }
    }
}
Write-Host "Subscription: $subscription"
Write-Host "DELETE entire resource groups: $computeGroup and $controlGroup"
Write-Host 'This permanently removes the lab and ALL resources inside those groups, not just tagged clusters.'
if (-not $Force -and (Read-Host "Type $Suffix to confirm") -cne $Suffix) {
    throw 'Cancelled.'
}

if ($computeExists) {
    # Filter in PowerShell: az.cmd strips the quotes a JMESPath query needs for the hyphenated tag key.
    $clusterJson = (Invoke-Az aks list --resource-group $computeGroup @azArgs --output json) -join "`n"
    $clusters = @(@($clusterJson | ConvertFrom-Json) | Where-Object {
            $_.tags -and $_.tags.PSObject.Properties['spotforge-managed'] -and $_.tags.'spotforge-managed' -eq 'true'
        } | ForEach-Object { $_.name })
    foreach ($cluster in $clusters) {
        if ([string]::IsNullOrWhiteSpace($cluster)) { continue }
        Write-Host "Deleting managed AKS cluster: $cluster"
        Invoke-Az aks delete --resource-group $computeGroup --name $cluster --yes @azArgs
    }
}

if ($controlExists) {
    $identityJson = (Invoke-Az identity list --resource-group $controlGroup @azArgs --output json) -join "`n"
    $identity = @($identityJson | ConvertFrom-Json) | Where-Object { $_.name -ceq $worker }
    if ($identity) {
        $credentialJson = (Invoke-Az identity federated-credential list --resource-group $controlGroup --identity-name $worker @azArgs --output json) -join "`n"
        $credentials = @(@($credentialJson | ConvertFrom-Json) | ForEach-Object { $_.name })
        foreach ($credential in $credentials) {
            if ($credential -cnotlike 'sf-*') { continue }
            Write-Host "Deleting worker federated credential: $credential"
            Invoke-Az identity federated-credential delete --resource-group $controlGroup --identity-name $worker --name $credential --yes @azArgs
        }
    }
}

if ($computeExists) {
    Invoke-Az group delete --name $computeGroup --yes @azArgs
}
if ($controlExists) {
    Invoke-Az group delete --name $controlGroup --yes @azArgs
}
Write-Host 'SpotForge resource-group cleanup complete. No purge or subscription-level deletion performed.'
