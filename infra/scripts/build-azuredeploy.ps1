#!/usr/bin/env pwsh
<#
.SYNOPSIS
Regenerates infra/azuredeploy.json (the "Deploy to Azure" template) from infra/main.bicep.
Use -Check to fail when the committed file is stale; metadata._generator (Bicep version/hash) is ignored.
#>
param([switch]$Check)
$ErrorActionPreference = 'Stop'

$root = Resolve-Path (Join-Path $PSScriptRoot '..\..')
$bicep = Join-Path $root 'infra\main.bicep'
$target = Join-Path $root 'infra\azuredeploy.json'

function Remove-Generator($node) {
  if ($node -is [System.Collections.IDictionary]) {
    $node.Remove('_generator') | Out-Null
    foreach ($key in @($node.Keys)) { Remove-Generator $node[$key] }
  } elseif ($node -is [System.Collections.IList]) {
    foreach ($item in $node) { Remove-Generator $item }
  }
}
function Get-Normalized([string]$path) {
  $json = Get-Content $path -Raw | ConvertFrom-Json -AsHashtable -Depth 100
  Remove-Generator $json
  $json | ConvertTo-Json -Depth 100 -Compress
}

if (-not $Check) {
  az bicep build --file $bicep --outfile $target
  if ($LASTEXITCODE -ne 0) { throw 'az bicep build failed.' }
  Write-Host "Regenerated $target"
  return
}

$fresh = Join-Path $root "infra\.azuredeploy.check-$([guid]::NewGuid()).json"
try {
  az bicep build --file $bicep --outfile $fresh
  if ($LASTEXITCODE -ne 0) { throw 'az bicep build failed.' }
  if ((Get-Normalized $fresh) -ne (Get-Normalized $target)) {
    throw 'infra/azuredeploy.json is out of date. Run infra/scripts/build-azuredeploy.ps1 and commit the result.'
  }
  Write-Host 'azuredeploy.json matches main.bicep.'
} finally {
  Remove-Item $fresh -ErrorAction SilentlyContinue
}
