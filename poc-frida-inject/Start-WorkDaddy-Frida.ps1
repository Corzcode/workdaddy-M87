#requires -Version 5.1
# One-click launcher for WorkDaddy-Frida single-file exe (Route 2).
# Self-contained inside the project folder: uses poc-frida-inject\workdaddy-cn-5.2.0.21
# (portable WorkDaddy v5.2.0.21 runtime kept in the project) and does NOT touch
# or call any WorkDaddy installed elsewhere on the machine.
# Extra args are passed through, e.g.:
#   Start-WorkDaddy-Frida.cmd --port 9222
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
foreach ($a in $forward) {
    if ($a -eq '--workdaddy' -or ([string]$a).StartsWith('--workdaddy=')) { $hasWorkDaddyArg = $true }
}
if (-not $hasWorkDaddyArg) {
    if (-not (Test-Path -LiteralPath (Join-Path $localWorkDaddy 'WorkDaddyLauncher.exe'))) {
        Write-Host "找不到项目内 WorkDaddy 5.2.0.21 运行时: $localWorkDaddy"
        Write-Host "请把 WorkDaddy-CN-Portable-5.2.0.21.zip 解压到该目录，或显式传 --workdaddy <目录>。"
        exit 1
    }
    $forward += @('--workdaddy', $localWorkDaddy)
}

Write-Host "[启动] $exe"
& $exe @forward
exit $LASTEXITCODE
