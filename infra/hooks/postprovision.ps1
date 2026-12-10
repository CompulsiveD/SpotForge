$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$registry = $env:AZURE_CONTAINER_REGISTRY_NAME
if ([string]::IsNullOrWhiteSpace($registry)) {
    $registry = & azd env get-value AZURE_CONTAINER_REGISTRY_NAME
    if ($LASTEXITCODE -ne 0) { throw 'No AZURE_CONTAINER_REGISTRY_NAME found. Provision infrastructure first.' }
}
if ([string]::IsNullOrWhiteSpace($registry)) { throw 'AZURE_CONTAINER_REGISTRY_NAME is empty.' }

$tags = @(& az acr repository show-tags -r $registry --repository spotforge-worker --output tsv --only-show-errors 2>$null)
if ($LASTEXITCODE -ne 0) { $tags = @() }
$rebuild = $env:SPOTFORGE_REBUILD_WORKER -eq 'true'
$buildCpu = $rebuild -or $tags -notcontains 'v1'
$root = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path

if ($buildCpu) {
    Write-Host 'Building CPU worker images concurrently in ACR (amd64 + arm64)...'
    $jobs = @()
    try {
        foreach ($arch in @('amd64', 'arm64')) {
            $jobs += Start-Job -ArgumentList $registry, $arch, $root -ScriptBlock {
                param($Registry, $Arch, $Root)
                $ErrorActionPreference = 'Continue'
                $PSNativeCommandUseErrorActionPreference = $false
                Set-Location $Root -ErrorAction Stop
                $null = Get-Command az -ErrorAction Stop
                & az acr build -r $Registry --platform "linux/$Arch" -t "spotforge-worker:v1-$Arch" src/worker 2>&1 |
                    ForEach-Object { "$_" }
                [pscustomobject]@{ Architecture = $Arch; ExitCode = $LASTEXITCODE }
            }
        }
        $jobs | Wait-Job | Out-Null
        foreach ($job in $jobs) {
            $output = @(Receive-Job -Job $job -ErrorAction Stop)
            $output | Where-Object { $_ -is [string] } | ForEach-Object { Write-Host $_ }
            $result = @($output | Where-Object { $_.PSObject.Properties['ExitCode'] })
            if ($result.Count -ne 1 -or $null -eq $result[0].ExitCode) {
                throw "Worker build did not return an exit code: $($job.Name)."
            }
            if ($result[0].ExitCode -ne 0) {
                throw "Worker $($result[0].Architecture) build failed (exit $($result[0].ExitCode))."
            }
        }
    } finally {
        foreach ($job in $jobs) {
            if ($job.State -eq 'Running') { Stop-Job -Job $job }
            Remove-Job -Job $job -Force
        }
    }
    Write-Host 'Publishing the worker v1 multi-architecture manifest...'
    Push-Location $root
    try {
        & az acr run -r $registry --file multiarch-manifest.acr.yaml --set tag=v1 src/worker
        if ($LASTEXITCODE -ne 0) { throw 'Worker multi-architecture manifest publication failed.' }
    } finally { Pop-Location }
} else {
    Write-Host 'Worker v1 already exists; skipping CPU builds. Set SPOTFORGE_REBUILD_WORKER=true to rebuild.'
}

if ($env:SPOTFORGE_BUILD_CUDA -eq 'true') {
    if ($rebuild -or $tags -notcontains 'v1-cuda') {
        Write-Host 'Building the optional CUDA worker (linux/amd64)...'
        Push-Location $root
        try {
            & az acr build -r $registry --platform linux/amd64 -t spotforge-worker:v1-cuda -f src/worker/Dockerfile.cuda src/worker
            if ($LASTEXITCODE -ne 0) { throw 'CUDA worker build failed.' }
        } finally { Pop-Location }
    } else {
        Write-Host 'Worker v1-cuda already exists; set SPOTFORGE_REBUILD_WORKER=true to rebuild.'
    }

}

if (-not $buildCpu) {
    Write-Host 'Waiting 60 seconds for registry AcrPull role propagation before app deployment...'
    Start-Sleep -Seconds 60
}
