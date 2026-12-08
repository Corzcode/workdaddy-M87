# WorkDaddy-M87（社区维护分支）

WorkBuddy / CodeBuddy 桌面端增强助手修复更新分支，一套运行时构建 **WorkDaddy**、**WorkDaddy AI**、**CodeDaddy CN**、**CodeDaddy** 四个产品：多账号独立备份与账号池互通、点切即用；免打扰模式让 AI 无人值守跑长任务；跨账号会话迁移、异常中断自动续接；暂存/快捷提示词；毛玻璃主题与更多实用功能，账号与配置全部留在本机。本机回环 CDP 注入。

本仓库基于本机安装版 **1.2.23** 的完整源码重建，用于在原作者停止维护后继续修复与安全维护。

- 项目仓库：https://github.com/M87shaonv/workdaddy-M87
- 上游状态：原上游仓库已不可用，本仓库为独立维护分支。
- 当前版本：`5.2.0.7`（`DAEMON_BUILD_ID = release-5.2.0.7-codedaddy-parity-and-update-recovery`）
- 产品矩阵（`scripts/profiles.js` 的 `BUILD_PRODUCTS`，四项固定）：`workbuddy-cn` → WorkDaddy、`workbuddy-ai` → WorkDaddy AI、`codebuddy-cn` → CodeDaddy CN、`codebuddy-intl` → CodeDaddy
- 源码目录：`scripts/`（纯 Node.js / 浏览器 JavaScript，无构建期打包）
- 平台：Windows 10/11（当前维护重点）；macOS / Linux 脚本保留

## 本分支已做修复与更新

### 新功能

- 一套运行时四个产品：同一份 `scripts/` 构建 WorkDaddy / WorkDaddy AI / CodeDaddy CN / CodeDaddy，共用 8 个面板能力。宿主机差异集中登记在 `CAPABILITY_MATRIX` 并注明原因，不再各维护一套代码
- 账号池互通：账号页可从其他三个产品导入已登录账号，只读扫描 `accounts/<uid>.info`，按字节复制、已存在不覆盖。导入后立即以本产品身份刷新一次凭据，完成续期并当场验证；服务端允许多份凭据并存，不会把源产品踢下线。支持一键全量导入，只处理本产品没有的账号，上限 50 个，单个失败不中断
- 低负载模式：手动开启后停用毛玻璃、注入层动画与视频壁纸解码，并降低后台轮询频率，保留宿主动画与 5 秒心跳；设置跨窗口共享，开关即时生效、删属性即还原
- 面板性能：侧边栏分组接口 15 秒缓存，写操作立即失效；页面用 FNV 指纹跳过无变化的侧边栏重建；页面隐藏时暂停轮询
- 账号与会话：低于 100 积分时任务完成自动切到积分最高账号；所有账号共用一套会话与工作区，切换只转移归属，固定备份、一键恢复
- 会话工具：跨账号复制/迁移与自动同步、会话 Fork、跨账号全局搜索、置顶同步、导入导出与加密传输
- 客户端全盘发现，支持非系统盘与新电脑；Windows 一键恢复丢失的调试端口
- Windows 自动检查更新，按安装形态匹配包型并校验 SHA-256（源为本仓库 Releases）

### 修复

- CodeDaddy 切号后右上角仍是旧账号：切号只替换了登录态，刷新却只发到 `agentManager.html`，IDE 窗口与 CodeBuddy 扩展宿主从未重载。现在切号后刷新所有 `workbench.html`（与会话同步同一机制，重载会重建扩展宿主与聊天 webview），没有已连接窗口时先补一次扫描再刷新；WorkDaddy 仍走账号快照导航
- CodeDaddy 滚动条与 WorkDaddy 不一致：侧边栏、右侧面板与注入面板统一为 6px 圆角、悬停才显色；VS Code 自绘的 `.monaco-scrollable-element` 滑块同步收窄并改为悬停显色，根网格那条常显的宽灰条单独隐藏（1px 溢出产物）
- 低负载模式开关一点就报 `ReferenceError`：处理函数引用了 `build()` 内的局部变量，状态既不生效也不落盘，改为按 DOM 查询控件与容器；说明文字删掉标题右侧提示小字，四产品统一为「关闭毛玻璃，动画与视频壁纸，后台轮询降低频率」
- CodeDaddy 面板静默缺少整块 UI：共用卡片曾被放进只有 WorkDaddy 会走的能力分支；`pane-parity` 测试现在用真实拼接逻辑分别渲染两类能力，并校验 8 个 Tab 与 pane/builder 成对登记
- CodeDaddy 主题与页面操作不同步：注入面板跟随宿主原生深浅色，页面操作走 IDE CDP 回落，并覆盖所有已挂载窗口
- 新增界面文案冗余：账号导入弹窗去掉机制解释句、按钮括号计数、引号与句末句号，结果只标「已导入 / 需重新登录 / 导入失败」；标签与来源行字号提到 12px，弹窗宽度对齐账号设置弹窗
- 便携包启动器没有图标：`go build main.go` 的文件列表模式会静默忽略同目录 `.syso`，改为目录模式构建并提交 `rsrc.syso`；安装包图标改用 `{#IconFile}` 按产品探测，不再写死导致其余三个产品构建失败
- 挂到 `.wbs-root` 外的浮层背景透明：持久浮层统一带 `data-wbs-panel-overlay`，积分到期分布等弹层不再丢 CSS 变量
- 构建不清场导致「测到的其实是旧包」：全量构建先由 `clean-release.js` 删除 `release/` 旧产物（保留 `.cache/` 工具链），安全校验改为白名单，只允许清理 `release/` 与系统临时目录
- 账号与会话：修复版本化安装导致的账号读取失败与自动登录失效；附件过多的会话不再无法 Fork
- 共享会话池：备份改用一致性快照（`VACUUM INTO`），恢复失败自动回滚并保留现场；去重改为隔离区搬运，消息与附件不再丢失；开关/去重/恢复互斥，冲突返回 `409`，工作区按「项目路径 + 账号」分组
- 客户端发现：修复新电脑或非系统盘安装找不到客户端
- 进程探测：Electron 实体进程 `WorkBuddy-app.exe` / `WorkBuddyAI-app.exe` 此前未纳入探测，`client.running` 恒为 false；状态无法确认时也不再误判为未运行
- 退出收尾：daemon 记录退出意图，watchdog 不再无条件拉起，客户端完全退出后数秒内自动收尾（默认 5 秒宽限，`WORKDADDY_CLIENT_EXIT_STOP_MS` 可调），不再等 2 分钟
- 过期 `watchdog.pid`：提权后读不到进程镜像路径曾被误判为身份不符，现与标准用户一致按进程快照判定
- 更新链路：点「安装新版本」抛 `ReferenceError` 已修；包型按安装形态匹配 `Setup.exe` / `Portable.zip`，版本号支持四段；所有源必须提供可信 SHA-256，缺哈希即停止；单源故障时 GitHub / Gitee 跨源回退，证书错误一并修复
- 更新进度：下载按磁盘字节真实推进，安装按 `apply-update.ps1` 的 `STAGE` 回执显示各步百分比，失败立即提示原因；PowerShell 防休眠进程随 daemon 退出
- 本地 API 认证：重启客户端同样需要本地 token

## 开发与构建

要求 Node.js >= 22（daemon 使用 `--experimental-sqlite`）。

```powershell
node --check scripts/daemon.js
node --check scripts/inject.js
node --check scripts/win-launcher.js

# 构建矩阵 / 测试清单 / PowerShell 语法守卫
node scripts/check-build-matrix.js
node scripts/check-test-inventory.js
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/check-powershell.ps1

# Windows 原生启动器（需要 Go 1.24+）
powershell -File scripts/build-windows-native.ps1

# 四个产品全量构建（需要 Git Bash、Inno Setup 6、Python、Go）
powershell -File scripts/build-win-release.ps1 -Version 5.2.0.7

# 只打一个产品的便携包（不清理 release/，避免删掉其它产品的产物）
WORKDADDY_BUILD_PROFILE=codedaddycn bash scripts/build-win-zip.sh
```

`release/` 是产物目录，不要直接改里面的脚本当作修复；修复必须落在 `scripts/` 再重新构建。全量构建与不指定 profile 的打包会先调用 `scripts/clean-release.js` 清空旧产物（保留 `.cache/` 工具链），单产品 staging 默认不清场，需要时加 `WORKDADDY_CLEAN_RELEASE=1`。清理失败通常是产品仍在运行或残留 `node.exe` 占用目录，完全退出后重试。

新增界面只写是什么、值多少、下一步做什么：不写机制解释和说明性副标题，不用括号补充、引号包裹分类名、省略号、解释性冒号和句末句号，状态靠颜色与字重区分。`scripts/test/build-and-bridge.test.js` 会对新增界面文案做拦截，改完文案必须重新打包才会生效，运行中的旧包不会体现。

运行数据默认位于 `%APPDATA%\WorkDaddy`，账号备份位于其 `accounts/` 子目录；CodeDaddy CN 使用 `%APPDATA%\WorkDaddy\profiles\codebuddy-cn`。这些数据不属于源码，已被 `.gitignore` 排除。

`scripts/node_modules/ws` 是运行时唯一内置依赖（MIT），为保持仓库可直接运行而保留；新增依赖时请同时提交 `package.json` 与锁文件。

测试文件（`scripts/test/*.test.js`）纳入版本控制。每次推送与 PR 都会执行源码语法、版本一致性、构建矩阵、测试清单、PowerShell 解析、全部单元测试和 Go 启动器测试；任一失败都不会构建新包：

```bash
node scripts/check-release-config.js
node scripts/check-build-matrix.js
node scripts/check-test-inventory.js
node --test --test-timeout=120000 scripts/test/*.test.js
```

当前基线：**202 项测试 / 23 个测试文件全绿**。只有 `scripts/test/` 顶层的 `*.test.js` 会被流水线收集，子目录或其它位置的测试视为未覆盖；`check-test-inventory.js` 会直接拦下这类孤岛测试。

推送前可在本地启用同一套门禁，测试不通过会直接中止 `git push`：

```bash
git config core.hooksPath .githooks
```

钩子只需要 Node；检测到 PowerShell 时会额外校验 `.ps1` 语法，涉及打包 staging 的测试需要 Python，缺失时会明确跳过，并在 CI 上完整执行。

### 发布流程

- 推送任意分支或发起 PR：只做校验，不发布；PR 额外构建一个 `workbuddy-cn` 便携包并检查包内文件，验证打包链路。
- 推送到 `master` 时，若 `scripts/daemon.js` 的 `DAEMON_VERSION` 对应的 `v<版本>` 标签尚不存在，自动构建 4 个产品 × Setup/Portable 共 8 个主包，外加 `WorkDaddy-AI-*`、`CodeDaddy-CN-*` 旧名别名 4 个，共 12 个包与 `SHA256SUMS.txt`，发布 GitHub Release（13 个资产）。
- 发布前逐个校验 12 个包的哈希、6 个便携 ZIP 的必需文件与 `profile-id.txt`，`SHA256SUMS.txt` 必须正好 12 条。
- 同一版本重复推送：Release 已完整（13 个资产）时跳过构建，只跑校验。
- 需要重建同一版本：手动运行 `Windows Release` 工作流并勾选 `force_release`。
- 版本号必须与 README、`DAEMON_BUILD_ID` 同步，否则校验阶段直接失败。

## 许可

本项目沿用上游 **GNU Affero General Public License v3.0 or later（AGPL-3.0-or-later）**。上游原始许可声明（含版权署名与中文声明，已原样保留）见 `LICENSE`，GNU AGPL v3 全文见 `LICENSE.AGPL-3.0.txt`，本分支的修改说明见 `NOTICE`。

AGPL 允许使用、修改、分发和商业使用，但有义务：

- 修改版必须以 AGPL-3.0-or-later 发布；
- 分发二进制或安装包时，必须向接收者提供完整的对应源码；
- 通过网络提供服务时，应按 AGPL 第 13 条向用户提供源码获取方式；
- 保留版权、许可与修改说明，不得移除原有声明。

仅在自己电脑上使用通常不触发分发义务；一旦公开分发安装包或提供在线服务，请先完成上述合规动作。

第三方组件：`ws`（MIT）、React / ReactDOM（MIT，见 `toast-runtime.js`）、DOMPurify（Apache-2.0 / MPL-2.0）、marked（MIT）等，相关许可声明保留在源文件中。

## 声明

本项目与 WorkBuddy / CodeBuddy 官方无隶属关系；WorkBuddy 及相关商标、资源归其权利人所有。请自行评估使用风险并遵守相关服务条款。
