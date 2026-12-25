#Requires -Version 7.0
<#
.SYNOPSIS
    Cuts the GitHub release of a version tag, with the packages and the API reference attached
    (S9.6).

.DESCRIPTION
    The last step of the release workflow (.github/workflows/release.yml), after the packages are
    published and verified. The notes record the API as explicitly unstable. Needs GH_TOKEN.

    The release is created as a draft, the files are uploaded to it, each uploaded asset's content
    is compared with the local file, and only then is the draft published. A failure after the draft
    exists leaves it a draft to inspect. A tag that already has a release, draft or published, is
    refused: delete the draft before running again.
#>
[CmdletBinding()]
param(
    # Folder with the published .nupkg files.
    [Parameter(Mandatory)][string]$PackageDirectory,
    # Folder with the built API reference, attached as api-reference.zip.
    [Parameter(Mandatory)][string]$ApiReferenceDirectory
)

Set-StrictMode -Version 3.0
$ErrorActionPreference = 'Stop'
# gh's exit code is checked after each call, so that a failure says what state the release is in.
$PSNativeCommandUseErrorActionPreference = $false

$version = & (Join-Path $PSScriptRoot 'Get-ReleaseVersion.ps1')
$tag = "v$version"

$archive = Join-Path ([IO.Path]::GetTempPath()) 'api-reference.zip'
Compress-Archive -Path (Join-Path $ApiReferenceDirectory '*') -DestinationPath $archive -Force

$packages = @(Get-ChildItem -LiteralPath $PackageDirectory -Filter '*.nupkg' | ForEach-Object FullName)
if (-not $packages) { throw "No packages in '$PackageDirectory'." }

$notes = "SubZeroDev.Platform $version. The API is pre-1.0 and explicitly unstable: breaking changes are permitted between releases and are recorded here, per the brief's Lifespan reconciliation."
$repository = $env:GITHUB_REPOSITORY

# Only a definite "not found" allows creation: GitHub accepts a second draft for a tag, and an
# authentication, network or rate-limit failure says nothing about whether one exists.
$existing = gh release view $tag --repo $repository 2>&1
if ($LASTEXITCODE -eq 0) { throw "Release $tag already exists on $repository." }
if ("$existing" -notmatch 'release not found') {
    throw "Could not confirm that $tag is absent from ${repository}: $existing"
}

gh release create $tag --draft --title $tag --notes $notes --repo $repository
if ($LASTEXITCODE) { throw "Could not create the draft release $tag." }

$files = @(Get-Item -LiteralPath (@($packages) + $archive))
gh release upload $tag @($files.FullName) --repo $repository
if ($LASTEXITCODE) { throw "Upload failed; $tag remains a draft." }

# A draft has no tag URL in the REST API, so it is read by its release id.
$id = gh release view $tag --repo $repository --json databaseId --jq .databaseId
if ($LASTEXITCODE -or -not $id) { throw "Could not read the draft release; $tag remains a draft." }
$response = gh api "repos/$repository/releases/$id"
if ($LASTEXITCODE) { throw "Could not read the uploaded assets; $tag remains a draft." }
$assets = @(($response | ConvertFrom-Json).assets)
if ($assets.Count -ne $files.Count) {
    throw "The draft holds $($assets.Count) assets, expected $($files.Count); $tag remains a draft."
}

$download = Join-Path ([IO.Path]::GetTempPath()) "release-verify-$([Guid]::NewGuid())"
try {
    foreach ($file in $files) {
        $asset = @($assets | Where-Object name -CEQ $file.Name)
        if ($asset.Count -ne 1 -or $asset[0].size -ne $file.Length) {
            throw "Uploaded asset mismatch: $($file.Name); $tag remains a draft."
        }
        $expected = "sha256:$((Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash)"
        $digest = $asset[0].PSObject.Properties['digest']
        if ($digest -and $digest.Value) {
            $actual = $digest.Value
        } else {
            # An asset without a digest in the API response is downloaded and hashed instead.
            gh release download $tag --pattern $file.Name --dir $download --clobber --repo $repository
            if ($LASTEXITCODE) { throw "Could not download $($file.Name) to verify it; $tag remains a draft." }
            $actual = "sha256:$((Get-FileHash -LiteralPath (Join-Path $download $file.Name) -Algorithm SHA256).Hash)"
        }
        if ($actual -ne $expected) { throw "Uploaded asset content mismatch: $($file.Name); $tag remains a draft." }
    }
} finally {
    if (Test-Path -LiteralPath $download) { Remove-Item -LiteralPath $download -Recurse -Force }
}

gh release edit $tag --draft=false --repo $repository
if ($LASTEXITCODE) { throw "Publishing failed; inspect the draft of $tag." }
