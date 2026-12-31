# WorkDaddy v5.2.0.21 + WorkBuddy 5.14.2 注入方案（frida-electron-bridge PoC）

> 结论：WorkBuddy 5.14.2 虽然进程命令行还带 `--remote-debugging-port=9222`，但 9222 实际不监听，v5.2.0.21 daemon 的 CDP `Runtime.evaluate` 注入走不通。改用 **frida-electron-bridge** 从进程内拿到调试会话，对渲染页执行 `Runtime.evaluate`，把 v5.2.0.21 原本的注入脚本打进去，**实测可用**；但成功率概率性、强依赖 Electron 版本，仅作 PoC 参考，不适合作为长期方案。

## 环境

- Windows 11（本机实测）
- WorkDaddy v5.2.0.21（安装目录换回 5.2.0.21，daemon 监听 `127.0.0.1:47832`）
- WorkBuddy 5.14.2（Electron 37.10.3-47 / Chrome 138.0.7204.251 / Node 22.21.1）
- Node.js + `frida`、`frida-compile`、`frida-electron-bridge`

## 原理

1. **启动 v5.2.0.21 服务端**：`WorkDaddyLauncher.exe` 拉起 5.2.0.21 daemon（`47832`，数据目录 `%APPDATA%\WorkDaddy`，含 `.api-token`、`ui-port.json`），并启动 WorkBuddy。
2. **重建 v5.2.0.21 注入 payload**：按 5.2.0.21 `daemon.js` 的 `buildInjectScript()` 复刻，读取 `scripts/` 下的 `markdown-preview.js`、`toast-runtime.js`、`workbuddy-compat.js`、`daddy-ui.css`、`inject.js`、`automation-picker.js`、图标资源等，注入 `PROFILE`、`ACTUAL_PORT`、`API_TOKEN`、`DAEMON_VERSION`、`HOST`、诊断开关、`programIconPreviewDataUrl()`，并替换 15 处 `__WBS_*__` 占位符；`injectionTargetConfig.installRoot` 指向实际 WorkBuddy 版本目录（`...\WorkBuddy\versions\5.14.2`），`allowedOrigins` 为 `workbuddy.cn` 相关域名。产物约 3.3 MB。
3. **frida attach + 打包 agent**：`frida.attach(WorkBuddy 主进程 PID)` → 加载 `frida-compile` 打包的 agent（payload 需内嵌进源码：frida 脚本里 `fs.readFileSync` 会在目标进程里执行，读不到本地文件）。`frida-electron-bridge` 通过 N-API 模块注册拿到 `napi_env`，再拿到 V8 isolate/context，暴露 `Debugger.list() / attach(pageId) / evaluate()`（等价于 CDP）。
4. **执行注入**：对 `type === "window"` 的页面执行
   ```js
   (function(){ try { <payload>; return JSON.stringify({ ok: true }); } catch (e) { return JSON.stringify({ ok: false, err: String(e && e.stack || e) }); } })()
   ```
   即完成面板挂载。

## 实测结果（WorkBuddy 5.14.2 / Electron 37.10.3）

| 检查项 | 实际值 |
|---|---|
| `Runtime.evaluate` 返回 | `{"ok":true}`，耗时约 240–300 ms |
| `window.__wbsWidget` | `true`，页面内 124 个 `wbs-*` 节点 |
| `#wbs-title` / `#wbs-version-line` | `WorkDaddyv5.2.0.21` / `v5.2.0.21` |
| 悬浮机器人按钮 `#wbs-fab` | 已渲染：视口右下角 `position:fixed`，约 41×32 |
| 面板读到的 daemon 数据 | `#wbs-acct-count = 2`，`#wbs-acct-total = 7,147.65` |

说明面板 → daemon（47832）HTTP 链路正常，不只是挂了空壳 DOM。但 5.2.0.21 daemon 日志仍会周期性出现 `[theme] API 应用失败: CDP 未连接`——所有需要 CDP 回写宿主的功能（主题同步等）依然失效。

## 局限 / 注意

- **bridge 接管 isolate 是概率性的**：成功约 1/10～1/30 次；失败时在 `frida-electron-bridge/dist/api.js` 报 `access violation`，进程不崩，重试即可。成功时 `napi_module_register` 收到真实 V8 指针（context 形如 `0x43b4...`），失败时是 Frida 堆/野地址；怀疑与 `uv_run` hook 时机下 V8 HandleScope 状态有关，根因未完全定位。
- **改过依赖源码**：PoC 中 `node_modules/frida-electron-bridge/dist/api.js` 做了三点调整：只 hook `uv_run`、禁用 wake、加 `send({dbg:'register'})` 日志；重装依赖可还原。
- **版本强绑定**：依赖 Electron/V8 私有 ABI 符号和 napi 注册回调结构，WorkBuddy 升级 Electron 后可能失效；只在 Windows 实测。
- **架构不兼容**：5.2.0.22 起 master 已改为独立应用 + `/panel` 票据鉴权，删除了 `injectWidget` / `cdpSend` / `renderer-api-bridge` 等；本方案只针对 `v5.2.0.21` 旧代码，不能直接合入新版。

## PoC 文件（`poc-frida-inject/`）

| 文件 | 作用 |
|---|---|
| `build_payload.mjs` | 从 5.2.0.21 安装目录 `scripts/` 与 `%APPDATA%\WorkDaddy` 生成 `payload/inject-workbuddy-cn-5.2.0.21.js`（占位符全部替换） |
| `agent_inject_gen.mjs` → `agent_inject.bundle.js` | 内嵌 payload 的注入 agent（`npx frida-compile agent_inject_gen.mjs -o agent_inject.bundle.js`） |
| `run_agent.mjs` / `run_inject_once.mjs` | `node run_agent.mjs <PID> agent_inject.bundle.js`，attach 并加载 agent；`run_inject_once.mjs` 单次注入并按结果返回退出码 |
| `agent_verify.mjs` / `run_once.mjs` | 注入后读取 DOM 校验挂载状态 |
| `Start-WorkDaddy-Frida.ps1` / `.cmd` | Windows 一键启动（默认后台运行并显示注入日志，成功后窗口可关闭；`--foreground` 为前台调试） |
| `Stop-WorkDaddy-Frida.ps1` / `.cmd` | Windows 一键停止假 CDP 桥（含后台进程，释放 9222）及项目内 WorkDaddy daemon/watchdog（WorkBuddy 保持运行） |
| `Start-WorkDaddy-Frida.sh` / `.command` | macOS / Linux 一键启动（`.command` 供 macOS 双击） |
| `Stop-WorkDaddy-Frida.sh` / `.command` | macOS / Linux 一键停止假 CDP 桥及 WorkDaddy daemon/watchdog |
| `generic/build-exe.sh` | macOS / Linux 构建单文件 `dist/WorkDaddy-Frida`（Go + 内置 Node/frida 绑定） |
| `cdp-proxy/platform.mjs` | 跨平台公共层：数据目录、进程/端口发现、启动 WorkDaddy/WorkBuddy |

## 复现步骤

1. 安装并启动 WorkDaddy v5.2.0.21（daemon 47832 起来，WorkBuddy 主进程启动）。
2. 在 `poc-frida-inject/` 执行：
   ```powershell
   npm install frida frida-compile frida-electron-bridge
   node build_payload.mjs                       # 生成 payload
   npx frida-compile agent_inject_gen.mjs -o agent_inject.bundle.js
   $p = (Get-Process WorkBuddy-app | Where-Object { $_.CommandLine -notmatch '--type=' }).Id
   node run_agent.mjs $p agent_inject.bundle.js  # 失败就重复，直到 ok:true
   node run_once.mjs $p agent_verify.bundle.js   # 校验 DOM
   ```
   或直接双击 `Start-WorkDaddy-Frida.cmd`（等价于：启动 → 循环重试注入 → 校验）。

## 总结

官方收紧 CDP 后，从进程内用 Frida 接管调试会话仍能完成旧的 v5.2.0.21 注入，但路径脆弱、维护成本高，长期方向仍以新版独立应用为准。
