#Requires -Version 7.0
# Proves New-GitHubRelease.ps1 publishes only a verified draft. gh is replaced by a function, so
# nothing reaches GitHub.
[CmdletBinding()]
param()
Set-StrictMode -Version 3.0
$ErrorActionPreference = 'Stop'

$scratch = Join-Path ([IO.Path]::GetTempPath()) "platform-release-$([Guid]::NewGuid())"
$packages = New-Item -ItemType Directory -Path (Join-Path $scratch 'nupkgs')
$reference = New-Item -ItemType Directory -Path (Join-Path $scratch 'api-reference')
'package one' | Set-Content -LiteralPath (Join-Path $packages 'One.0.1.0.nupkg')
'package two' | Set-Content -LiteralPath (Join-Path $packages 'Two.0.1.0.nupkg')
'<html></html>' | Set-Content -LiteralPath (Join-Path $reference 'index.html')

# The fake release. Fault names the one thing that goes wrong in a case.
$fake = @{}

function gh {
    $call = "$($args[0]) $($args[1])"
    $global:LASTEXITCODE = 0
    if ($args[0] -eq 'api') {
        if ($fake.Fault -eq 'read') { $global:LASTEXITCODE = 1; return }
        $assets = @(foreach ($path in $fake.Uploaded) {
            $file = Get-Item -LiteralPath $path
            $asset = @{ name = $file.Name; size = $file.Length }
            if ($fake.Fault -notin 'no-digest', 'no-digest-content', 'download') {
                $asset.digest = "sha256:$((Get-FileHash -LiteralPath $path).Hash.ToLowerInvariant())"
            }
            $asset
        })
        switch ($fake.Fault) {
            'missing' { $assets = @($assets | Select-Object -Skip 1) }
            'name' { $assets[0].name = 'Other.nupkg' }
            'size' { $assets[0].size++ }
            'content' { $assets[0].digest = "sha256:$('0' * 64)" }
        }
        return @{ assets = $assets } | ConvertTo-Json -Depth 4
    }
    $fake.Calls.Add($call)
    switch ($call) {
        'release view' {
            if ($args -contains 'databaseId') { return '42' }
            if ($fake.Fault -eq 'exists') { return 'title: v0.1.0' }
            $global:LASTEXITCODE = 1
            if ($fake.Fault -eq 'network') { return 'error connecting to api.github.com' }
            return 'release not found'
        }
        'release create' {
            if ($args -notcontains '--draft') { throw 'The release was not created as a draft.' }
            if ($fake.Fault -eq 'create') { $global:LASTEXITCODE = 1 }
        }
        'release upload' {
            $fake.Uploaded = @($args | ForEach-Object { $_ } | Where-Object { $_ -match '\.(nupkg|zip)$' })
            if ($fake.Fault -eq 'upload') { $global:LASTEXITCODE = 1 }
        }
        'release download' {
            if ($fake.Fault -eq 'download') { $global:LASTEXITCODE = 1; return }
            $name = $args[[array]::IndexOf($args, '--pattern') + 1]
            $directory = $args[[array]::IndexOf($args, '--dir') + 1]
            New-Item -ItemType Directory -Path $directory -Force | Out-Null
            $source = $fake.Uploaded | Where-Object { (Split-Path $_ -Leaf) -eq $name }
            Copy-Item -LiteralPath $source -Destination (Join-Path $directory $name)
            if ($fake.Fault -eq 'no-digest-content') { Add-Content -LiteralPath (Join-Path $directory $name) 'x' }
        }
        'release edit' {
            if ($args -notcontains '--draft=false') { throw 'Unexpected release edit.' }
            if ($fake.Fault -eq 'publish') { $global:LASTEXITCODE = 1 }
        }
        default { throw "Unexpected gh call: $call" }
    }
}

$saved = @{}
foreach ($name in 'GITHUB_REF', 'GITHUB_REF_NAME', 'GITHUB_REPOSITORY') {
    $saved[$name] = [Environment]::GetEnvironmentVariable($name)
}
try {
    $env:GITHUB_REF = 'refs/tags/v0.1.0'
    $env:GITHUB_REF_NAME = 'v0.1.0'
    $env:GITHUB_REPOSITORY = 'example/repository'
    $release = Join-Path $PSScriptRoot 'New-GitHubRelease.ps1'

    # Fault, the expected error (none when it publishes) and the last gh call made.
    $cases = @(
        @('none', $null, 'release edit'),
        @('no-digest', $null, 'release edit'),
        @('exists', 'already exists', 'release view'),
        @('network', 'Could not confirm', 'release view'),
        @('create', 'Could not create the draft', 'release create'),
        @('upload', 'Upload failed', 'release upload'),
        @('read', 'Could not read the uploaded assets', 'release view'),
        @('missing', 'expected 3', 'release view'),
        @('name', 'Uploaded asset mismatch', 'release view'),
        @('size', 'Uploaded asset mismatch', 'release view'),
        @('content', 'content mismatch', 'release view'),
        @('no-digest-content', 'content mismatch', 'release download'),
        @('download', 'Could not download', 'release download'),
        @('publish', 'Publishing failed', 'release edit')
    )
    foreach ($case in $cases) {
        $fault, $expected, $last = $case
        $fake.Fault = $fault
        $fake.Uploaded = @()
        $fake.Calls = [Collections.Generic.List[string]]::new()
        $failure = $null
        try { & $release -PackageDirectory $packages -ApiReferenceDirectory $reference }
        catch { $failure = $_.Exception.Message }

        if ($expected) {
            if (-not $failure -or -not $failure.Contains($expected)) {
                throw "Case '$fault' did not fail as expected: $failure"
            }
        } elseif ($failure) {
            throw "Case '$fault' failed: $failure"
        }
        if ($fake.Calls[-1] -ne $last) { throw "Case '$fault' stopped at '$($fake.Calls[-1])', not '$last'." }
        if ($fault -ne 'publish' -and $expected -and $fake.Calls.Contains('release edit')) {
            throw "Case '$fault' published the release."
        }
        if (-not $expected -and $fake.Uploaded.Count -ne 3) { throw "Case '$fault' did not upload three assets." }
    }
    Write-Host "GitHub release fixtures passed: $($cases.Count) cases."
} finally {
    foreach ($name in $saved.Keys) { [Environment]::SetEnvironmentVariable($name, $saved[$name]) }
    $global:LASTEXITCODE = 0
    Remove-Item -LiteralPath $scratch -Recurse -Force
}
