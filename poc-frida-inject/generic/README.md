# WorkDaddy-Frida.exe（单文件通用版 PoC · 路线 2）

打包方式与之前一致：Go 单文件 exe 内嵌 `app.zip`（内含 Node 22 + frida 原生模块 + `lib` 脚本），首次运行解包后直接运行，无需安装依赖。

解包位置**默认不再写入 C 盘**，按以下顺序自动选择：
1. `--runtime-dir <目录>` 或环境变量 `WORKDADDY_FRIDA_RUNTIME_DIR`（显式指定时优先）；
2. exe 所在盘符不是 C 盘时：exe 同目录下的 `WorkDaddyFridaRuntime\app-<hash>\`（例如 exe 在 `E:\...\dist\`，就解压到 `E:\...\dist\WorkDaddyFridaRuntime\`）；
3. exe 在 C 盘时：自动扫描 D:～Z: 第一个可写盘符，解压到 `<盘符>:\WorkDaddyFridaRuntime\`；
4. 找不到非 C 盘可写目录时报错退出，提示用 `--runtime-dir` 指定，不会再回落到 `%LOCALAPPDATA%`。

默认模式（路线 2）双击运行后自动完成：

1. 检测 WorkDaddy v5.2.0.21；未启动则拉起 `WorkDaddyLauncher.exe`，等 WorkBuddy 主进程 + daemon 端口就绪。
2. 在 `127.0.0.1:9222` 启动本地假 CDP 端点（`/json/version`、`/json/list`、`/devtools/page/<id>`），通过 frida-electron-bridge 接管 WorkBuddy 主进程（概率成功，失败自动重试），把 CDP 命令代理到 `webContents.debugger`。
3. WorkDaddy daemon 每 5 秒探测一次 CDP，自动连上 9222 后由 daemon 自己完成面板注入与全部 CDP 功能（主题同步、自动化等）。控制台会滚动显示 daemon 日志里的连接与注入确认。

> **注意**：路线 2 的 exe 是常驻进程，窗口需要保持开启；关闭窗口（或 Ctrl+C）即停止 CDP 桥，daemon 会回到 `CDP 未连接`。

## 使用

- 直接双击 `poc-frida-inject\Start-WorkDaddy-Frida.cmd`（或 `generic\dist\WorkDaddy-Frida.exe`）。
- 停止：双击 `poc-frida-inject\Stop-WorkDaddy-Frida.cmd`，会结束本项目 `WorkDaddy-Frida.exe` 与假 CDP 代理（释放 9222），并调用项目内 `WorkDaddyLauncher.exe --stop-lifecycle` 停止 daemon/watchdog；WorkBuddy 本身保持运行。
- **项目内自包含**：WorkDaddy v5.2.0.21 便携版存放在 `poc-frida-inject\workdaddy-cn-5.2.0.21\`（来自 `WorkDaddy-CN-Portable-5.2.0.21.zip` 解压）。启动脚本会自动把 `--workdaddy <该目录>` 传给 exe；exe 只在该项目目录及相对路径内查找 WorkDaddy，不会扫描/调用机器上其它位置的 WorkDaddy 安装。
- 可选参数：
  - `--port 9222` 指定假 CDP 端口（默认 9222）
  - `--workdaddy "D:\path\to\WorkDaddy"` 或环境变量 `WBS_WORKDADDY_DIR` 显式指定其它 5.2.0.21 目录（覆盖项目内默认）
  - `--runtime-dir "E:\some\dir"` 指定解压目录（默认按上面的规则放在非 C 盘，不占用 C 盘空间）
  - `--inject-only` 旧模式：不常驻，只做一次性的直连注入并退出（即之前的打包行为，使用 `lib\inject.mjs`）
- 日志：控制台直接输出；排障时可设环境变量 `CDP_PROXY_DEBUG=1` 查看每条 CDP 命令/事件。

## 适用边界与已知限制

- 仅 Windows x64；WorkDaddy 必须为 **v5.2.0.21**（校验 `scripts/daemon.js` 的 `DAEMON_VERSION`）。
- WorkBuddy 实测 **5.14.2 / Electron 37.10.3**；升级 Electron 后私有 ABI 符号可能变化，需要重新验证。
- payload 含当前用户的 daemon API token，只在运行时由 daemon 在内存中生成，不写入 exe、不外传。
- frida-electron-bridge 接管 isolate 是概率性的（约 1/10~1/30，实测几十秒内成功）；失败自动重试，期间 WorkBuddy 一般不受影响。
- 假 CDP 只代理主窗口页面级命令；浏览器级 `Target.createTarget` 未实现（仅自定义头像截图兜底会用到，daemon 已按失败兜底）。
- 杀毒/EDR 可能拦截 Frida attach；仅作为 5.2.0.21 + WorkBuddy 5.14.2 的本地 PoC，注意第三方客户端服务条款风险，不建议公开分发。

## 源码与重建

```
generic/
  proxy-main.mjs            # 单文件 exe 默认入口（路线 2）：启动 WorkDaddy → 常驻假 CDP 代理
  agent_runtime.mjs         # 旧模式直连注入 agent 源码
  lib/inject.mjs            # 旧模式注入主流程（--inject-only）
  go/main.go                # Go 单文件启动器：内嵌 app.zip，解压后调 node 运行 lib\proxy-main.mjs（或 --inject-only 时的 inject.mjs）
  go/go.mod
  build-exe.ps1             # 一键组装 stage → go\app.zip → dist\WorkDaddy-Frida.exe
  dist/WorkDaddy-Frida.exe  # 产物（约 95 MB，含 ws 与假 CDP 服务）
../cdp-proxy/
  cdp-server.mjs            # 假 CDP HTTP/WS 服务（可独立 CLI 运行，也被 proxy-main.mjs 复用）
  agent_cdp.mjs             # frida agent：webContents.debugger 代理 + 事件回传
  verify.mjs                # 端到端探测脚本
```

> `generic/lib/agent_runtime.bundle.js` 与 `cdp-proxy/agent_cdp.bundle.js` 是 frida-compile 编译产物，不入库（且带 `📦` 头会让仓库的 `node --check` 报错）；`build-exe.ps1` 会在打包前自动从对应 `.mjs` 重新编译。

重建：`powershell -ExecutionPolicy Bypass -File generic\build-exe.ps1`（需要 Go 工具链和 `npm install`；默认使用项目内 `..\workdaddy-cn-5.2.0.21\scripts\runtime\node\node.exe`，可用参数 `-NodeExe` 覆盖）。
