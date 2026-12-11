param(
  [Parameter(Mandatory = $true)][string]$Version,
  [string]$NodePath = $env:ARROW_NODE,
  [switch]$SkipTests,
  [switch]$SkipInstaller
)

$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $PSScriptRoot
Set-Location $Root

if ($Version -notmatch '^\d+\.\d+\.\d+$') {
  throw "Version must look like 1.4.2"
}

if (-not $NodePath) {
  $nodeCommand = Get-Command node -ErrorAction SilentlyContinue
  if ($nodeCommand) { $NodePath = $nodeCommand.Source }
}
if (-not $NodePath -or -not (Test-Path -LiteralPath $NodePath)) {
  throw "Node.js not found. Put node on PATH, set ARROW_NODE, or pass -NodePath 'C:\path\to\node.exe'"
}
$node = (Resolve-Path -LiteralPath $NodePath).Path
if (-not (Get-Command git -ErrorAction SilentlyContinue)) {
  throw "git is not on PATH"
}

$versionFile = Join-Path $Root "version.json"
if (-not (Test-Path $versionFile)) {
  throw "version.json is missing"
}
$current = (Get-Content -LiteralPath $versionFile -Raw | ConvertFrom-Json).version
if ([version]$Version -le [version]$current) {
  throw "New version must be greater than $current"
}

$dirty = git status --porcelain
if ($dirty) {
  Write-Host "Working tree is not clean:" -ForegroundColor Yellow
  $dirty | ForEach-Object { Write-Host "  $_" }
  throw "Commit or stash your work before releasing."
}

$branch = (git rev-parse --abbrev-ref HEAD).Trim()
if ($branch -ne "main") {
  throw "Release from main (current branch: $branch)"
}

Write-Host "Syncing version to $Version ..."
& $node scripts/set-version.mjs $Version
if ($LASTEXITCODE -ne 0) { throw "set-version failed" }

if (-not $SkipTests) {
  Push-Location app
  try {
    & $node tools/run-tests.mjs
    if ($LASTEXITCODE -ne 0) { throw "Tests failed" }
  } finally {
    Pop-Location
  }
}

Push-Location web
try {
  & $node node_modules/vite/bin/vite.js build
  if ($LASTEXITCODE -ne 0) { throw "Web build failed" }
} finally {
  Pop-Location
}

# 旧仓库可能还跟踪着 app/public；发布提交前强制移出索引，构建产物只留在磁盘上。
git rm -r --cached -f --ignore-unmatch app/public | Out-Null

& $node scripts/check-release.mjs --version $Version
if ($LASTEXITCODE -ne 0) { throw "Release check failed" }

git add -A
git commit -m "release: v$Version"
if ($LASTEXITCODE -ne 0) { throw "Release commit failed" }
git tag "v$Version"
if ($LASTEXITCODE -ne 0) { throw "Release tag failed" }

if (-not $SkipInstaller) {
  Push-Location desktop
  try {
    & $node node_modules/electron-builder/cli.js --win nsis
    if ($LASTEXITCODE -ne 0) { throw "Installer build failed" }
  } finally {
    Pop-Location
  }
  & $node scripts/check-release.mjs --version $Version --installer
  if ($LASTEXITCODE -ne 0) { throw "Installer check failed" }
}

$commit = (git rev-parse HEAD).Trim()
$assets = [ordered]@{}
$assetsDir = Join-Path $Root "app/public/assets"
if (Test-Path $assetsDir) {
  Get-ChildItem -LiteralPath $assetsDir -File | ForEach-Object {
    $assets[$_.Name] = (Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash.ToLower()
  }
}
$info = [ordered]@{
  version = $Version
  commit = $commit
  tag = "v$Version"
  builtAt = (Get-Date).ToString("o")
  installer = if ($SkipInstaller) { $null } else { "Arrow Setup v$Version.exe" }
  assets = $assets
}
$releaseDir = Join-Path $Root "desktop/release"
New-Item -ItemType Directory -Force -Path $releaseDir | Out-Null
$infoFile = Join-Path $releaseDir "build-info.json"
[IO.File]::WriteAllText($infoFile, ($info | ConvertTo-Json -Depth 4), (New-Object Text.UTF8Encoding($false)))

Write-Host ""
Write-Host "Release v$Version complete." -ForegroundColor Green
Write-Host "Tag: v$Version  Commit: $commit"
if (-not $SkipInstaller) {
  Write-Host "Installer: desktop/release/Arrow Setup v$Version.exe"
}
