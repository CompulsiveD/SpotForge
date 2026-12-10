$ErrorActionPreference = 'Stop'
$url = $env:SPOTFORGE_WEB_URL
if ([string]::IsNullOrWhiteSpace($url)) {
    $url = & azd env get-value SPOTFORGE_WEB_URL
    if ($LASTEXITCODE -ne 0) { throw 'Could not read SPOTFORGE_WEB_URL.' }
}
$pin = & azd env get-value LAB_PIN
if ($LASTEXITCODE -ne 0) { throw 'Could not read LAB_PIN.' }
Write-Host ''
Write-Host '================ SpotForge is ready ================'
Write-Host "Web: $url"
Write-Host "PIN: $pin"
Write-Host 'Keep this PIN private. EasyAuth environments use Entra sign-in instead.'
Write-Host 'Next step: Open activity-2/README.md'
Write-Host '===================================================='
