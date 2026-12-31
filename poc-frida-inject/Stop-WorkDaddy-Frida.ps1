#requires -Version 5.1
# One-click stop for WorkDaddy-Frida (Route 2).
# Stops:
#   1. this project's WorkDaddy-Frida.exe (foreground or background) and its local fake-CDP node proxy
#   2. the project-local WorkDaddy v5.2.0.21 daemon/watchdog lifecycle (native --stop-lifecycle)
# WorkBuddy itself is left running so it can be reused after restarting the bridge.
# Only processes belonging to poc-frida-inject are touched; WorkDaddy AI and other
# WorkDaddy installs are never stopped.
$ErrorActionPreference = 'Stop'

$pocDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$exePath = [System.IO.Path]::GetFullPath((Join-Path $pocDir 'generic\dist\WorkDaddy-Frida.exe'))
$runtimeRoot = [System.IO.Path]::GetFullPath((Join-Path $pocDir 'generic\dist\WorkDaddyFridaRuntime'))
$localWorkDaddy = Join-Path $pocDir 'workdaddy-cn-5.2.0.21'
$launcher = Join-Path $localWorkDaddy 'WorkDaddyLauncher.exe'

$stoppedAny = $false

function Stop-ProjectBridgeProcesses {
    $targets = @(Get-CimInstance Win32_Process | Where-Object {
        ($_.Name -eq 'WorkDaddy-Frida.exe' -and $_.ExecutablePath -and ([System.IO.Path]::GetFullPath([string]$_.ExecutablePath) -ieq $exePath)) -or
        ($_.Name -eq 'node.exe' -and $_.CommandLine -and
            ($_.CommandLine.IndexOf($runtimeRoot, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) -and
            ($_.CommandLine -match 'proxy-main\.mjs'))
    })
    foreach ($p in $targets) {
        try {
            Stop-Process -Id ([int]$p.ProcessId) -Force -ErrorAction Stop
            $script:stoppedAny = $true
            Write-Host "[停止] $($p.Name) PID=$($p.ProcessId)"
        } catch {
            Write-Host "[跳过] $($p.Name) PID=$($p.ProcessId): $($_.Exception.Message)"
        }
    }
}

try {
    Stop-ProjectBridgeProcesses
    Start-Sleep -Milliseconds 600
    # Second pass catches a proxy child that respawned or was still visible after the first query.
    Stop-ProjectBridgeProcesses
} catch {
    Write-Host "[警告] 清理 WorkDaddy-Frida 进程时出错: $($_.Exception.Message)"
}

if (Test-Path -LiteralPath $launcher) {
    try {
        Push-Location -LiteralPath $localWorkDaddy
        try {
            & $launcher --stop-lifecycle --app-dir $localWorkDaddy | Out-Null
            $code = $LASTEXITCODE
        } finally {
            Pop-Location
        }
        if ($code -eq 0) {
            Write-Host "[停止] 项目内 WorkDaddy daemon / watchdog 已停止"
            $stoppedAny = $true
        } else {
            Write-Host "[提示] WorkDaddyLauncher --stop-lifecycle 返回 $code（可能本来就没有运行）"
        }
    } catch {
        Write-Host "[提示] 停止项目内 WorkDaddy 生命周期失败: $($_.Exception.Message)"
    }
}

$portBusy = $false
try {
    $portBusy = [bool](Get-NetTCPConnection -LocalPort 9222 -State Listen -ErrorAction SilentlyContinue)
} catch {}
if ($portBusy) {
    Write-Host "[注意] 端口 9222 仍被其它进程监听（不是本项目代理，未处理）"
} else {
    Write-Host "[完成] 9222 假 CDP 端口已释放"
}
if (-not $stoppedAny) {
    Write-Host "没有发现正在运行的 WorkDaddy-Frida。"
}
exit 0
