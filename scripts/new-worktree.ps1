param(
  [Parameter(Mandatory = $true)][string]$Name,
  [string]$Branch = ""
)

$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $PSScriptRoot
$base = Join-Path (Split-Path -Parent $Root) "Arrow-worktrees"
if (-not $Branch) { $Branch = "codex/$Name" }
$target = Join-Path $base $Name

if (Test-Path $target) {
  Write-Host "目录已存在：$target" -ForegroundColor Red
  exit 1
}
New-Item -ItemType Directory -Force -Path $base | Out-Null

$exists = @(git -C $Root branch --list $Branch)
if ($exists.Count -gt 0) {
  git -C $Root worktree add $target $Branch
} else {
  git -C $Root worktree add $target -b $Branch
}
if ($LASTEXITCODE -ne 0) {
  Write-Host "创建 worktree 失败" -ForegroundColor Red
  exit 1
}

Write-Host ""
Write-Host "已创建：$target（分支 $Branch）" -ForegroundColor Green
Write-Host "建议每个 worktree 用自己的 DATA_DIR，运行时数据不要共用："
Write-Host "  `$env:DATA_DIR = `"$target\.data`""
Write-Host "  `$env:PORT = 4950"
Write-Host ""
Write-Host "改动只在自己的目录里做，合并走 main；提交信息带范围，比如 feat(usage): 按模型统计"
