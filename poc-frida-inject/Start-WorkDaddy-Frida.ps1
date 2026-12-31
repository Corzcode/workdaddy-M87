#requires -Version 5.1
# One-click launcher for WorkDaddy-Frida single-file exe (Route 2).
# Default mode: starts the CDP bridge in the background (detached hidden
# process), shows injection progress from the log, and returns. The window can
# then be closed without stopping the service; use Stop-WorkDaddy-Frida.cmd to
# stop the bridge and the project-local WorkDaddy daemon/watchdog.
# Extra args are passed through, e.g.:
#   Start-WorkDaddy-Frida.cmd --port 9222
#   Start-WorkDaddy-Frida.cmd --foreground   (old behavior: window holds process)
#   Start-WorkDaddy-Frida.cmd --inject-only
$ErrorActionPreference = 'Stop'

$pocDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$exe = Join-Path $pocDir 'generic\dist\WorkDaddy-Frida.exe'
$localWorkDaddy = Join-Path $pocDir 'workdaddy-cn-5.2.0.21'

if (-not (Test-Path -LiteralPath $exe)) {
    Write-Host "找不到单文件程序: $exe"
    Write-Host "请先在仓库里运行 generic\build-exe.ps1 重新构建。"
    exit 1
}

$forward = @($args)
$hasWorkDaddyArg = $false
$mode = 'background'
$port = 9222
for ($i = 0; $i -lt $forward.Count; $i++) {
    $a = [string]$forward[$i]
    if ($a -eq '--workdaddy' -or $a.StartsWith('--workdaddy=')) { $hasWorkDaddyArg = $true }
    if ($a -eq '--foreground' -or $a -eq '--inject-only') { $mode = 'foreground' }
    if ($a -eq '--port' -and ($i + 1) -lt $forward.Count) { try { $port = [int]$forward[$i + 1] } catch {} }
    if ($a.StartsWith('--port=')) { try { $port = [int]$a.Substring(7) } catch {} }
}
if (-not $hasWorkDaddyArg) {
    if (-not (Test-Path -LiteralPath (Join-Path $localWorkDaddy 'WorkDaddyLauncher.exe'))) {
        Write-Host "找不到项目内 WorkDaddy 5.2.0.21 运行时: $localWorkDaddy"
        Write-Host "请把 WorkDaddy-CN-Portable-5.2.0.21.zip 解压到该目录，或显式传 --workdaddy <目录>。"
        exit 1
    }
    $forward += @('--workdaddy', $localWorkDaddy)
}

# If the fake CDP bridge is already fully ready, don't start a duplicate.
if ($mode -eq 'background') {
    try {
        $probe = Invoke-WebRequest -Uri "http://127.0.0.1:$port/json/list" -UseBasicParsing -TimeoutSec 2
        if ($probe.StatusCode -eq 200) {
            Write-Host "[提示] 检测到 127.0.0.1:$port 上的后台 CDP 桥已在运行，无需重复启动。"
            Write-Host "如需重启：先运行 Stop-WorkDaddy-Frida.cmd，再运行本脚本。"
            exit 0
        }
    } catch {}
}

if ($mode -eq 'background') {
    $dataDir = if ($env:APPDATA) { Join-Path $env:APPDATA 'WorkDaddy' } else { Join-Path ([Environment]::GetFolderPath('ApplicationData')) 'WorkDaddy' }
    $logFile = if ($env:WORKDADDY_FRIDA_LOG) { $env:WORKDADDY_FRIDA_LOG } else { Join-Path $dataDir 'workdaddy-frida.log' }
    $logDir = Split-Path -Parent $logFile
    if ($logDir -and -not (Test-Path -LiteralPath $logDir)) { New-Item -ItemType Directory -Force -Path $logDir | Out-Null }
    $startPos = 0L
    if (Test-Path -LiteralPath $logFile) { $startPos = (Get-Item -LiteralPath $logFile).Length }

    $cleanArgs = @()
    foreach ($a in $forward) {
        $s = [string]$a
        if ($s -eq '--foreground' -or $s -eq '--background' -or $s -eq '-d') { continue }
        $cleanArgs += $a
    }
    $cleanArgs += '--background'

    Write-Host "[启动] 正在转入后台运行 WorkDaddy-Frida ..."
    & $exe @cleanArgs
    $code = $LASTEXITCODE
    if ($code -ne 0) {
        Write-Host "启动失败 (exit=$code)"
        exit $code
    }

    # Show background log until injection is confirmed (max 120s). Closing the
    # window at any time is safe: the detached background process keeps running.
    $deadline = (Get-Date).AddSeconds(120)
    $success = $false
    $buf = ''
    while ((Get-Date) -lt $deadline) {
        Start-Sleep -Milliseconds 500
        if (Test-Path -LiteralPath $logFile) {
            try {
                $fs = [System.IO.File]::Open($logFile, 'Open', 'Read', 'ReadWrite')
                try {
                    if ($fs.Length -gt $startPos) {
                        [void]$fs.Seek($startPos, 'Begin')
                        $count = [int]($fs.Length - $startPos)
                        $bytes = New-Object byte[] $count
                        $read = $fs.Read($bytes, 0, $count)
                        if ($read -gt 0) {
                            $startPos += $read
                            $buf += [System.Text.Encoding]::UTF8.GetString($bytes, 0, $read)
                            $lines = $buf -split "`r?`n"
                            if ($lines.Count -gt 0) {
                                $buf = $lines[-1]
                                for ($i = 0; $i -lt ($lines.Count - 1); $i++) {
                                    $line = $lines[$i]
                                    Write-Host $line
                                    if ($line -match '面板注入确认完成|注入结果确认|daemon>.*\[cdp\] inject ms=') { $success = $true }
                                }
                            }
                        }
                    }
                } finally { $fs.Close() }
            } catch {}
        }
        if ($success) { break }
    }

    Write-Host ''
    if ($success) {
        Write-Host '✅ 注入成功，服务已在后台运行；现在可以关闭本窗口（不会停止服务）。'
        Write-Host '需要停止时运行 Stop-WorkDaddy-Frida.cmd。'
    } else {
        Write-Host '[提示] 服务已在后台运行，120 秒内尚未看到注入确认日志。'
        Write-Host "可关闭本窗口，稍后查看日志: $logFile"
        Write-Host '需要停止时运行 Stop-WorkDaddy-Frida.cmd。'
    }
    exit 0
}

Write-Host "[启动] 前台运行（关闭此窗口会停止服务）: $exe"
& $exe @forward
exit $LASTEXITCODE
