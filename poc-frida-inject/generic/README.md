# WorkDaddy-Frida（单文件通用版 PoC · 路线 2）

支持 **Windows / macOS / Linux**。打包方式与之前一致：Go 单文件可执行程序内嵌 `app.zip`（内含当前平台的 Node + frida 原生模块 + `lib` 脚本），首次运行解包后直接运行，无需安装依赖。

解包位置：
- **Windows** 默认不写入 C 盘：`--runtime-dir` / `WORKDADDY_FRIDA_RUNTIME_DIR` 优先；其次 exe 同目录非 C 盘的 `WorkDaddyFridaRuntime\app-<hash>\`；再次自动扫描 D:～Z: 第一个可写盘符；找不到非 C 盘可写目录时报错退出，不会回落到 `%LOCALAPPDATA%`。
- **macOS / Linux**：`--runtime-dir` / `WORKDADDY_FRIDA_RUNTIME_DIR` 优先；其次可执行文件同目录 `WorkDaddyFridaRuntime/app-<hash>/`；目录不可写时回落到 macOS `~/Library/Application Support/WorkDaddyFridaRuntime/app-<hash>/`、Linux `~/.cache/WorkDaddyFridaRuntime/app-<hash>/`。

默认模式（路线 2）运行后自动完成：

1. 检测 WorkDaddy v5.2.0.21：
   - Windows：未启动则拉起 `WorkDaddyLauncher.exe`，等 WorkBuddy 主进程 + daemon 端口就绪。
   - macOS / Linux：按需启动 WorkDaddy daemon（`scripts/daemon.js`）和 WorkBuddy（macOS `/Applications/WorkBuddy.app`，Linux `/opt/WorkBuddy/workbuddy` 等），等 WorkBuddy 主进程 + daemon 端口就绪。
2. 在 `127.0.0.1:9222` 启动本地假 CDP 端点（`/json/version`、`/json/list`、`/devtools/page/<id>`），通过 frida-electron-bridge 接管 WorkBuddy 主进程（构建时应用 `generic/patch-frida-bridge.mjs` 补丁：优先命中 V8 `Function::Call` 有效 context 并校验主事件循环，失败仍自动重试），把 CDP 命令代理到 `webContents.debugger`。
3. WorkDaddy daemon 每 5 秒探测一次 CDP，自动连上 9222 后由 daemon 自己完成面板注入与全部 CDP 功能（主题同步、自动化等）。控制台会滚动显示 daemon 日志里的连接与注入确认。

> **后台运行**：Windows / macOS / Linux 的 Start 脚本默认把 CDP 桥以**后台脱离进程**方式启动（`--background` / `-d`），窗口里只显示注入日志；看到 `✅ 注入成功，服务已在后台运行` 后即可关闭窗口，后台服务不受影响。停止请运行对应的 `Stop-WorkDaddy-Frida` 脚本（会结束后台桥与假 CDP 进程、释放 9222，并停止 daemon/watchdog）。如需调试前台模式，传 `--foreground`（旧行为：关闭窗口即停止桥）。
>
> 后台日志：Windows `%APPDATA%\WorkDaddy\workdaddy-frida.log`；macOS `~/Library/Application Support/WorkDaddy/workdaddy-frida.log`；Linux `~/.config/WorkDaddy/workdaddy-frida.log`。

## 使用

- **GitHub Actions 构建产物**：工作流完成后会自动发布到 GitHub Release（tag 为 `frida-v<版本>`，例如 `frida-v5.2.0.21`），可直接在 Releases 页面下载对应的 `WorkDaddy-Frida-<平台>-<架构>.zip`（例如 `WorkDaddy-Frida-windows-x64.zip`）；Actions 运行页也保留 14 天的 artifact。解压后直接运行根目录的 `Start-WorkDaddy-Frida` 脚本即可。压缩包已内置由当前分支源码现场构建的 `workdaddy-cn-5.2.0.21/` 运行时（含本分支修复），无需再单独下载 WorkDaddy 5.2.0.21 便携包。macOS x64/arm64 产物在 `ubuntu-latest` 上交叉构建（下载官方 darwin Node 与 Frida prebuild、Go 交叉编译，并按 `profiles.js` 的运行时清单平铺组装 `scripts/`），不依赖 GitHub 托管 macOS runner；包内为平铺结构，不含 `WorkDaddy.app` 壳，Frida 流程直接运行 `scripts/daemon.js`。
- **Windows**：双击 `Start-WorkDaddy-Frida.cmd`（默认后台运行，注入成功后可关闭窗口）；停止双击 `Stop-WorkDaddy-Frida.cmd`。
- **macOS / Linux**：运行解压目录下的 `Start-WorkDaddy-Frida.sh`（macOS 也可双击 `Start-WorkDaddy-Frida.command`，同样默认后台运行）；停止运行 `Stop-WorkDaddy-Frida.sh`（或双击 `Stop-WorkDaddy-Frida.command`）。
- 停止脚本会结束本项目的 `WorkDaddy-Frida` 与假 CDP 代理（释放 9222），并停止 daemon/watchdog；WorkBuddy 本身保持运行。
- 如果后台服务已在运行（`/json/list` 就绪），再次运行 Start 会提示无需重复启动；如需重启先 Stop 再 Start。
- **工作目录与查找范围**：
  - Windows 仅使用项目内 `poc-frida-inject\workdaddy-cn-5.2.0.21\` 及相对路径，不扫描系统其它 WorkDaddy 安装。
  - macOS / Linux 优先使用 `--workdaddy` / 项目内目录，也支持已安装的 WorkDaddy：macOS `/Applications/WorkDaddy.app/Contents/Resources`、`~/Applications/...`，Linux `/opt/workdaddy`、`/usr/lib/workdaddy`、`~/.local/share/WorkDaddy` 等（要求 v5.2.0.21）。
- 可选参数：
  - `--port 9222` 指定假 CDP 端口（默认 9222）
  - `--foreground` 前台调试模式（关闭窗口即停止 CDP 桥；Start 脚本默认后台运行）
  - `--workdaddy <目录>` 或环境变量 `WBS_WORKDADDY_DIR` 显式指定其它 5.2.0.21 目录（覆盖默认）
  - `--runtime-dir <目录>` 指定解压目录
  - `--inject-only` 旧模式：不常驻，只做一次性的直连注入并退出（即之前的打包行为，使用 `lib/inject.mjs`）
- 环境变量：`WORKBUDDY_APP`（macOS 指定 `WorkBuddy.app` 路径）、`WORKBUDDY_BIN` / `WBSWITCH_WORKBUDDY_BIN`（Linux 指定 WorkBuddy 可执行文件）、`CDP_PROXY_DEBUG=1`（输出每条 CDP 命令/事件）。
- 日志：Windows 控制台直接输出；macOS / Linux daemon 日志位于 `~/Library/Application Support/WorkDaddy/daemon.log` 或 `~/.config/WorkDaddy/daemon.log`。

## 适用边界与已知限制

- 支持 Windows x64、macOS（arm64/x64）、Linux（x64/arm64）；**Windows 已实测**，macOS/Linux 已补齐进程发现、路径、启动/停止脚本和构建脚本，但需要在对应系统上实际验证（尤其 Frida 附加权限：macOS 需允许调试/签名权限，Linux 需考虑 `ptrace_scope`/AppArmor）。
- WorkDaddy 必须为 **v5.2.0.21**（校验 `scripts/daemon.js` 的 `DAEMON_VERSION`）。
- WorkBuddy 实测 **5.14.2 / Electron 37.10.3**（Windows）；其它平台需确认对应 WorkBuddy 版本与主进程路径。
- payload 含当前用户的 daemon API token，只在运行时由 daemon 在内存中生成，不写入可执行文件、不外传。
- frida-electron-bridge 接管 isolate 已通过 `generic/patch-frida-bridge.mjs` 优化（只 hook V8 `Function::Call`、恢复事件循环唤醒、校验主进程默认 loop）；本机 Windows + WorkBuddy 5.14.2 / Electron 37.10.3 实测 10/10 成功、约 0.25 秒完成接管；失败仍会自动重试，期间 WorkBuddy 一般不受影响。
- 假 CDP 只代理主窗口页面级命令；浏览器级 `Target.createTarget` 未实现（仅自定义头像截图兜底会用到，daemon 已按失败兜底）。
- 杀毒/EDR 可能拦截 Frida attach；仅作为 5.2.0.21 + WorkBuddy 5.14.2 的本地 PoC，注意第三方客户端服务条款风险，不建议公开分发。

## 源码与重建

```
generic/
  proxy-main.mjs            # 入口（路线 2）：启动 WorkDaddy → 常驻假 CDP 代理
  agent_runtime.mjs         # 旧模式直连注入 agent 源码
  lib/inject.mjs            # 旧模式注入主流程（--inject-only）
  go/main.go                # Go 单文件启动器（跨平台选择解包目录，Windows/Unix 分支）
  go/console_windows.go     # Windows 控制台 UTF-8
  go/console_unix.go        # macOS/Linux 空实现
  go/go.mod
  build-exe.ps1             # Windows：stage → go\app.zip → dist\WorkDaddy-Frida.exe
  build-exe.sh              # macOS/Linux：stage → go\app.zip → dist/WorkDaddy-Frida
  dist/WorkDaddy-Frida(.exe)# 当前平台产物
../cdp-proxy/
  platform.mjs              # 跨平台公共层：数据目录、进程发现、启动/停止端口占用处理
  cdp-server.mjs            # 假 CDP HTTP/WS 服务（可独立 CLI 运行，也被 proxy-main.mjs 复用）
  agent_cdp.mjs             # frida agent：webContents.debugger 代理 + 事件回传
  verify.mjs                # 端到端探测脚本
```

> `generic/lib/agent_runtime.bundle.js` 与 `cdp-proxy/agent_cdp.bundle.js` 是 frida-compile 编译产物，不入库（且带 `📦` 头会让仓库的 `node --check` 报错）；构建脚本会在打包前自动从对应 `.mjs` 重新编译。

重建：
- Windows：`powershell -ExecutionPolicy Bypass -File generic\build-exe.ps1`（默认使用项目内 `..\workdaddy-cn-5.2.0.21\scripts\runtime\node\node.exe`，可用 `-NodeExe` 覆盖）。
- macOS / Linux：先在 `poc-frida-inject/` 执行 `npm ci`，再执行 `bash generic/build-exe.sh`（使用系统 Node 作为内置运行时，需要 Go 工具链）。
