#Requires -Version 5.1
<#
  dsh-rescue.ps1 —— DSH 崩溃救援工具（体检 / 快照 / 一键还原 / 定时备份）

  设计约束（2026-11-01 因 dsh-model-master 崩溃事故而建，2026-12-06 扩展）：
    1. 不依赖 DSH 存活：不 import DSH 代码、不调用 dsh 命令，只用 node + 文件操作 + 计划任务
    2. 不依赖 agent 在场：所有子命令人手动可执行，输出全中文
    3. 默认只读：check 不改任何东西；backup / restore 是写操作，restore 必须确认
    4. 只有「校验通过」的快照才算还原点：坏配置隔离到 damaged\，永远不会被一键还原选中

  用法：
    powershell -NoProfile -ExecutionPolicy Bypass -File dsh-rescue.ps1 check
    powershell -NoProfile -ExecutionPolicy Bypass -File dsh-rescue.ps1 backup
    powershell -NoProfile -ExecutionPolicy Bypass -File dsh-rescue.ps1 backup -Auto
    powershell -NoProfile -ExecutionPolicy Bypass -File dsh-rescue.ps1 restore -List
    powershell -NoProfile -ExecutionPolicy Bypass -File dsh-rescue.ps1 restore -Latest [-Yes]
    powershell -NoProfile -ExecutionPolicy Bypass -File dsh-rescue.ps1 restore -Id 1 [-Yes]
    powershell -NoProfile -ExecutionPolicy Bypass -File dsh-rescue.ps1 install [-IntervalMinutes 30]
    powershell -NoProfile -ExecutionPolicy Bypass -File dsh-rescue.ps1 uninstall
    powershell -NoProfile -ExecutionPolicy Bypass -File dsh-rescue.ps1 status
    powershell -NoProfile -ExecutionPolicy Bypass -File dsh-rescue.ps1 clean [-Days 30] [-Yes]
    powershell -NoProfile -ExecutionPolicy Bypass -File dsh-rescue.ps1 menu      # 中文菜单

  注：本文件必须保存为「UTF-8 带 BOM」——PowerShell 5.1 无 BOM 时按 GBK 读，
      中文字节被误解析会吞掉花括号，报出一堆假的语法错误（实测：行号偏移 7~12 行）。
      ⚠️ 编辑本文件后务必复验前 3 字节 = EF BB BF——edit/write 工具重写文件会抹掉 BOM。
      （救援.cmd 启动前会自动检测并补回 BOM，属兜底；源头别丢。）
      另：脚本写出的 JSON 一律「UTF-8 无 BOM」——带 BOM 会让 DSH 宿主 JSON.parse 崩（2026-10-31 事故根因）。
#>
[CmdletBinding()]
param(
    [Parameter(Position = 0)]
    [ValidateSet('check', 'backup', 'restore', 'list', 'install', 'uninstall', 'status', 'clean', 'menu')]
    [string]$Command = 'check',

    [string]$ProfileName = 'desktop',
    [string]$DshHome = '',
    [switch]$List,
    [int]$Id = 0,
    [switch]$Latest,
    [switch]$Yes,
    [switch]$Auto,
    [int]$Days = 30,
    [int]$Keep = 10,
    [int]$KeepAuto = 96,
    [string]$TaskName = 'DSHRescueAuto',
    [int]$IntervalMinutes = 30
)

$ErrorActionPreference = 'Stop'

# ---------- 路径与常量 ----------
if ([string]::IsNullOrWhiteSpace($DshHome)) {
    $DshHome = if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $env:USERPROFILE '.dsh' }
}
$DshHome    = [System.IO.Path]::GetFullPath($DshHome)
$ProfileDir = Join-Path $DshHome "profiles\$ProfileName"
$SnapRoot   = Join-Path $DshHome "rescue-snapshots\$ProfileName"
$DamagedDir = Join-Path $SnapRoot 'damaged'
$AutoLog    = Join-Path $SnapRoot '_auto.log'
$CrashLogDir = Join-Path $env:APPDATA '@deepseek-ai\dsh-desktop\logs'
$ScriptDir  = Split-Path -Parent $MyInvocation.MyCommand.Path

# 快照内是扁平文件名；每个名字对应一个还原目标路径
$ProfileFiles = @('package.json', 'cordis.patch.yml', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'compatibility.json')
$HomeFiles    = @('settings.yaml')
$MobileFiles  = @('setup.json')
$AllFiles     = $ProfileFiles + $HomeFiles + $MobileFiles

$script:NodeExe = (Get-Command node -ErrorAction SilentlyContinue).Source

# ---------- 基础工具 ----------
function Write-Head($text) {
    Write-Host ''
    Write-Host ('=' * 62) -ForegroundColor DarkGray
    Write-Host "  $text" -ForegroundColor Cyan
    Write-Host ('=' * 62) -ForegroundColor DarkGray
}

function Write-Ok($text)    { Write-Host "  [正常] $text" -ForegroundColor Green }
function Write-Bad($text)   { Write-Host "  [问题] $text" -ForegroundColor Red }
function Write-Warn2($text) { Write-Host "  [注意] $text" -ForegroundColor Yellow }
function Write-Info($text)  { Write-Host "  [--]   $text" -ForegroundColor Gray }

function Get-Utf8NoBomEncoding {
    return (New-Object System.Text.UTF8Encoding($false))
}

function Test-HasBom([string]$path) {
    try {
        $fs = [System.IO.File]::OpenRead($path)
        try {
            if ($fs.Length -lt 3) { return $false }
            $b = New-Object byte[] 3
            [void]$fs.Read($b, 0, 3)
            return ($b[0] -eq 0xEF -and $b[1] -eq 0xBB -and $b[2] -eq 0xBF)
        } finally { $fs.Dispose() }
    } catch { return $false }
}

# 用 node 严格校验 JSON（PowerShell 的 ConvertFrom-Json 会吞掉 BOM，验不出来）
function Test-JsonStrict([string]$path) {
    if (-not $script:NodeExe) { return 'NO_NODE' }
    $js = "try{JSON.parse(require('fs').readFileSync(process.argv[1],'utf8'));console.log('OK')}catch(e){console.log('FAIL '+e.message)}"
    $out = & $script:NodeExe -e $js $path 2>&1
    return ($out | Out-String).Trim()
}

function Get-BundleCount([string]$path) {
    if (-not $script:NodeExe) { return 'n/a' }
    $js = "try{const p=JSON.parse(require('fs').readFileSync(process.argv[1],'utf8'));const b=(p.dsh&&p.dsh.profile&&p.dsh.profile.bundles)||[];console.log(b.length)}catch(e){console.log('-1')}"
    $out = & $script:NodeExe -e $js $path 2>&1
    return ($out | Out-String).Trim()
}

function Write-TextNoBom([string]$path, [string]$text) {
    $dir = Split-Path -Parent $path
    if ($dir -and -not (Test-Path $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
    [System.IO.File]::WriteAllText($path, $text, (Get-Utf8NoBomEncoding))
}

function Read-TextUtf8([string]$path) {
    return [System.IO.File]::ReadAllText($path, [System.Text.Encoding]::UTF8)
}

function Add-AutoLog([string]$line) {
    $dir = Split-Path -Parent $AutoLog
    if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
    [System.IO.File]::AppendAllText($AutoLog, "$line`r`n", (Get-Utf8NoBomEncoding))
}

# 快照内文件名 -> 还原目标路径
function Get-TargetPath([string]$name) {
    if ($name -eq 'settings.yaml') { return (Join-Path $DshHome 'settings.yaml') }
    if ($name -eq 'setup.json')    { return (Join-Path $DshHome 'mobile-access\setup.json') }
    return (Join-Path $ProfileDir $name)
}

# ---------- 快照有效性闸门 ----------
# 返回「问题列表」；空数组 = 这个快照可以当还原点。
function Test-BackupDir([string]$dir) {
    $reasons = @()

    $pkg = Join-Path $dir 'package.json'
    if (-not (Test-Path $pkg)) {
        $reasons += 'package.json 缺失'
    } else {
        if (Test-HasBom $pkg) { $reasons += 'package.json 含 BOM（宿主 JSON.parse 会崩）' }
        $r = Test-JsonStrict $pkg
        if ($r -ne 'OK' -and $r -ne 'NO_NODE') { $reasons += "package.json 解析失败：$r" }
    }

    foreach ($f in @('compatibility.json', 'setup.json')) {
        $p = Join-Path $dir $f
        if (-not (Test-Path $p)) { continue }
        if (Test-HasBom $p) { $reasons += "$f 含 BOM"; continue }
        $r = Test-JsonStrict $p
        if ($r -ne 'OK' -and $r -ne 'NO_NODE') { $reasons += "$f 解析失败：$r" }
    }

    foreach ($f in @('cordis.patch.yml', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'settings.yaml')) {
        $p = Join-Path $dir $f
        if (-not (Test-Path $p)) { continue }
        if (Test-HasBom $p) { $reasons += "$f 含 BOM" }
        if ((Get-Item $p).Length -eq 0) { $reasons += "$f 为空文件" }
    }

    return $reasons
}

function Get-SnapshotKind([string]$dir) {
    $meta = Join-Path $dir 'meta.txt'
    if (Test-Path $meta) {
        $t = Read-TextUtf8 $meta
        if ($t -match '(?m)^kind=(auto|manual)') { return $Matches[1] }
    }
    if ((Split-Path $dir -Leaf) -match 'auto') { return 'auto' }
    return 'manual'
}

# 旧快照没有 valid 行：视为有效（那时只有手动快照，都是干净的）
function Test-SnapshotValid([string]$dir) {
    $meta = Join-Path $dir 'meta.txt'
    if (-not (Test-Path $meta)) { return $true }
    $t = Read-TextUtf8 $meta
    if ($t -match '(?m)^valid=0\s*$') { return $false }
    return $true
}

function Get-SnapshotTime([string]$dir) {
    $leaf = Split-Path $dir -Leaf
    if ($leaf -match '^(\d{8}-\d{6})') {
        try { return [datetime]::ParseExact($Matches[1], 'yyyyMMdd-HHmmss', $null) } catch { }
    }
    return (Get-Item $dir).LastWriteTime
}

# ---------- check：只读体检 ----------
# schtasks 的 stderr 在 ErrorActionPreference=Stop 下会被当成终止错误，这里收口
function Invoke-SchTasks([string[]]$SchArgs) {
    $prev = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $out = & schtasks @SchArgs 2>&1 | Out-String
        return [pscustomobject]@{ Output = $out.Trim(); Code = $LASTEXITCODE }
    } finally { $ErrorActionPreference = $prev }
}

function Get-TaskInfo {
    $r = Invoke-SchTasks @('/query', '/tn', $TaskName, '/v', '/fo', 'LIST')
    $exists = ($r.Code -eq 0)
    $next = ''
    if ($exists) {
        $m = [regex]::Match($r.Output, '(?im)^\s*(下一次运行时间|Next Run Time)\s*[:：]\s*(.+?)\s*$')
        if ($m.Success) { $next = $m.Groups[2].Value.Trim() }
    }
    return [pscustomobject]@{ Exists = $exists; NextRun = $next; Raw = $r.Output }
}

function Invoke-Check {
    Write-Head "DSH 崩溃救援 · 只读体检（profile: $ProfileName）"

    Write-Host '  DSH home    : ' -NoNewline; Write-Host $DshHome
    Write-Host '  profile 目录 : ' -NoNewline; Write-Host $ProfileDir

    if (-not (Test-Path $ProfileDir)) {
        Write-Bad "profile 目录不存在：$ProfileDir"
        Write-Info "检查 -ProfileName 参数是否正确（现有 profile 见 $DshHome\profiles）"
        return
    }
    Write-Ok 'profile 目录存在'

    # 运行时依赖
    Write-Head '运行时依赖（救援工具自身需要）'
    if ($script:NodeExe) { Write-Ok "node -> $script:NodeExe" }
    else { Write-Warn2 'node 不在 PATH：JSON 严格校验会退化，建议装 node' }
    $pnpm = Get-Command pnpm -ErrorAction SilentlyContinue
    if ($pnpm) { Write-Ok "pnpm -> $($pnpm.Source)" } else { Write-Warn2 'pnpm 不在 PATH（还原后可能需要手动 pnpm install）' }

    # 受管文件逐个验
    Write-Head '受管文件（manifest / 配置）'
    foreach ($f in $AllFiles) {
        $p = Get-TargetPath $f
        if (-not (Test-Path $p)) { Write-Info "$f 不存在（可能正常，视插件而定）"; continue }
        $size = (Get-Item $p).Length
        if (Test-HasBom $p) {
            Write-Bad "$f  [$size 字节] 含 UTF-8 BOM —— 这就是启动崩溃的元凶，用 restore 回滚"
            continue
        }
        if ($f -eq 'package.json') {
            $r = Test-JsonStrict $p
            if ($r -eq 'OK' -or $r -eq 'NO_NODE') {
                $bc = Get-BundleCount $p
                Write-Ok "$f  [$size 字节] JSON 严格校验通过（bundles: $bc）"
            } else {
                Write-Bad "$f  [$size 字节] JSON 解析失败 -> $r"
            }
        } elseif ($f -eq 'compatibility.json' -or $f -eq 'setup.json') {
            $r = Test-JsonStrict $p
            if ($r -eq 'OK' -or $r -eq 'NO_NODE') { Write-Ok "$f  [$size 字节] JSON 校验通过" }
            else { Write-Bad "$f  [$size 字节] JSON 解析失败 -> $r" }
        } else {
            Write-Ok "$f  [$size 字节] 存在，无 BOM"
        }
    }

    # 崩溃判断
    $pkgPath = Get-TargetPath 'package.json'
    if ((Test-Path $pkgPath) -and -not (Test-HasBom $pkgPath)) {
        $r = Test-JsonStrict $pkgPath
        if ($r -ne 'OK' -and $r -ne 'NO_NODE') {
            Write-Head '救援建议'
            Write-Host '  package.json 已损坏 —— 这就是「启动秒死」的典型原因。' -ForegroundColor Yellow
            Write-Host '  下一步：restore -List 看还原点，然后 restore -Latest 一键回滚' -ForegroundColor Yellow
        }
    }

    # 还原点
    Write-Head '还原点'
    $points = @(Get-RestorePoints)
    $valid = @($points | Where-Object { $_.Kind -eq 'snapshot' -and $_.Valid })
    $manualBaks = @($points | Where-Object { $_.Kind -eq 'file' })
    if ($points.Count -eq 0) {
        Write-Warn2 '没有任何还原点！建议立刻跑一次 backup 建立基线'
    } else {
        Write-Ok "有效还原点：$($valid.Count) 份（snapshot 目录 $SnapRoot）"
        if (Test-Path $DamagedDir) {
            $dn = @(Get-ChildItem $DamagedDir -Directory -ErrorAction SilentlyContinue).Count
            if ($dn -gt 0) { Write-Warn2 "已隔离的坏快照：$dn 份（damaged\，不会被一键还原选中）" }
        }
        if ($manualBaks.Count -gt 0) { Write-Info "profile 内历史散件备份（.bak/.crashed/.broken 等）：$($manualBaks.Count) 份" }
        Write-Info '用 restore -List 查看完整清单'
    }

    # 定时备份
    Write-Head '定时备份'
    $autoPts = @($valid | Where-Object { $_.SnapshotKind -eq 'auto' })
    if ($autoPts.Count -gt 0) {
        $last = $autoPts[0]
        $ageMin = [int]((Get-Date) - $last.Time).TotalMinutes
        $msg = "上次自动备份：$($last.Time.ToString('yyyy-MM-dd HH:mm'))（$ageMin 分钟前）"
        if ($ageMin -gt ($IntervalMinutes * 3)) { Write-Warn2 "$msg —— 超过 3 个周期没备份，定时任务可能没在跑" }
        else { Write-Ok $msg }
    } else {
        Write-Warn2 '上次自动备份：无（定时备份可能还没装）'
    }
    $task = Get-TaskInfo
    if ($task.Exists) {
        Write-Ok "计划任务已安装：$TaskName"
        if ($task.NextRun) { Write-Info "下次运行：$($task.NextRun)" }
    } else {
        Write-Warn2 "计划任务未安装：$TaskName（用 install 安装，每 $IntervalMinutes 分钟自动快照）"
    }

    # 最近崩溃日志
    Write-Head '最近崩溃日志（宿主自写）'
    if (Test-Path $CrashLogDir) {
        $logs = Get-ChildItem $CrashLogDir -Filter 'crash-*.log' -ErrorAction SilentlyContinue |
                Sort-Object LastWriteTime -Descending | Select-Object -First 3
        if ($logs) {
            foreach ($l in $logs) { Write-Info "$($l.LastWriteTime.ToString('MM-dd HH:mm'))  $($l.Name)" }
            Write-Info "目录：$CrashLogDir"
        } else { Write-Info '无 crash 日志' }
    } else { Write-Info "崩溃日志目录不存在：$CrashLogDir" }
}

# ---------- 还原点收集 ----------
function Get-RestorePoints {
    $pts = @()

    if (Test-Path $SnapRoot) {
        Get-ChildItem $SnapRoot -Directory -ErrorAction SilentlyContinue |
            Where-Object { $_.Name -ne 'damaged' -and $_.Name -notlike '.*' } |
            ForEach-Object {
                $pts += [pscustomobject]@{
                    Kind         = 'snapshot'
                    SnapshotKind = (Get-SnapshotKind $_.FullName)
                    Valid        = (Test-SnapshotValid $_.FullName)
                    Label        = $_.Name
                    Dir          = $_.FullName
                    File         = $null
                    Time         = (Get-SnapshotTime $_.FullName)
                }
            }
    }

    # profile 内散件备份（单文件）
    foreach ($base in ($ProfileFiles | Sort-Object { $_.Length } -Descending)) {
        Get-ChildItem $ProfileDir -Filter "$base.*" -Force -ErrorAction SilentlyContinue |
            Where-Object { $_.Name -ne $base -and $_.Name -notlike '*.broken-*' } |
            Sort-Object LastWriteTime -Descending |
            ForEach-Object {
                $pts += [pscustomobject]@{
                    Kind         = 'file'
                    SnapshotKind = 'manual'
                    Valid        = $true
                    Label        = $_.Name
                    Dir          = $null
                    File         = $_.FullName
                    Time         = $_.LastWriteTime
                }
            }
    }

    return ($pts | Sort-Object Time -Descending)
}

function Resolve-BaseName([string]$fileName) {
    foreach ($b in ($ProfileFiles | Sort-Object { $_.Length } -Descending)) {
        if ($fileName -eq $b -or $fileName.StartsWith("$b.")) { return $b }
    }
    return $null
}

# ---------- backup：打快照 ----------
function New-Snapshot([string]$kind) {
    # 清理上次中断留下的 staging
    if (Test-Path $SnapRoot) {
        Get-ChildItem $SnapRoot -Directory -Filter '.staging-*' -ErrorAction SilentlyContinue |
            Where-Object { $_.LastWriteTime -lt (Get-Date).AddHours(-1) } |
            ForEach-Object { Remove-Item $_.FullName -Recurse -Force -ErrorAction SilentlyContinue }
    }

    $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
    $name = "$stamp-$kind-$ProfileName"
    $staging = Join-Path $SnapRoot ".staging-$stamp"
    if (Test-Path $staging) { Remove-Item $staging -Recurse -Force }
    New-Item -ItemType Directory -Force -Path $staging | Out-Null

    $n = 0
    foreach ($f in $AllFiles) {
        $src = Get-TargetPath $f
        if (Test-Path $src) {
            Copy-Item $src (Join-Path $staging $f) -Force
            $n++
        }
    }

    $reasons = @(Test-BackupDir $staging)
    $valid = ($reasons.Count -eq 0)
    $pkg = Get-TargetPath 'package.json'
    $bundles = if (Test-Path $pkg) { Get-BundleCount $pkg } else { 'n/a' }

    $meta = @(
        "time=$((Get-Date).ToString('yyyy-MM-dd HH:mm:ss'))"
        "profile=$ProfileName"
        "kind=$kind"
        "valid=$(if ($valid) { 1 } else { 0 })"
        "reason=$($reasons -join ' | ')"
        "dsh_home=$DshHome"
        "bundles=$bundles"
        "files=$n"
    ) -join "`r`n"
    Write-TextNoBom (Join-Path $staging 'meta.txt') $meta

    $dest = if ($valid) { Join-Path $SnapRoot $name } else { Join-Path $DamagedDir $name }
    $destParent = Split-Path -Parent $dest
    if (-not (Test-Path $destParent)) { New-Item -ItemType Directory -Force -Path $destParent | Out-Null }
    if (Test-Path $dest) { Remove-Item $dest -Recurse -Force }
    Move-Item $staging $dest

    return [pscustomobject]@{
        Dir = $dest; Name = $name; Valid = $valid; Reasons = $reasons
        Files = $n; Bundles = $bundles; Kind = $kind
    }
}

function Remove-OldSnapshots {
    foreach ($k in @('manual', 'auto')) {
        $limit = if ($k -eq 'manual') { $Keep } else { $KeepAuto }
        $items = @(Get-ChildItem $SnapRoot -Directory -ErrorAction SilentlyContinue |
                   Where-Object { $_.Name -ne 'damaged' -and $_.Name -notlike '.*' } |
                   Where-Object { (Get-SnapshotKind $_.FullName) -eq $k } |
                   Sort-Object Name -Descending)
        if ($items.Count -gt $limit) {
            $items | Select-Object -Skip $limit | ForEach-Object {
                Remove-Item $_.FullName -Recurse -Force -ErrorAction SilentlyContinue
                if (-not $Auto) { Write-Info "已清理旧快照：$($_.Name)" }
            }
        }
    }
}

function Invoke-Backup {
    $kind = if ($Auto) { 'auto' } else { 'manual' }

    if (-not (Test-Path $ProfileDir)) {
        $msg = "profile 目录不存在：$ProfileDir"
        if ($Auto) { Add-AutoLog "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')  FAIL  $msg" }
        else { Write-Bad $msg }
        return 1
    }

    if (-not $Auto) { Write-Head "DSH 救援快照（手动 · profile: $ProfileName）" }

    $res = New-Snapshot -kind $kind
    $stampTxt = (Get-Date -Format 'yyyy-MM-dd HH:mm:ss')

    if ($Auto) {
        if ($res.Valid) {
            Add-AutoLog "$stampTxt  OK    snap=$($res.Name)  files=$($res.Files)  bundles=$($res.Bundles)"
        } else {
            Add-AutoLog "$stampTxt  FAIL  snap=$($res.Name)  reason=$($res.Reasons -join ' | ')"
        }
        Remove-OldSnapshots
        return 0
    }

    if ($res.Valid) {
        Write-Ok "快照完成：$($res.Name)（$($res.Files) 个文件，bundles: $($res.Bundles)）"
    } else {
        Write-Warn2 "本次快照无效，已隔离到 damaged\：$($res.Name)"
        foreach ($r in $res.Reasons) { Write-Bad $r }
        Write-Info '无效快照不会成为一键还原的目标；这就是崩溃瞬间配置已损坏时的正常表现'
    }
    Remove-OldSnapshots
    if ($res.Valid) { return 0 }
    return 1
}

# ---------- restore：回滚 ----------
function Show-RestorePoints($points) {
    Write-Head '可用还原点（按时间倒序）'
    if ($points.Count -eq 0) { Write-Warn2 '没有任何还原点。先用 backup 建基线。'; return }
    $i = 1
    foreach ($p in $points) {
        if ($p.Kind -eq 'snapshot') {
            $kindTxt = if ($p.SnapshotKind -eq 'auto') { '自动快照' } else { '手动快照' }
            $validTxt = if ($p.Valid) { '有效' } else { '无效' }
            $t = $p.Time.ToString('MM-dd HH:mm')
            Write-Host ("  [{0,2}] {1}  {2}  {3}  {4}" -f $i, $kindTxt, $validTxt, $t, $p.Label)
        } else {
            $t = $p.Time.ToString('MM-dd HH:mm')
            Write-Host ("  [{0,2}] {1}  {2}  {3}" -f $i, '单文件  ', $t, $p.Label)
        }
        $i++
    }
}

function Apply-Point($point, [string]$stamp) {
    $applied = @()
    if ($point.Kind -eq 'snapshot') {
        foreach ($f in $AllFiles) {
            $src = Join-Path $point.Dir $f
            if (-not (Test-Path $src)) { continue }
            $dst = Get-TargetPath $f
            $dstDir = Split-Path -Parent $dst
            if (-not (Test-Path $dstDir)) { New-Item -ItemType Directory -Force -Path $dstDir | Out-Null }
            if (Test-Path $dst) { Copy-Item $dst "$dst.broken-$stamp" -Force }
            Copy-Item $src $dst -Force
            $applied += $f
            Write-Ok "已还原 $f -> $dst"
        }
    } else {
        $base = Resolve-BaseName $point.Label
        if (-not $base) { Write-Bad "无法识别文件归属：$($point.Label)"; return @() }
        $dst = Join-Path $ProfileDir $base
        if (Test-Path $dst) { Copy-Item $dst "$dst.broken-$stamp" -Force }
        Copy-Item $point.File $dst -Force
        $applied += $base
        Write-Ok "已还原 $base（来源：$($point.Label)）"
    }
    return $applied
}

function Test-RestoredFiles {
    $problems = @()
    $pkg = Join-Path $ProfileDir 'package.json'
    if (Test-Path $pkg) {
        if (Test-HasBom $pkg) { $problems += 'package.json 含 BOM' }
        $r = Test-JsonStrict $pkg
        if ($r -ne 'OK' -and $r -ne 'NO_NODE') { $problems += "package.json 解析失败：$r" }
    }
    return $problems
}

function Invoke-Restore {
    $points = @(Get-RestorePoints)

    if ($List -or ($Command -eq 'list')) {
        Show-RestorePoints $points
        Write-Host ''
        if (Test-Path $DamagedDir) {
            $dn = @(Get-ChildItem $DamagedDir -Directory -ErrorAction SilentlyContinue).Count
            Write-Info "另有 $dn 份坏快照隔离在 damaged\（不参与还原）"
        }
        Write-Info '一键还原：restore -Latest      指定编号：restore -Id <编号>'
        return
    }

    if ($Latest) {
        $candidates = @($points | Where-Object { $_.Kind -eq 'snapshot' -and $_.Valid })
        if ($candidates.Count -eq 0) {
            Write-Bad '没有可用的有效还原点'
            Write-Info '先跑一次 backup 建基线；或用 restore -List 查看现存快照'
            Write-Info '若还原点全部无效，说明备份期间配置已经是坏状态，需要人工处理'
            exit 1
        }
        $point = $candidates[0]
    } elseif ($Id -gt 0) {
        if ($points.Count -eq 0) { Write-Bad '没有任何还原点可用'; exit 1 }
        if ($Id -gt $points.Count) { Write-Bad "编号超范围（1-$($points.Count)）"; exit 1 }
        $point = $points[$Id - 1]
    } else {
        if ($points.Count -eq 0) { Write-Bad '没有任何还原点可用'; exit 1 }
        Show-RestorePoints $points
        Write-Host ''
        $ans = Read-Host '  输入要回滚的编号（回车取消）'
        if ([string]::IsNullOrWhiteSpace($ans)) { Write-Info '已取消'; return }
        $n = 0
        if (-not [int]::TryParse($ans, [ref]$n) -or $n -lt 1 -or $n -gt $points.Count) {
            Write-Bad '编号无效，已取消'; return
        }
        $point = $points[$n - 1]
    }

    Write-Host ''
    $labelTxt = if ($point.Kind -eq 'snapshot') { "快照 $($point.Label)" } else { "单文件 $($point.Label)" }
    Write-Host "  即将回滚到：$labelTxt（$($point.Time.ToString('yyyy-MM-dd HH:mm'))）" -ForegroundColor Yellow
    if (-not $Yes) {
        $ok = Read-Host '  确认？输入 y 继续'
        if ($ok -ne 'y' -and $ok -ne 'Y') { Write-Info '已取消'; return }
    }

    $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
    $applied = @(Apply-Point $point $stamp)
    if ($applied.Count -eq 0) { Write-Bad '未还原任何文件'; exit 1 }

    Write-Head '回滚后复验'
    $problems = @(Test-RestoredFiles)
    if ($problems.Count -gt 0) {
        foreach ($p in $problems) { Write-Bad "复验失败：$p" }
        Write-Warn2 '自动退回本次改动...'
        $pkg = Join-Path $ProfileDir 'package.json'
        $bak = "$pkg.broken-$stamp"
        if (Test-Path $bak) {
            Copy-Item $bak $pkg -Force
            Write-Info '已退回回滚前状态，未留下更坏的结果'
        } else {
            Write-Bad "找不到退回源：$bak（请手动处理）"
        }
        exit 1
    }
    Write-Ok 'package.json 复验通过'

    Write-Head '下一步'
    Write-Info '1) 对齐依赖：cd 到 profile 目录后执行 pnpm install'
    Write-Info '2) 重启 DSH 桌面端'
    Write-Info '3) 复验：dsh-rescue.ps1 check'
}

# ---------- clean：清理旧备份 ----------
function Get-ItemSize([string]$path) {
    if (Test-Path $path -PathType Container) {
        $sum = (Get-ChildItem $path -Recurse -File -ErrorAction SilentlyContinue | Measure-Object Length -Sum).Sum
        if ($null -eq $sum) { return 0 }
        return $sum
    }
    return (Get-Item $path).Length
}

function Get-CleanCandidates([int]$Days) {
    $cutoff = (Get-Date).AddDays(-$Days)
    $items = @()

    if (Test-Path $SnapRoot) {
        foreach ($d in @(Get-ChildItem $SnapRoot -Directory -ErrorAction SilentlyContinue)) {
            if ($d.Name -like '.*') { continue }

            if ($d.Name -eq 'damaged') {
                foreach ($sub in @(Get-ChildItem $d.FullName -Directory -ErrorAction SilentlyContinue)) {
                    $t = Get-SnapshotTime $sub.FullName
                    if ($t -lt $cutoff) {
                        $items += [pscustomobject]@{
                            Kind = '坏快照'; Name = $sub.Name; Path = $sub.FullName
                            Time = $t; Size = (Get-ItemSize $sub.FullName)
                        }
                    }
                }
                continue
            }

            $t = Get-SnapshotTime $d.FullName
            if ($t -lt $cutoff) {
                $items += [pscustomobject]@{
                    Kind = '快照'; Name = $d.Name; Path = $d.FullName
                    Time = $t; Size = (Get-ItemSize $d.FullName)
                }
            }
        }
    }

    foreach ($base in ($ProfileFiles | Sort-Object { $_.Length } -Descending)) {
        Get-ChildItem $ProfileDir -Filter "$base.*" -Force -ErrorAction SilentlyContinue |
            Where-Object { $_.Name -ne $base -and $_.LastWriteTime -lt $cutoff } |
            ForEach-Object {
                $items += [pscustomobject]@{
                    Kind = '散件备份'; Name = $_.Name; Path = $_.FullName
                    Time = $_.LastWriteTime; Size = $_.Length
                }
            }
    }

    return ($items | Sort-Object Time)
}

function Invoke-Clean {
    Write-Head "清理旧备份（$Days 天以前）"
    $items = @(Get-CleanCandidates $Days)

    if ($items.Count -eq 0) {
        Write-Ok "没有超过 $Days 天的旧备份，无需清理"
        return 0
    }

    $total = 0
    foreach ($it in $items) { $total += $it.Size }
    Write-Info "共 $($items.Count) 项，合计 $([math]::Round($total / 1MB, 2)) MB"
    Write-Info '范围：快照目录、damaged 坏快照、profile 内受管文件的散件备份'
    Write-Host ''
    foreach ($it in $items) {
        Write-Host ("  {0}  {1,-6}  {2}" -f $it.Time.ToString('yyyy-MM-dd'), $it.Kind, $it.Name)
    }
    Write-Host ''

    if (-not $Yes) {
        Write-Warn2 '以上只是清单，尚未删除'
        Write-Info "确认删除：clean -Days $Days -Yes"
        return 0
    }

    $n = 0
    foreach ($it in $items) {
        Remove-Item $it.Path -Recurse -Force -ErrorAction SilentlyContinue
        if (Test-Path $it.Path) { Write-Bad "删除失败：$($it.Name)" } else { $n++ }
    }
    Write-Ok "已删除 $n 项旧备份"
    return 0
}

# ---------- 定时备份（Windows 计划任务） ----------
function Get-AutoBackupEntry {
    return (Join-Path $ScriptDir 'auto-backup.cmd')
}

function Invoke-Install {
    $entry = Get-AutoBackupEntry
    if (-not (Test-Path $entry)) {
        Write-Bad "找不到定时入口：$entry"
        Write-Info '该文件应与本脚本同目录（.tools\auto-backup.cmd）'
        return 1
    }

    Write-Head '安装定时备份'
    Write-Info "任务名  : $TaskName"
    Write-Info "频率    : 每 $IntervalMinutes 分钟"
    Write-Info "入口    : $entry"

    $schArgs = @('/create', '/tn', $TaskName, '/tr', $entry, '/sc', 'minute', '/mo', "$IntervalMinutes", '/f')
    $r = Invoke-SchTasks $schArgs
    if ($r.Code -ne 0) {
        Write-Bad "注册失败：$($r.Output)"
        Write-Info '若提示路径含空格，需要改用 XML 定义（当前实现只支持无空格路径）'
        return 1
    }
    Write-Ok "已注册计划任务：$TaskName（每 $IntervalMinutes 分钟）"

    # 顺手建桌面「一键还原」快捷方式
    try {
        $desktop = [Environment]::GetFolderPath('Desktop')
        $lnkPath = Join-Path $desktop 'DSH一键还原.lnk'
        $ws = New-Object -ComObject WScript.Shell
        $lnk = $ws.CreateShortcut($lnkPath)
        $lnk.TargetPath = (Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe')
        $lnk.Arguments = "-NoProfile -ExecutionPolicy Bypass -File `"$(Join-Path $ScriptDir 'dsh-rescue.ps1')`" restore -Latest"
        $lnk.WorkingDirectory = $ScriptDir
        $lnk.Description = '把 DSH 配置还原到上一次有效快照'
        $lnk.Save()
        Write-Ok "已创建桌面快捷方式：$lnkPath"
    } catch {
        Write-Warn2 "桌面快捷方式创建失败（不影响定时备份）：$($_.Exception.Message)"
    }

    Write-Head '立即验证一次'
    $run = Invoke-SchTasks @('/run', '/tn', $TaskName)
    if ($run.Code -eq 0) { Write-Ok '已触发一次备份，10 秒内可查 _auto.log' }
    else { Write-Warn2 "触发失败：$($run.Output)" }
    return 0
}

function Invoke-Uninstall {
    Write-Head '卸载定时备份'
    $r = Invoke-SchTasks @('/delete', '/tn', $TaskName, '/f')
    if ($r.Code -eq 0) {
        Write-Ok "已删除计划任务：$TaskName"
        Write-Info '已有快照保留不变；定时不再新增'
        return 0
    }
    Write-Warn2 "删除失败（可能本来就没装）：$($r.Output)"
    return 1
}

function Invoke-Status {
    Write-Head '定时备份状态'
    $task = Get-TaskInfo
    if (-not $task.Exists) {
        Write-Warn2 "未安装：$TaskName"
        Write-Info '用 install 安装（每 30 分钟自动快照，不依赖 DSH 存活）'
        return 0
    }
    Write-Ok "已安装：$TaskName"
    # 任务启用状态（Ready/Disabled），精确判断而非靠 NextRun 猜测
    $st = [regex]::Match($task.Raw, '(?im)^\s*(状态|Status)\s*[:：]\s*(.+?)\s*$')
    $stateTxt = if ($st.Success) { $st.Groups[2].Value.Trim() } else { '' }
    if ($stateTxt -match 'Disabled|禁用') {
        Write-Bad "任务状态：已禁用（用 install 重装）"
    } else {
        if ($stateTxt) { Write-Ok "任务状态：$stateTxt" }
    }
    # 下次运行：如实显示原值；schtasks 在任务刚触发后可能短暂给 N/A，这不是禁用
    $nr = [regex]::Match($task.Raw, '(?im)^\s*(下一次运行时间|Next Run Time)\s*[:：]\s*(.+?)\s*$')
    if ($nr.Success -and $nr.Groups[2].Value.Trim() -ne '') {
        Write-Info "下次运行：$($nr.Groups[2].Value.Trim())"
    } else {
        Write-Info '下次运行：N/A（任务刚触发后可能短暂如此，稍后自动恢复，非禁用）'
    }
    # 重复频率（让状态可读，判断是否按预期周期运行）
    $rep = [regex]::Match($task.Raw, '(?im)^\s*(Repeat: Every|重复: 每)\s*[:：]\s*(.+?)\s*$')
    if ($rep.Success) { Write-Info "重复频率：每 $($rep.Groups[2].Value.Trim())" }
    $m = [regex]::Match($task.Raw, '(?im)^\s*(上次运行时间|Last Run Time)\s*[:：]\s*(.+?)\s*$')
    if ($m.Success) { Write-Info "上次运行：$($m.Groups[2].Value.Trim())" }
    $r = [regex]::Match($task.Raw, '(?im)^\s*(上次结果|Last Result)\s*[:：]\s*(.+?)\s*$')
    if ($r.Success) { Write-Info "上次结果：$($r.Groups[2].Value.Trim())" }

    if (Test-Path $AutoLog) {
        Write-Head '最近自动备份日志'
        $lines = @(Get-Content $AutoLog -Encoding UTF8 -ErrorAction SilentlyContinue | Select-Object -Last 5)
        foreach ($l in $lines) { Write-Info $l }
    } else {
        Write-Info '还没有自动备份日志（第一次触发后会生成 _auto.log）'
    }
    return 0
}

# ---------- 中文菜单 ----------
function Invoke-InteractiveMenu {
    try { $Host.UI.RawUI.WindowTitle = 'DSH 崩溃救援工具' } catch { }
    while ($true) {
        Clear-Host
        Write-Host '============================================================' -ForegroundColor DarkGray
        Write-Host '  DSH 崩溃救援工具' -ForegroundColor Cyan
        Write-Host '============================================================' -ForegroundColor DarkGray
        Write-Host ''
        Write-Host '   1   体检（只读，先跑这个）'
        Write-Host '   2   立即快照（手动备份）'
        Write-Host '   3   查看还原点 / 选择指定快照还原'
        Write-Host '   4   一键还原到上一次正常状态'
        Write-Host '   5   定时备份（安装 / 卸载 / 状态）'
        Write-Host "   6   清理 $Days 天前的旧备份"
        Write-Host '   0   退出'
        Write-Host ''
        $ans = Read-Host '  请选择'

        switch ($ans) {
            '1' { Invoke-Check; Write-Host ''; Read-Host '  回车返回菜单' | Out-Null }
            '2' { Invoke-Backup | Out-Null; Write-Host ''; Read-Host '  回车返回菜单' | Out-Null }
            '3' {
                $pts = @(Get-RestorePoints)
                if ($pts.Count -eq 0) { Show-RestorePoints $pts }
                else { Invoke-Restore }
                Write-Host ''; Read-Host '  回车返回菜单' | Out-Null
            }
            '4' {
                $script:Latest = $true
                $script:Yes = $false
                Invoke-Restore
                $script:Latest = $false
                Write-Host ''; Read-Host '  回车返回菜单' | Out-Null
            }
            '5' {
                Clear-Host
                Invoke-Status | Out-Null
                Write-Host ''
                Write-Host '   输入 i 安装 / u 卸载 / 其他键返回'
                $sub = Read-Host '  选择'
                if ($sub -eq 'i' -or $sub -eq 'I') { Invoke-Install | Out-Null }
                elseif ($sub -eq 'u' -or $sub -eq 'U') { Invoke-Uninstall | Out-Null }
                Write-Host ''; Read-Host '  回车返回菜单' | Out-Null
            }
            '6' {
                Invoke-Clean | Out-Null
                Write-Host ''
                $sub = Read-Host '  输入 y 真正删除，其他键返回（不删）'
                if ($sub -eq 'y' -or $sub -eq 'Y') {
                    $script:Yes = $true
                    Invoke-Clean | Out-Null
                    $script:Yes = $false
                }
                Write-Host ''; Read-Host '  回车返回菜单' | Out-Null
            }
            '0' { return }
            default { }
        }
    }
}

# ---------- 入口 ----------
switch ($Command) {
    'check'     { Invoke-Check }
    'backup'    { exit (Invoke-Backup) }
    'restore'   { Invoke-Restore }
    'list'      { $List = $true; Invoke-Restore }
    'install'   { exit (Invoke-Install) }
    'uninstall' { exit (Invoke-Uninstall) }
    'status'    { exit (Invoke-Status) }
    'clean'     { exit (Invoke-Clean) }
    'menu'      { Invoke-InteractiveMenu }
}
