#requires -Version 7
<#
.SYNOPSIS
  Opens Keycloak's Admin Console through an SSH tunnel to the host.
.DESCRIPTION
  Forwards localhost:18080 to the port the identity-provider stack publishes on the host's loopback
  address, copies the bootstrap admin's password to the clipboard, and opens the console in the browser.
  Sign in as bootstrap-admin. The tunnel stays up until Ctrl+C. Nothing public is opened.

  The first run also sets the master realm's frontend URL to the tunnel's address. Without it the console
  sends its sign-in to id.subzerodev.com, which refuses the master realm. The members and operators
  realms are not touched.

  -SshTarget is user@host, as ssh takes it. It defaults to PLATFORM_VPS_SSH. The password is read with
  deploy/tofu.ps1, so the same environment and var-file as any other identity-provider command apply.
.EXAMPLE
  ./deploy/identity-provider/Open-KeycloakConsole.ps1 -SshTarget root@my-vps
#>
[CmdletBinding()]
param([string]$SshTarget = $env:PLATFORM_VPS_SSH)

$ErrorActionPreference = 'Stop'
if (-not $SshTarget) { throw 'Give -SshTarget user@host, or set PLATFORM_VPS_SSH.' }

$port = 18080  # compose.yaml publishes this port and names it in --hostname-admin
$base = "http://localhost:$port"
$tofu = Join-Path $PSScriptRoot '..' 'tofu.ps1'

& $tofu identity-provider init -input=false | Out-Null
if ($LASTEXITCODE) { throw 'tofu init failed.' }
$password = & $tofu identity-provider output -raw admin_password
if ($LASTEXITCODE -or -not $password) { throw 'Could not read admin_password from the state.' }

$ssh = Start-Process ssh -PassThru -NoNewWindow -ArgumentList @(
  '-N', '-o', 'ExitOnForwardFailure=yes', '-L', "127.0.0.1:${port}:127.0.0.1:${port}", $SshTarget)
try {
  $discovery = $null
  foreach ($attempt in 1..60) {
    if ($ssh.HasExited) { throw "ssh ended with exit code $($ssh.ExitCode)." }
    try { $discovery = Invoke-RestMethod "$base/realms/master/.well-known/openid-configuration" -TimeoutSec 5; break }
    catch { Start-Sleep -Seconds 1 }
  }
  if (-not $discovery) { throw "Keycloak did not answer on $base." }

  if ($discovery.issuer -ne "$base/realms/master") {
    $token = (Invoke-RestMethod "$base/realms/master/protocol/openid-connect/token" -Method Post -Body @{
        grant_type = 'password'; client_id = 'admin-cli'; username = 'bootstrap-admin'; password = $password
      }).access_token
    $headers = @{ Authorization = "Bearer $token" }
    $realm = Invoke-RestMethod "$base/admin/realms/master" -Headers $headers
    # Keep the realm's other attributes: a realm update replaces the map it is given.
    if (-not $realm.attributes) { $realm | Add-Member attributes ([pscustomobject]@{}) -Force }
    $realm.attributes | Add-Member frontendUrl $base -Force
    Invoke-RestMethod "$base/admin/realms/master" -Method Put -Headers $headers -ContentType 'application/json' `
      -Body (@{ realm = 'master'; attributes = $realm.attributes } | ConvertTo-Json -Depth 5) | Out-Null
    Write-Host "Set the master realm's frontend URL to $base."
  }

  Set-Clipboard -Value $password
  Write-Host "Console: $base/admin/  User: bootstrap-admin  Password: on the clipboard."
  Write-Host 'Press Ctrl+C to close the tunnel.'
  Start-Process "$base/admin/"
  Wait-Process -Id $ssh.Id
}
finally {
  if (-not $ssh.HasExited) { Stop-Process -Id $ssh.Id }
}
