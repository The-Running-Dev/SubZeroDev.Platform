#requires -Version 7
<#
.SYNOPSIS
  Runs OpenTofu for one of Platform's deploy roots with credentials taken from your environment.
.DESCRIPTION
  The first argument names the root: adventures-edge, authoring, game-api or identity-provider. The rest go to
  tofu.

  Reads User-scope environment variables, never prints them, and sets them for this process only:
  CLOUDFLARE_API_TOKEN, R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, TF_VAR_state_passphrase,
  TF_VAR_portainer_api_key, TF_VAR_cf_access_client_id, TF_VAR_cf_access_client_secret, for
  adventures-edge (the root that owns the repository's deploy settings) TF_VAR_dispatch_app_client_id and
  DISPATCH_APP_KEY_PATH (the dispatch GitHub App's .pem, read into TF_VAR_dispatch_app_private_key), and for
  identity-provider (its backup bucket's token) TF_VAR_backup_access_key_id and
  TF_VAR_backup_secret_access_key.
  GITHUB_TOKEN falls back to `gh auth token`.

  The stack's own values come from a private var-file outside the repository:
  $HOME\.subzerodev\<root>.tfvars.json, or the path in PLATFORM_<ROOT>_TFVARS (for example
  PLATFORM_GAME_API_TFVARS). See the root's README.md for what it holds.
.EXAMPLE
  ./deploy/tofu.ps1 adventures-edge plan
  ./deploy/tofu.ps1 game-api apply
  ./deploy/tofu.ps1 identity-provider output -raw admin_password
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory, Position = 0)][ValidateSet('adventures-edge', 'authoring', 'game-api', 'identity-provider')][string]$Root,
  [Parameter(ValueFromRemainingArguments)][string[]]$TofuArguments
)
$ErrorActionPreference = 'Stop'
Set-Location (Join-Path $PSScriptRoot $Root)

$required = @('CLOUDFLARE_API_TOKEN', 'R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY',
  'TF_VAR_state_passphrase', 'TF_VAR_portainer_api_key', 'TF_VAR_cf_access_client_id',
  'TF_VAR_cf_access_client_secret')
if ($Root -eq 'adventures-edge') { $required += 'TF_VAR_dispatch_app_client_id', 'DISPATCH_APP_KEY_PATH' }
if ($Root -eq 'identity-provider') { $required += 'TF_VAR_backup_access_key_id', 'TF_VAR_backup_secret_access_key' }
$missing = foreach ($name in $required) {
  # The saved User value wins: a terminal opened before it changed still holds the old one.
  $value = [Environment]::GetEnvironmentVariable($name, 'User')
  if (-not $value) { $value = [Environment]::GetEnvironmentVariable($name, 'Process') }
  if ($value) { Set-Item "env:$name" $value } else { $name }
}
if (-not $env:GITHUB_TOKEN) { $env:GITHUB_TOKEN = (gh auth token) }
if ($missing) { throw "Set these environment variables first: $($missing -join ', ')" }
if ($required -contains 'DISPATCH_APP_KEY_PATH') {
  if (-not (Test-Path -LiteralPath $env:DISPATCH_APP_KEY_PATH -PathType Leaf)) { throw 'DISPATCH_APP_KEY_PATH does not name a file.' }
  $env:TF_VAR_dispatch_app_private_key = Get-Content -LiteralPath $env:DISPATCH_APP_KEY_PATH -Raw
}

$override = [Environment]::GetEnvironmentVariable('PLATFORM_' + $Root.ToUpperInvariant().Replace('-', '_') + '_TFVARS')
$varFile = if ($override) { $override } else { Join-Path $HOME ".subzerodev/$Root.tfvars.json" }
if (-not (Test-Path $varFile)) { throw "Missing $varFile. See deploy/$Root/README.md for what it holds." }

$env:AWS_ACCESS_KEY_ID = $env:R2_ACCESS_KEY_ID
$env:AWS_SECRET_ACCESS_KEY = $env:R2_SECRET_ACCESS_KEY
if (-not (Test-Path backend.hcl)) {
  Set-Content backend.hcl -Encoding utf8 -Value @(
    'bucket    = "subzerodev-tofu-state"'
    "key       = `"apps/subzerodev-platform-$Root.tfstate`""
    "endpoints = { s3 = `"https://$($env:R2_ACCOUNT_ID).r2.cloudflarestorage.com`" }")
}
if (-not (Test-Path (Join-Path .terraform 'terraform.tfstate'))) { tofu init '-backend-config=backend.hcl' | Out-Host }

# -var-file applies to the commands that take variables, not to init, state or output.
$withVars = $TofuArguments -and $TofuArguments[0] -in 'plan', 'apply', 'destroy', 'import', 'refresh', 'console'
if ($withVars) { tofu $TofuArguments[0] "-var-file=$varFile" @($TofuArguments | Select-Object -Skip 1) } else { tofu @TofuArguments }
exit $LASTEXITCODE
