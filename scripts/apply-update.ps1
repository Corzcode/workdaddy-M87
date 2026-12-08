# WorkDaddy Windows 自动更新替换脚本。
# 独立于 daemon 运行：停止 watchdog、替换安装目录、启动新版并验证 API；失败时保留日志并回滚。
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][Alias('SrcZip')][string]$SrcPackage,
  [string]$AppDir = '',
  [string]$Port = '47832',
  [string]$LogPath = '',
  [string]$AttemptId = 'unknown',
  # 占位符：构建时按产品替换成对应 profile（build-win-zip.sh 只替换这一行）；
  # 源码直接运行时由下面的兜底逻辑当成 workbuddy-cn。
  [string]$Profile = '__WBS_DEFAULT_PROFILE__'
)

# 日志函数必须定义在所有调用之前：PowerShell 的函数是「执行到定义语句才注册」，
# 早退路径（权限/脚本缺失/路径不符）里的 Write-ApplyLog 如果写在后面，
# 会报 CommandNotFoundException，daemon 依旧收不到 FAILED 回执。
function Write-ApplyLog {
  param([Parameter(Mandatory = $true)][string]$Message)
  $line = ("[apply] {0} {1}" -f (Get-Date -Format 'yyyy-MM-ddTHH:mm:ssK'), $Message)
  Write-Host $line
  # 直接写文件而不是只靠 Transcript：隐藏窗口的 Write-Host 没有接收方，
  # 而 daemon 只解析 apply.log 的 FAILED/done 回执。
  if ($script:LogPath) {
    try {
      $logDir = Split-Path -Parent $script:LogPath
      if ($logDir -and -not (Test-Path -LiteralPath $logDir)) {
        New-Item -ItemType Directory -Force -Path $logDir | Out-Null
      }
      Add-Content -LiteralPath $script:LogPath -Value $line -Encoding UTF8 -ErrorAction SilentlyContinue
    } catch {}
  }
}

function Stop-ApplyTranscript {
  if ($script:transcriptStarted) {
    try { Stop-Transcript | Out-Null } catch {}
    $script:transcriptStarted = $false
  }
}

# 日志必须在任何校验之前就可用：daemon 只认 apply.log 里的 FAILED/done 回执，
# 早退（权限不足、脚本缺失、路径不符）如果不写日志，面板只能干等到超时。
$script:LogPath = $LogPath
$transcriptStarted = $false
if ([string]::IsNullOrWhiteSpace($script:LogPath)) {
  $probeProfile = if ([string]::IsNullOrWhiteSpace($Profile) -or $Profile -eq '__WBS_DEFAULT_PROFILE__') { 'workbuddy-cn' } else { $Profile }
  $probeRoot = if ($env:WBSWITCH_DATA_DIR) { $env:WBSWITCH_DATA_DIR } else {
    $appDataRoot = Join-Path $env:APPDATA 'WorkDaddy'
    if ($probeProfile -eq 'workbuddy-cn') { $appDataRoot } else { Join-Path $appDataRoot ('profiles\' + $probeProfile) }
  }
  $script:LogPath = Join-Path (Join-Path $probeRoot 'update') 'apply.log'
}
# 把工作目录挪出安装目录：daemon 以 <AppDir>\scripts 为 cwd 拉起 wscript，
# 继承下来的 CWD 会让安装目录「正在使用中」，便携版 Move-Item 直接抛错。
try { Set-Location -LiteralPath $env:TEMP } catch {}
try { [Environment]::CurrentDirectory = $env:TEMP } catch {}

try {
  $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
  $principal = New-Object Security.Principal.WindowsPrincipal($identity)
  $isElevated = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
  $env:WBSWITCH_PRIVILEGE_MODE = if ($isElevated) { 'elevated' } else { 'standard' }
} catch {
  Write-ApplyLog "FAILED attempt=$AttemptId stage=identity error=无法确认当前 PowerShell 的 Windows 权限模式"
  [Console]::Error.WriteLine('无法确认当前 PowerShell 的 Windows 权限模式；更新已停止。')
  exit 5
}

$ErrorActionPreference = 'Stop'
try { . (Join-Path $PSScriptRoot 'windows-process-boundary.ps1') } catch {
  Write-ApplyLog "FAILED attempt=$AttemptId stage=boundary error=无法加载 Windows 进程身份边界: $($_.Exception.Message)"
  [Console]::Error.WriteLine('无法加载 Windows 进程身份边界；更新已停止。')
  exit 5
}
if ([string]::IsNullOrWhiteSpace($Profile) -or $Profile -eq '__WBS_DEFAULT_PROFILE__') { $Profile = 'workbuddy-cn' }
if ($Profile -notin @('workbuddy-cn', 'workbuddy-ai', 'codebuddy-cn', 'codebuddy-intl')) {
  Write-ApplyLog "FAILED attempt=$AttemptId stage=profile error=Unknown client profile $Profile"
  exit 1
}
$productName = (@{'workbuddy-cn'='WorkDaddy'; 'workbuddy-ai'='WorkDaddy AI'; 'codebuddy-cn'='CodeDaddy CN'; 'codebuddy-intl'='CodeDaddy'})[$Profile]
if ([string]::IsNullOrWhiteSpace($AppDir)) { $AppDir = Join-Path $env:LOCALAPPDATA (Join-Path 'Programs' $productName) }
if (-not (Test-SameWindowsPath -Left $PSScriptRoot -Right (Join-Path $AppDir 'scripts'))) {
  Write-ApplyLog "FAILED attempt=$AttemptId stage=precheck error=更新脚本位置与目标安装目录不一致 script=$PSScriptRoot appDir=$AppDir"
  exit 1
}
$dataRoot = if ($env:WBSWITCH_DATA_DIR) { $env:WBSWITCH_DATA_DIR } else { Join-Path $env:APPDATA 'WorkDaddy' }
$DataDir = if ($env:WBSWITCH_DATA_DIR) { $dataRoot } elseif ($Profile -eq 'workbuddy-cn') { $dataRoot } else { Join-Path $dataRoot ('profiles\' + $Profile) }
$LogDir = Join-Path $DataDir 'update'
New-Item -ItemType Directory -Force -Path $LogDir | Out-Null
if ([string]::IsNullOrWhiteSpace($LogPath)) { $LogPath = Join-Path $LogDir 'apply.log' }
$script:LogPath = $LogPath
$transcriptStarted = $false
try {
  Start-Transcript -Path $LogPath -Append -Force | Out-Null
  $transcriptStarted = $true
} catch {
  # Transcript is diagnostic only; continue with Write-Host if the file cannot be opened.
}

function Stop-WatchdogAndPort {
  Stop-VerifiedWorkDaddyLifecycle `
    -DataDir $DataDir `
    -Port ([int]$Port) `
    -ExpectedWatchdogScript (Join-Path $AppDir 'scripts\watchdog.js') `
    -ExpectedDaemonScript (Join-Path $AppDir 'scripts\daemon.js')
}

function Stop-WorkBuddyForUpdate {
  $processName = (@{'workbuddy-cn'='WorkBuddy.exe'; 'workbuddy-ai'='WorkBuddyAI.exe'; 'codebuddy-cn'='CodeBuddy CN.exe'; 'codebuddy-intl'='CodeBuddy.exe'})[$Profile]
  $stopped = Stop-VerifiedWorkBuddyProcesses -ProcessName $processName
  if ($stopped -gt 0) { Write-ApplyLog "已停止 $processName 进程数=$stopped，释放安装目录文件锁" }
}

function Rollback-App {
  param([string]$OldDir, [string]$TargetDir)
  Write-ApplyLog "开始回滚旧版本"
  Stop-WatchdogAndPort
  Stop-WorkBuddyForUpdate
  try { if (Test-Path -LiteralPath $TargetDir) { Remove-Item -LiteralPath $TargetDir -Recurse -Force -ErrorAction SilentlyContinue } } catch {}
  if (Test-Path -LiteralPath $OldDir) {
    try { Move-Item -LiteralPath $OldDir -Destination $TargetDir -Force -ErrorAction Stop } catch {
      Write-ApplyLog "回滚失败: $($_.Exception.Message)"
    }
  }
  $oldLauncher = Join-Path $TargetDir 'scripts\launcher.cmd'
  $oldLauncherVbs = Join-Path $TargetDir 'scripts\launcher-hidden.vbs'
  try {
    if (Test-Path -LiteralPath $oldLauncherVbs) {
      Start-Process -FilePath (Join-Path $env:WINDIR 'System32\wscript.exe') -ArgumentList ('//nologo "' + $oldLauncherVbs + '"') -WorkingDirectory (Split-Path $oldLauncher) -ErrorAction Stop | Out-Null
    } elseif (Test-Path -LiteralPath $oldLauncher) {
      Start-Process -FilePath $oldLauncher -WorkingDirectory (Split-Path $oldLauncher) -ErrorAction Stop | Out-Null
    }
  } catch {
    Write-ApplyLog "回滚后启动旧 launcher 失败: $($_.Exception.Message)"
  }
}

$oldDir = "$AppDir.old"
$tmpDir = Join-Path $env:TEMP ("workdaddy-update-" + [guid]::NewGuid().ToString('N'))
$backupMade = $false
$lifecycleValidated = $false
$isSetupPackage = $false
try {
  Write-ApplyLog "start attempt=$AttemptId src=$SrcPackage dst=$AppDir port=$Port pid=$PID"
  if (-not (Test-Path -LiteralPath $SrcPackage -PathType Leaf)) { throw "更新包不存在: $SrcPackage" }
  $isSetupPackage = ([IO.Path]::GetExtension($SrcPackage) -ieq '.exe')
  Stop-WatchdogAndPort
  Stop-WorkBuddyForUpdate
  $lifecycleValidated = $true
  Write-ApplyLog "STAGE stop attempt=$AttemptId"

  foreach ($launcherPath in @((Join-Path $AppDir 'scripts\launcher.cmd'), (Join-Path $oldDir 'scripts\launcher.cmd'))) {
    if (-not (Release-VerifiedLauncherLock -LauncherPath $launcherPath)) { throw "无法释放 launcher.cmd 文件锁: $launcherPath" }
  }

  $packageName = [IO.Path]::GetFileNameWithoutExtension($SrcPackage)
  $packageVersionMatch = [regex]::Match($packageName, '([0-9]+\.[0-9]+\.[0-9]+(?:\.[0-9]+)?)')
  $packageVersion = if ($packageVersionMatch.Success) { $packageVersionMatch.Groups[1].Value } else { '' }
  if ($isSetupPackage) {
    if ([string]::IsNullOrWhiteSpace($packageVersion)) { throw "安装器文件名缺少版本号: $packageName" }
    Write-ApplyLog "artifact inspect setup=$packageName packageVersion=$packageVersion"
    # 安装器必须显式指定 /DIR：否则它会装回自己上次记住的目录，$AppDir 里仍是旧版，
    # 后面的版本校验必然失败（用户表现就是「更新永远装不上」）。
    if (Test-Path -LiteralPath $AppDir) {
      if (Test-Path -LiteralPath $oldDir) { Remove-Item -LiteralPath $oldDir -Recurse -Force -ErrorAction SilentlyContinue }
      New-Item -ItemType Directory -Force -Path $oldDir | Out-Null
      & robocopy $AppDir $oldDir /E /NFL /NDL /NJH /NJS /NP | Out-Null
      if ($LASTEXITCODE -ge 8) { throw "备份安装目录失败 (robocopy code=$LASTEXITCODE)" }
      $backupMade = $true
      Write-ApplyLog "已备份旧安装目录到 $oldDir"
      Write-ApplyLog "STAGE backup attempt=$AttemptId"
    }
    Write-ApplyLog "STAGE install attempt=$AttemptId"
    $installerArgs = '/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /DIR="' + $AppDir + '"'
    $installer = Start-Process -FilePath $SrcPackage -ArgumentList $installerArgs -WorkingDirectory (Split-Path $SrcPackage) -PassThru -WindowStyle Hidden -ErrorAction Stop
    # -Wait 没有上限：安装器被 UAC/安全软件卡住时会永久挂起，这里给 10 分钟硬上限。
    if (-not $installer.WaitForExit(600000)) {
      try { Stop-Process -Id $installer.Id -Force -ErrorAction SilentlyContinue } catch {}
      throw 'Setup.exe 超过 600 秒未结束，已终止'
    }
    Write-ApplyLog "Setup.exe 已退出 code=$($installer.ExitCode)"
    if ($installer.ExitCode -ne 0) { throw "Setup.exe 安装失败 (code=$($installer.ExitCode))" }
    Write-ApplyLog "STAGE copy attempt=$AttemptId"
    $sourceDaemonVersion = $packageVersion
    $sourceBuildId = ''
  } else {
  # 上一次留下的 .old 可能才是唯一完整的一份（上次在 Move 之后崩溃），
  # 删之前必须先确认当前目录自身是好的。
  if (Test-Path -LiteralPath $oldDir) {
    $oldHasScripts = Test-Path -LiteralPath (Join-Path $oldDir 'scripts\daemon.js')
    $curHasScripts = Test-Path -LiteralPath (Join-Path $AppDir 'scripts\daemon.js')
    if ($oldHasScripts -and -not $curHasScripts) {
      $keepDir = "$AppDir.old-" + (Get-Date -Format 'yyyyMMddHHmmss')
      Move-Item -LiteralPath $oldDir -Destination $keepDir -Force -ErrorAction Stop
      Write-ApplyLog "保留上一次更新的完整备份 $keepDir"
    } else {
      Remove-Item -LiteralPath $oldDir -Recurse -Force -ErrorAction SilentlyContinue
    }
  }
  if (Test-Path -LiteralPath $AppDir) {
    # 客户端刚退出时文件句柄可能还没释放：Move 用重试，而不是一次失败就放弃。
    $moved = $false
    for ($i = 0; $i -lt 20; $i++) {
      try {
        Move-Item -LiteralPath $AppDir -Destination $oldDir -Force -ErrorAction Stop
        $moved = $true
        break
      } catch {
        Start-Sleep -Milliseconds 500
      }
    }
    if (-not $moved) { throw "无法移动安装目录（可能仍被进程占用）: $AppDir" }
    $backupMade = $true
  }
  Write-ApplyLog "STAGE backup attempt=$AttemptId"

  New-Item -ItemType Directory -Force -Path $tmpDir | Out-Null
  Expand-Archive -LiteralPath $SrcPackage -DestinationPath $tmpDir -Force
  Write-ApplyLog "STAGE extract attempt=$AttemptId"
  $srcRoot = $tmpDir
  if (-not (Test-Path (Join-Path $tmpDir 'scripts\daemon.js'))) {
    $hit = Get-ChildItem -LiteralPath $tmpDir -Recurse -Filter 'daemon.js' -File | Select-Object -First 1
    if ($hit) { $srcRoot = Split-Path $hit.FullName -Parent | Split-Path -Parent }
  }
  foreach ($required in @('scripts\daemon.js', 'scripts\launcher.cmd', 'scripts\win-launcher.js')) {
    if (-not (Test-Path (Join-Path $srcRoot $required) -PathType Leaf)) { throw "更新包缺少 $required" }
  }
  $sourceDaemonText = Get-Content -LiteralPath (Join-Path $srcRoot 'scripts\daemon.js') -Raw
  $sourceDaemonMatch = [regex]::Match($sourceDaemonText, "const DAEMON_VERSION = '([^']+)'")
  $sourceDaemonVersion = if ($sourceDaemonMatch.Success) { $sourceDaemonMatch.Groups[1].Value } else { '' }
  $sourceBuildMatch = [regex]::Match($sourceDaemonText, "const DAEMON_BUILD_ID = '([^']+)'")
  $sourceBuildId = if ($sourceBuildMatch.Success) { $sourceBuildMatch.Groups[1].Value } else { '' }
  $packageName = [IO.Path]::GetFileNameWithoutExtension($SrcPackage)
  $packageVersionMatch = [regex]::Match($packageName, '([0-9]+\.[0-9]+\.[0-9]+(?:\.[0-9]+)?)')
  $packageVersion = if ($packageVersionMatch.Success) { $packageVersionMatch.Groups[1].Value } else { '' }
  Write-ApplyLog "artifact inspect package=$packageName packageVersion=$packageVersion daemonVersion=$sourceDaemonVersion"
  if ([string]::IsNullOrWhiteSpace($sourceDaemonVersion)) { throw '更新包 daemon.js 缺少 DAEMON_VERSION' }
  if ([string]::IsNullOrWhiteSpace($sourceBuildId)) { throw '更新包 daemon.js 缺少 DAEMON_BUILD_ID' }
  if (-not [string]::IsNullOrWhiteSpace($packageVersion) -and $sourceDaemonVersion -ne $packageVersion) {
    throw "更新包内部 daemon 版本 $sourceDaemonVersion 与文件目标版本 $packageVersion 不一致"
  }

  New-Item -ItemType Directory -Force -Path $AppDir | Out-Null
  # 绝对不用 /MIR：镜像会删掉「包内没有」的文件——用户的 .git 仓库、.workbuddy
  # 记忆目录、docs、自己下载的安装包全都属于这一类，一次便携更新就会全没了。
  # /E 只覆盖包内文件，目录里的其它内容原样保留。
  Write-ApplyLog "STAGE copy attempt=$AttemptId"
  & robocopy $srcRoot $AppDir /E /NFL /NDL /NJH /NJS /NP | Out-Null
  $rc = $LASTEXITCODE
  Write-ApplyLog "robocopy code=$rc"
  if ($rc -ge 8) { throw "robocopy 复制失败 (code=$rc)" }
  }

  $launcher = Join-Path $AppDir 'scripts\launcher.cmd'
  $launcherVbs = Join-Path $AppDir 'scripts\launcher-hidden.vbs'
  Write-ApplyLog "STAGE restart attempt=$AttemptId"
  if (Test-Path -LiteralPath $launcherVbs) {
    $started = Start-Process -FilePath (Join-Path $env:WINDIR 'System32\wscript.exe') -ArgumentList ('//nologo "' + $launcherVbs + '"') -WorkingDirectory (Split-Path $launcher) -PassThru -ErrorAction Stop
  } else {
    $started = Start-Process -FilePath $launcher -WorkingDirectory (Split-Path $launcher) -PassThru -ErrorAction Stop
  }
  Write-ApplyLog "已启动新版 launcher pid=$($started.Id)，等待 daemon"
  Write-ApplyLog "STAGE verify attempt=$AttemptId"
  $ready = $false
  $readyPort = [int]$Port
  $lastProbeError = ''
  # 与 scripts/ui-port.js 保持一致：端口不足时 daemon 切换到 1xxxx/2xxxx/3xxxx，
  # 不是 Port+1。探测列表还包含当前端口与持久化端口，避免误判成功更新为失败。
  $profilePorts = @{
    'workbuddy-cn' = @(47832, 17832, 27832, 37832)
    'workbuddy-ai' = @(47833, 17833, 27833, 37833)
    'codebuddy-cn' = @(47834, 17834, 27834, 37834)
    'codebuddy-intl' = @(47835, 17835, 27835, 37835)
  }
  $candidatePorts = @([int]$Port) + @($profilePorts[$Profile])
  $uiPortStatePath = Join-Path $DataDir 'ui-port.json'
  if (Test-Path -LiteralPath $uiPortStatePath -PathType Leaf) {
    try {
      $uiPortState = Get-Content -LiteralPath $uiPortStatePath -Raw | ConvertFrom-Json
      if ($uiPortState.profileId -eq $Profile -and [int]$uiPortState.port -ge 1024 -and [int]$uiPortState.port -le 65535) {
        $candidatePorts = @([int]$uiPortState.port) + $candidatePorts
      }
    } catch {
      Write-ApplyLog "ui-port.json 无法解析，使用默认候选端口: $($_.Exception.Message)"
    }
  }
  $candidatePorts = @($candidatePorts | Sort-Object -Unique)
  for ($i = 0; $i -lt 60; $i++) {
    foreach ($probePort in $candidatePorts) {
      try {
        $status = Invoke-RestMethod -Uri ("http://127.0.0.1:{0}/api/status" -f $probePort) -Method Get -TimeoutSec 2
        [void](Assert-DaemonStatusIdentity `
          -Status $status `
          -Port ([int]$probePort) `
          -ExpectedProfile $Profile `
          -ExpectedVersion $sourceDaemonVersion `
          -ExpectedDaemonScript (Join-Path $AppDir 'scripts\daemon.js') `
          -ExpectedBuildId $sourceBuildId)
        if ($status.version) {
          $ready = $true
          $readyPort = [int]$probePort
          Write-ApplyLog "新版 daemon 已就绪 version=$($status.version) port=$readyPort"
          break
        }
      } catch {
        $lastProbeError = $_.Exception.Message
      }
    }
    if ($ready) { break }
    Start-Sleep -Seconds 1
  }
  if (-not $ready) { throw "新版 daemon 在 60 秒内未就绪（最后错误：$lastProbeError）" }
  $runningVersion = [string]$status.version
  Write-ApplyLog "running daemon version=$runningVersion expected=$sourceDaemonVersion"
  if ($runningVersion -ne $sourceDaemonVersion) {
    throw "新版 daemon 实际版本 $runningVersion 与包内 daemon 版本 $sourceDaemonVersion 不一致"
  }

  # 成功后不删备份：这是用户回退到上一版本的唯一副本。改成带时间戳的名字，
  # 只保留最近一份，避免占空间。
  if (Test-Path -LiteralPath $oldDir) {
    $bakDir = "$AppDir.old-" + (Get-Date -Format 'yyyyMMddHHmmss')
    try {
      Move-Item -LiteralPath $oldDir -Destination $bakDir -Force -ErrorAction Stop
      Write-ApplyLog "已保留上一版本备份 $bakDir"
      Get-ChildItem -LiteralPath (Split-Path $AppDir -Parent) -Directory -Filter ((Split-Path $AppDir -Leaf) + '.old-*') -ErrorAction SilentlyContinue |
        Sort-Object LastWriteTime -Descending | Select-Object -Skip 1 | ForEach-Object {
          try { Remove-Item -LiteralPath $_.FullName -Recurse -Force -ErrorAction SilentlyContinue } catch {}
        }
    } catch {
      Write-ApplyLog "备份改名失败（保留 $oldDir）: $($_.Exception.Message)"
    }
  }
  Write-ApplyLog "done attempt=$AttemptId"
  Stop-ApplyTranscript
  exit 0
} catch {
  Write-ApplyLog "FAILED attempt=$AttemptId error=$($_.Exception.Message)"
  if ($backupMade) {
    Rollback-App -OldDir $oldDir -TargetDir $AppDir
  } else {
    # 没有备份也要尽力把客户端拉回来，不能停在「客户端被杀了、什么都没启动」。
    try {
      $fallbackLauncher = Join-Path $AppDir 'scripts\launcher.cmd'
      $fallbackVbs = Join-Path $AppDir 'scripts\launcher-hidden.vbs'
      if (Test-Path -LiteralPath $fallbackVbs) {
        Start-Process -FilePath (Join-Path $env:WINDIR 'System32\wscript.exe') -ArgumentList ('//nologo "' + $fallbackVbs + '"') -ErrorAction SilentlyContinue | Out-Null
      } elseif (Test-Path -LiteralPath $fallbackLauncher) {
        Start-Process -FilePath $fallbackLauncher -WorkingDirectory (Split-Path $fallbackLauncher) -ErrorAction SilentlyContinue | Out-Null
      }
    } catch {}
  }
  Stop-ApplyTranscript
  exit 1
} finally {
  # 临时解包目录不论走到哪一步都要清掉（进程被外部结束时 finally 不执行，
  # daemon 侧还有 removeStaleUpdatePartials 兜底）。
  try { if (Test-Path -LiteralPath $tmpDir) { Remove-Item -LiteralPath $tmpDir -Recurse -Force -ErrorAction SilentlyContinue } } catch {}
  if ($lifecycleValidated) {
    try { Remove-Item -LiteralPath (Join-Path $LogDir 'pending.json') -Force -ErrorAction SilentlyContinue } catch {}
  }
}
