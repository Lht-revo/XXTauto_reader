<#
  release.ps1 — 一条命令把新版本推到 GitHub

  用法：
    powershell -ExecutionPolicy Bypass -File .\release.ps1
    powershell -ExecutionPolicy Bypass -File .\release.ps1 -Notes "修复多 PDF 切换进度不重置"
    powershell -ExecutionPolicy Bypass -File .\release.ps1 -SkipPush     # 只本地打包，不提交不推送

  做四件事：
    1. 校验 manifest.json 版本号，并把 version.json 的 version / date / notes / 链接同步成一致
    2. 打商店可用的 zip（manifest.json 在根目录，排除 README/version.json/脚本），固定命名
    3. git commit + tag + push
    4. 上传 zip 作为 Release 资产（有 gh CLI 就自动发；没有就打印网页创建步骤）

  前置：git 已配置好凭据（能 git push 即可）；gh CLI 可选。
#>
param(
  [string]$Notes = '',
  [string]$Repo = '',
  [switch]$SkipPush
)

$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
Set-Location $root

$manifestPath = Join-Path $root 'manifest.json'
$versionPath = Join-Path $root 'version.json'
$bgPath = Join-Path $root 'background.js'

foreach ($p in @($manifestPath, $versionPath, $bgPath)) {
  if (-not (Test-Path $p)) { throw "缺少文件：$p" }
}

# ---------- 1. 版本号校验 ----------
$manifest = Get-Content $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
$ver = [string]$manifest.version
if ($ver -notmatch '^\d+(\.\d+){0,3}$') { throw "manifest.version 不合法：$ver（只能 1-4 段整数）" }

$rawVer = Get-Content $versionPath -Raw -Encoding UTF8
$oldVer = ([regex]::Match($rawVer, '"version"\s*:\s*"([^"]*)"')).Groups[1].Value
if ($oldVer -ne $ver) { Write-Host "[sync] version.json: $oldVer -> $ver" }

# 占位符未替换时直接拦下，避免发出一个用户端永远 404 的版本
if ((Get-Content $bgPath -Raw -Encoding UTF8) -match 'YOUR_GITHUB_USER' -or $rawVer -match 'YOUR_GITHUB_USER') {
  throw '仍存在 YOUR_GITHUB_USER 占位符：请先改 background.js 的 AR_REPO 与 version.json 的链接。'
}

# ---------- 2. 解析仓库并同步 version.json（UTF-8 无 BOM，否则 JSON.parse 会失败） ----------
if (-not $Repo) {
  $remoteUrl = (git config --get remote.origin.url)
  if ($remoteUrl) {
    $remoteUrl = $remoteUrl.Trim() -replace '\.git$', ''
    if ($remoteUrl -match 'github\.com[:/]([^/]+)/([^/]+)$') { $Repo = $Matches[1] + '/' + $Matches[2] }
  }
}

$today = Get-Date -Format 'yyyy-MM-dd'
$rawVer = [regex]::Replace($rawVer, '"version"\s*:\s*"[^"]*"', '"version": "' + $ver + '"')
$rawVer = [regex]::Replace($rawVer, '"date"\s*:\s*"[^"]*"', '"date": "' + $today + '"')
if ($Notes) {
  $esc = $Notes.Replace('\', '\\').Replace('"', '\"').Replace("`r", '').Replace("`n", '\n').Replace('$', '$$')
  $rawVer = [regex]::Replace($rawVer, '"notes"\s*:\s*"[^"]*"', '"notes": "' + $esc + '"')
}
if ($Repo) {
  $rawVer = [regex]::Replace($rawVer, '"page"\s*:\s*"[^"]*"', '"page": "https://github.com/' + $Repo + '/releases/latest"')
  $rawVer = [regex]::Replace(
    $rawVer,
    '"downloads"\s*:\s*\[[\s\S]*?\]',
    '"downloads": [' + "`n" + '    "https://github.com/' + $Repo + '/releases/latest/download/chaoxing-auto-reader.zip"' + "`n" + '  ]'
  )
}
[System.IO.File]::WriteAllText($versionPath, $rawVer, (New-Object System.Text.UTF8Encoding($false)))

# ---------- 3. 打包（根目录 manifest，固定资产名） ----------
$dist = Join-Path $root 'dist'
New-Item -ItemType Directory -Force $dist | Out-Null
$out = Join-Path $dist 'chaoxing-auto-reader.zip'
if (Test-Path $out) { Remove-Item $out -Force -Confirm:$false }

$exclude = @('README.md', 'version.json', 'release.ps1', 'LICENSE', '.gitignore')
$files = Get-ChildItem $root -File | Where-Object { $exclude -notcontains $_.Name }
Compress-Archive -Path $files.FullName -DestinationPath $out -Force

$entryCount = '?'
try {
  Add-Type -AssemblyName System.IO.Compression.FileSystem -ErrorAction Stop
  $zip = [System.IO.Compression.ZipFile]::OpenRead($out)
  $names = @($zip.Entries | ForEach-Object { $_.FullName })
  $zip.Dispose()
  if ($names -notcontains 'manifest.json') { throw '打包结果根目录缺少 manifest.json，检查打包路径。' }
  $entryCount = [string]$names.Count
} catch {
  if ($_.Exception.Message -like '*manifest.json*') { throw }
  Write-Host '[warn] 跳过 zip 结构校验（.NET 压缩库不可用）'
}

$sizeKB = [math]::Round((Get-Item $out).Length / 1KB, 1)
Write-Host "[build] $out ($sizeKB KB, $entryCount 个条目)"

# ---------- 4. 提交 / 打 tag / 推送 / 发 Release ----------
if ($SkipPush) {
  Write-Host ''
  Write-Host '[dry-run] 只打了本地包，未提交/推送。确认无误后去掉 -SkipPush 再跑一次。'
  return
}

if (-not $Repo) { throw '未解析到 GitHub 仓库：请先 git remote add origin <url>，或用 -Repo owner/repo 指定。' }

git add -A
if ($LASTEXITCODE -ne 0) { throw 'git add 失败' }

git commit -m "release: v$ver" | Out-Null
if ($LASTEXITCODE -ne 0) { Write-Host '[git] 没有新改动，跳过 commit' }

$tag = "v$ver"
if (git tag -l $tag) { throw "tag $tag 已存在：请先把 manifest.json 的 version 递增再发布。" }
git tag $tag
if ($LASTEXITCODE -ne 0) { throw 'git tag 失败' }

git push origin HEAD --tags
if ($LASTEXITCODE -ne 0) { throw 'git push 失败（检查远端地址与凭据）' }

$noteText = $Notes
if (-not $noteText) { $noteText = "版本 $ver" }

$gh = Get-Command gh -ErrorAction SilentlyContinue
if ($gh) {
  gh release create $tag $out --title "v$ver" --notes $noteText
  if ($LASTEXITCODE -ne 0) { throw 'gh release create 失败（检查 gh auth login）' }
  Write-Host ''
  Write-Host "已发布 v$ver"
  Write-Host "  资产：https://github.com/$Repo/releases/latest/download/chaoxing-auto-reader.zip"
} else {
  Write-Host ''
  Write-Host "代码与 tag v$ver 已推送，但未检测到 gh CLI，Release 需要网页点一下："
  Write-Host "  1) 打开 https://github.com/$Repo/releases/new?tag=$tag"
  Write-Host "  2) 标题填 v$ver，说明填本次更新内容"
  Write-Host "  3) 把 $out 拖到附件区（文件名保持 chaoxing-auto-reader.zip）"
  Write-Host "  4) 点 Publish release"
}
Write-Host ''
Write-Host '用户端：打开插件面板 -> 顶部「可更新」-> 下载更新 -> 解压覆盖 -> 扩展页重新加载'
