# Publishes a new Cleave Pro version so that installed copies show "Update available".
#   .\scripts\release.ps1 -Notes "What is new in this version"
# Steps: check the version is new, run the tests, build the installer, then (only after you type yes) upload it to a GitHub release
# in the PUBLIC releases repo. Everyone who has Cleave Pro installed will be offered it within about 4 hours of it being online.
param(
  [Parameter(Mandatory = $true)][string]$Notes,
  [string]$Repo = 'Velzak/cleave-pro-releases',
  [switch]$SkipTests
)
$ErrorActionPreference = 'Stop'
Set-Location (Split-Path -Parent $PSScriptRoot)

$version = (Get-Content package.json -Raw | ConvertFrom-Json).version
$tag = "v$version"
Write-Host "Cleave Pro $version -> $Repo ($tag)"

# 1. The version must be new: installed copies only update to a HIGHER version.
$existing = gh release list --repo $Repo --limit 100 --json tagName --jq '.[].tagName' 2>$null
if ($LASTEXITCODE -ne 0) { throw "Could not read releases of $Repo. Does the repo exist, and are you signed in to GitHub (gh auth status)?" }
if ($existing -contains $tag) { throw "$tag is already published. Raise the version in package.json first." }

# 2. Tests.
if (-not $SkipTests) {
  npm test; if ($LASTEXITCODE -ne 0) { throw 'Unit tests failed.' }
  npm run test:e2e; if ($LASTEXITCODE -ne 0) { throw 'End-to-end tests failed.' }
}

# 3. Build.
if (Test-Path dist) { Get-ChildItem dist -Force | Remove-Item -Recurse -Force } # empty it, but keep dist itself: it is a junction to a folder outside OneDrive
npm run dist; if ($LASTEXITCODE -ne 0) { throw 'The installer build failed.' }
$files = @("dist\Cleave-Pro-Setup-$version.exe", "dist\Cleave-Pro-Setup-$version.exe.blockmap", 'dist\latest.yml')
foreach ($f in $files) { if (-not (Test-Path $f)) { throw "Missing build output: $f" } }

# 4. Publishing is public and cannot be fully taken back (people may already have downloaded it): ask first.
Write-Host ''
Write-Host "Ready to publish $tag publicly on https://github.com/$Repo with:"
$files | ForEach-Object { Write-Host "  $_  ($([math]::Round((Get-Item $_).Length / 1MB, 1)) MB)" }
$answer = Read-Host 'Type yes to publish'
if ($answer -ne 'yes') { Write-Host 'Not published. The installer is in dist\.'; exit 0 }

gh release create $tag @files --repo $Repo --title "Cleave Pro $version" --notes $Notes
if ($LASTEXITCODE -ne 0) { throw 'Publishing failed.' }
Write-Host "Published: https://github.com/$Repo/releases/tag/$tag"
