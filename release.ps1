<#
  release.ps1 — 一条命令把新版本推到 GitHub

  用法：
    powershell -ExecutionPolicy Bypass -File .\release.ps1
    powershell -ExecutionPolicy Bypass -File .\release.ps1 -Notes "修复多 PDF 切换进度不重置"
    powershell -ExecutionPolicy Bypass -File .\release.ps1 -SkipPush     # 只本地打包，不提交不推送

  做四件事：
    1. 校验 manifest.json 版本号，并把 version.json 的 version / date / notes / 链接同步成一致
    2. 打包 zip（manifest.json 在根目录，排除 README/version.json/脚本/LICENSE/.gitignore）
    3. git commit + tag + push
    4. 发 Release 并上传 zip：
       - 有 gh CLI：gh release create
       - 没有 gh：用 git credential fill 取本机缓存的 GitHub 凭据，直接调 REST API
         （已有同 tag 的 Release 就复用并更新说明，同名旧资产先删再传，可安全重跑）

  想改压缩包名：只改下面 $zipName 一行，version.json 的下载地址与 Release 资产名会自动跟着变。
  前置：git 已配置好凭据（能 git push 即可）；gh CLI 可选；Windows 10 1803+ 自带 curl.exe。
#>
param(
  [string]$Notes = '',
  [string]$Repo = '',
  [switch]$SkipPush
)

$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
Set-Location $root

# ======== 压缩包名（改包名只改这一行） ========
$zipName = 'chaoxing-auto-reader.zip'
# ============================================

$manifestPath = Join-Path $root 'manifest.json'
$versionPath = Join-Path $root 'version.json'
$bgPath = Join-Path $root 'background.js'

foreach ($p in @($manifestPath, $versionPath, $bgPath)) {
  if (-not (Test-Path $p)) { throw "缺少文件：$p" }
}

# ---------- 辅助函数 ----------

# 从 git 凭据管理器读取 github.com 的 token（不弹窗；读不到返回空串）
function Get-GitHubToken {
  $oldPrompt = $env:GIT_TERMINAL_PROMPT
  $oldGcm = $env:GCM_INTERACTIVE
  $env:GIT_TERMINAL_PROMPT = '0'
  $env:GCM_INTERACTIVE = 'never'
  try {
    $cred = ("protocol=https`nhost=github.com`n`n" | git credential fill 2>$null)
    foreach ($line in @($cred)) {
      if ($line -match '^password=(.+)$') { return $Matches[1].Trim() }
    }
  } catch { } finally {
    $env:GIT_TERMINAL_PROMPT = $oldPrompt
    $env:GCM_INTERACTIVE = $oldGcm
  }
  return ''
}

# 用 curl.exe 调一次 GitHub REST API，返回 @{ code = '200'; raw = '<json>' }
function Invoke-GitHubApi {
  param([string]$Method, [string]$Url, [string]$Token, [string]$JsonBody = '')

  $respFile = Join-Path $env:TEMP ('ar-api-' + [guid]::NewGuid().ToString('N') + '.json')
  $bodyFile = ''
  $cargs = @(
    '-sS', '--max-time', '60', '-X', $Method,
    '-H', "Authorization: token $Token",
    '-H', 'Accept: application/vnd.github+json',
    '-H', 'User-Agent: autoreader-release-script',
    '-o', $respFile, '-w', '%{http_code}'
  )
  if ($JsonBody) {
    $bodyFile = Join-Path $env:TEMP ('ar-body-' + [guid]::NewGuid().ToString('N') + '.json')
    [System.IO.File]::WriteAllText($bodyFile, $JsonBody, (New-Object System.Text.UTF8Encoding($false)))
    $cargs += @('-H', 'Content-Type: application/json; charset=utf-8', '--data-binary', "@$bodyFile")
  }
  $cargs += $Url

  $code = [string](& curl.exe @cargs)
  $raw = ''
  if (Test-Path $respFile) {
    $raw = [System.IO.File]::ReadAllText($respFile, [System.Text.Encoding]::UTF8)
    Remove-Item $respFile -Force -Confirm:$false -ErrorAction SilentlyContinue
  }
  if ($bodyFile -and (Test-Path $bodyFile)) {
    Remove-Item $bodyFile -Force -Confirm:$false -ErrorAction SilentlyContinue
  }
  return @{ code = $code.Trim(); raw = $raw }
}

# 无 gh 时：用 REST API 建 Release + 上传资产，成功返回 $true
function Publish-ReleaseByApi {
  param([string]$Repo, [string]$Tag, [string]$Title, [string]$Body, [string]$AssetPath)

  $token = Get-GitHubToken
  if (-not $token) { return $false }
  if (-not (Get-Command curl.exe -ErrorAction SilentlyContinue)) { throw '未找到 curl.exe，无法调用 GitHub API。' }

  $assetName = Split-Path $AssetPath -Leaf
  $api = "https://api.github.com/repos/$Repo"

  # 1) 已有同 tag 的 Release 就复用并更新说明，否则新建
  $rel = $null
  $r = Invoke-GitHubApi -Method 'GET' -Url "$api/releases/tags/$Tag" -Token $token
  if ($r.code -eq '200') { $rel = $r.raw | ConvertFrom-Json }

  if ($rel) {
    $payload = @{ name = $Title; body = $Body } | ConvertTo-Json -Depth 4
    $r = Invoke-GitHubApi -Method 'PATCH' -Url "$api/releases/$($rel.id)" -Token $token -JsonBody $payload
    if ($r.code -ne '200') { throw "更新 Release 失败 HTTP $($r.code)：$($r.raw)" }
    $rel = $r.raw | ConvertFrom-Json
    Write-Host "[api] 复用已有 Release $Tag（id=$($rel.id)）"
  } else {
    $payload = @{ tag_name = $Tag; name = $Title; body = $Body; draft = $false; prerelease = $false; make_latest = 'true' } | ConvertTo-Json -Depth 4
    $r = Invoke-GitHubApi -Method 'POST' -Url "$api/releases" -Token $token -JsonBody $payload
    if ($r.code -ne '201') { throw "创建 Release 失败 HTTP $($r.code)：$($r.raw)" }
    $rel = $r.raw | ConvertFrom-Json
    Write-Host "[api] 已创建 Release $Tag（id=$($rel.id)）"
  }

  # 2) 同名旧资产先删掉，保证脚本可以重复执行
  foreach ($a in @($rel.assets)) {
    if ($a -and $a.name -eq $assetName) {
      $d = Invoke-GitHubApi -Method 'DELETE' -Url "$api/releases/assets/$($a.id)" -Token $token
      if ($d.code -ne '204') { throw "删除旧资产失败 HTTP $($d.code)：$($d.raw)" }
      Write-Host "[api] 删除同名旧资产 $assetName"
    }
  }

  # 3) 上传 zip（curl --data-binary 二进制安全）
  $respFile = Join-Path $env:TEMP ('ar-asset-' + [guid]::NewGuid().ToString('N') + '.json')
  $uploadUrl = "https://uploads.github.com/repos/$Repo/releases/$($rel.id)/assets?name=$assetName"
  $code = [string](& curl.exe -sS --max-time 180 -X POST `
      -H "Authorization: token $token" `
      -H 'Content-Type: application/zip' `
      --data-binary "@$AssetPath" `
      -o $respFile -w '%{http_code}' $uploadUrl)
  $raw = ''
  if (Test-Path $respFile) {
    $raw = [System.IO.File]::ReadAllText($respFile, [System.Text.Encoding]::UTF8)
    Remove-Item $respFile -Force -Confirm:$false -ErrorAction SilentlyContinue
  }
  if ($code.Trim() -ne '201') { throw "上传资产失败 HTTP $code：$raw" }

  $asset = $raw | ConvertFrom-Json
  Write-Host "[api] 资产已上传：$($asset.name)（$($asset.size) 字节）"
  return $true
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
    '"downloads": [' + "`n" + '    "https://github.com/' + $Repo + '/releases/latest/download/' + $zipName + '"' + "`n" + '  ]'
  )
}
[System.IO.File]::WriteAllText($versionPath, $rawVer, (New-Object System.Text.UTF8Encoding($false)))

# ---------- 3. 打包（根目录 manifest，文件名来自 $zipName） ----------
$dist = Join-Path $root 'dist'
New-Item -ItemType Directory -Force $dist | Out-Null
$out = Join-Path $dist $zipName
if (Test-Path $out) { Remove-Item $out -Force -Confirm:$false }

$exclude = @('README.md', 'version.json', 'release.ps1', 'LICENSE', '.gitignore', '.gitattributes')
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

$published = $false
$gh = Get-Command gh -ErrorAction SilentlyContinue
if ($gh) {
  gh release create $tag $out --title "v$ver" --notes $noteText
  if ($LASTEXITCODE -ne 0) { throw 'gh release create 失败（检查 gh auth login）' }
  $published = $true
  Write-Host '[gh] 已创建 Release 并上传资产'
} else {
  try {
    $published = Publish-ReleaseByApi -Repo $Repo -Tag $tag -Title "v$ver" -Body $noteText -AssetPath $out
  } catch {
    Write-Host "[warn] API 发布失败：$($_.Exception.Message)"
    $published = $false
  }
}

Write-Host ''
if ($published) {
  Write-Host "已发布 v$ver"
  Write-Host "  资产：https://github.com/$Repo/releases/latest/download/$zipName"
} else {
  Write-Host "代码与 tag $tag 已推送，但自动发布没成功（没有 gh CLI，也没读到本机 GitHub 凭据）。请网页手动完成："
  Write-Host "  1) 打开 https://github.com/$Repo/releases/new?tag=$tag"
  Write-Host "  2) 标题填 v$ver，说明填本次更新内容"
  Write-Host "  3) 把 $out 拖到附件区（文件名保持 $zipName）"
  Write-Host "  4) 点 Publish release"
}
Write-Host ''
Write-Host '用户端：打开插件面板 -> 顶部「可更新」-> 下载更新 -> 解压覆盖 -> 扩展页重新加载'
