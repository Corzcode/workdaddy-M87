# Rebuild generic\dist\WorkDaddy-Frida.exe
# Requirements: Go toolchain (CGO disabled), frida-compile node_modules in ..\,
# and a WorkDaddy v5.2.0.21 install with its bundled node.exe at $NodeExe.
#
# Packaging layout is unchanged (single Go exe + embedded app.zip):
#   default            -> lib\proxy-main.mjs (Route 2: fake CDP proxy + daemon injection, stays resident)
#   --inject-only      -> lib\inject.mjs     (legacy one-shot direct injection)
param(
    [string]$NodeExe = ""
)
$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location -LiteralPath $here
if (-not $NodeExe) {
    $NodeExe = Join-Path (Split-Path -Parent $here) "workdaddy-cn-5.2.0.21\scripts\runtime\node\node.exe"
}
if (-not (Test-Path -LiteralPath $NodeExe -PathType Leaf)) {
    throw "找不到 Node 运行时: $NodeExe（请先解压 WorkDaddy 5.2.0.21 便携包到 poc-frida-inject\workdaddy-cn-5.2.0.21，或用 -NodeExe 指定）"
}

function Compile-Agent([string]$src, [string]$dst) {
    if ((Test-Path $dst) -and ((Get-Item $dst).LastWriteTimeUtc -ge (Get-Item $src).LastWriteTimeUtc)) { return }
    Write-Host "compiling $src -> $dst"
    Push-Location ..
    & $NodeExe "node_modules\frida-compile\dist\cli.js" $src -o $dst
    $code = $LASTEXITCODE
    Pop-Location
    if ($code -ne 0) { throw "frida-compile failed: $src ($code)" }
}

# 0) patch frida-electron-bridge (isolate adoption reliability)
& $NodeExe (Join-Path $here "patch-frida-bridge.mjs")
if ($LASTEXITCODE -ne 0) { throw "patch-frida-bridge failed ($LASTEXITCODE)" }

# 1) compile runtime agents (only when sources changed)
Compile-Agent "generic\agent_runtime.mjs" "generic\lib\agent_runtime.bundle.js"
Compile-Agent "cdp-proxy\agent_cdp.mjs" "cdp-proxy\agent_cdp.bundle.js"

# 2) stage runtime files
$stage = Join-Path $here "stage"
if (Test-Path $stage) { Remove-Item $stage -Recurse -Force }
New-Item -ItemType Directory -Force -Path "$stage\node", "$stage\lib", "$stage\node_modules\frida\build\src" | Out-Null
Copy-Item $NodeExe "$stage\node\node.exe" -Force
Copy-Item "lib\inject.mjs", "lib\agent_runtime.bundle.js", "proxy-main.mjs" "$stage\lib\" -Force
Copy-Item "..\cdp-proxy\cdp-server.mjs", "..\cdp-proxy\platform.mjs", "..\cdp-proxy\agent_cdp.bundle.js" "$stage\lib\" -Force
Copy-Item "..\node_modules\frida\package.json" "$stage\node_modules\frida\package.json" -Force
Copy-Item "..\node_modules\frida\build\frida_binding.node" "$stage\node_modules\frida\build\frida_binding.node" -Force
Copy-Item "..\node_modules\frida\build\src\frida.js" "$stage\node_modules\frida\build\src\frida.js" -Force
foreach ($d in 'bindings', 'minimatch', 'brace-expansion', 'balanced-match', 'file-uri-to-path', 'ws') {
    Copy-Item "..\node_modules\$d" "$stage\node_modules\$d" -Recurse -Force
}

# 3) zip into go\app.zip (embedded by go:embed)
if (Test-Path "go\app.zip") { Remove-Item "go\app.zip" -Force }
Add-Type -AssemblyName System.IO.Compression.FileSystem
[System.IO.Compression.ZipFile]::CreateFromDirectory($stage, (Join-Path $here "go\app.zip"), [System.IO.Compression.CompressionLevel]::Optimal, $false)

# 4) build single exe
New-Item -ItemType Directory -Force -Path "dist" | Out-Null
$env:CGO_ENABLED = '0'
Push-Location go
go build -trimpath -ldflags "-s -w" -o "..\dist\WorkDaddy-Frida.exe" .
$code = $LASTEXITCODE
Pop-Location
if ($code -ne 0) { throw "go build failed: $code" }
$exe = Get-Item "dist\WorkDaddy-Frida.exe"
Write-Host ("built: {0}  {1:N1} MB" -f $exe.FullName, ($exe.Length / 1MB))
