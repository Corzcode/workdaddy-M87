# WorkDaddy（社区维护分支）

WorkBuddy 桌面端增强助手 workdaddy 修复更新分支：多账号独立备份、点切即用；免打扰模式让 AI 无人值守跑长任务；跨账号会话迁移、异常中断自动续接；暂存/快捷提示词；毛玻璃主题与更多实用功能，账号与配置全部留在本机。本机回环 CDP 注入。

本仓库基于本机安装版 **1.2.23** 的完整源码重建，用于在原作者停止维护后继续修复与安全维护。

- 项目仓库：https://github.com/M87shaonv/workdaddy-M87
- 上游状态：原上游仓库已不可用，本仓库为独立维护分支。
- 当前版本：`5.2.0.6`（`DAEMON_BUILD_ID = release-5.2.0.6-lifecycle-and-install-progress`）
- 源码目录：`scripts/`（纯 Node.js / 浏览器 JavaScript，无构建期打包）
- 平台：Windows 10/11（当前维护重点）；macOS / Linux 脚本保留

## 本分支已做修复与更新

### 新功能

- 智能账号轮换：当前账号低于100积分时待任务完成自动切换至积分最高账号
- 共享会话池：所有账号共用同一套会话与工作区，切换只转移归属；固定备份，一键恢复
- 跨账号会话复制/迁移与自动同步，支持单会话、工作区和全量同步
- 会话 Fork、跨账号全局搜索、会话置顶同步、导入导出与加密传输
- 客户端全盘发现，支持非系统盘与新电脑；Windows 一键恢复丢失的调试端口
- Windows 自动检查更新与安装包 SHA256 校验（更新源为本仓库 Releases）

### 修复

- 修复版本化安装导致的账号读取失败与自动登录失效
- 修复新电脑或非系统盘安装找不到客户端
- 修复共享会话池：备份改用一致性快照（`VACUUM INTO`），恢复失败自动回滚并保留现场，旧备份不再被临时目录清理误删；去重改为隔离区搬运，消息与附件不再丢失
- 修复共享会话池并发与分组：开启/关闭/去重/恢复互斥，冲突返回 `409`；工作区按「项目路径 + 账号」分组，避免跨账号误合并
- 修复进程状态无法确认时被误判为未运行
- 修复过期 `watchdog.pid` 在管理员权限下无法清理：提权后读不到进程镜像路径曾被误判为身份不符，现与标准用户一致按进程快照判定
- 修复附件过多的会话无法 Fork
- 修复更新检查的证书错误与 Windows 发布构建问题
- 修复点击「安装新版本」无反应且反复提示「更新包已校验」：面板中启动安装的函数定义在轮询回调内部，按钮点击即抛 `ReferenceError`，安装脚本从未被拉起
- 修复更新包选择与校验：按安装形态严格匹配 `Setup.exe` / `Portable.zip`，版本号支持四段（如 `5.2.0.5`）；所有更新源都必须提供可信 SHA-256，缺哈希时停止更新
- 修复安装失败后界面长期停在「安装中…」：按安装脚本日志回执判定结果，失败立即提示原因，超时给出上限
- 本地 API 认证收紧：重启客户端同样需要本地 token
- 修复退出客户端后 `node.exe` 长期驻留：daemon 现在记录退出意图，watchdog 不再无条件拉起；客户端完全退出 2 分钟后自动收尾（`WORKDADDY_CLIENT_EXIT_STOP_MS` 可调，设为 0 关闭），面板「关于」页也提供「停止后台服务」
- 修复客户端实际在运行时被误判为未运行：Electron 实体进程 `WorkBuddy-app.exe` / `WorkBuddyAI-app.exe` 未纳入进程探测，导致 `client.running` 恒为 false
- 更新进度补齐：下载阶段按磁盘字节真实推进，服务端未给总大小时使用不确定动画；安装阶段按 `apply-update.ps1` 的 `STAGE` 回执显示停止/备份/写入/启动/校验各步百分比；PowerShell 防休眠进程随 daemon 退出，不再残留阻止休眠

## 开发与构建

要求 Node.js >= 22（daemon 使用 `--experimental-sqlite`）。

```powershell
node --check scripts/daemon.js
node --check scripts/inject.js
node --check scripts/win-launcher.js

# Windows 原生启动器（需要 Go 1.24+）
powershell -File scripts/build-windows-native.ps1

# Windows 安装包（需要 Git Bash、Inno Setup、Python，详见脚本参数）
powershell -File scripts/build-win-release.ps1 -Version 5.2.0.6
```

运行数据默认位于 `%APPDATA%\WorkDaddy`，账号备份位于其 `accounts/` 子目录；这些数据不属于源码，已被 `.gitignore` 排除。

`scripts/node_modules/ws` 是运行时唯一内置依赖（MIT），为保持仓库可直接运行而保留；新增依赖时请同时提交 `package.json` 与锁文件。

测试文件（`scripts/test/*.test.js`）纳入版本控制。每次推送与 PR 都会执行版本一致性检查、全部单元测试和 Go 启动器测试；任一失败都不会构建新包：

```bash
node scripts/check-release-config.js
node --test scripts/test/*.test.js
```

推送前可在本地启用同一套门禁，测试不通过会直接中止 `git push`：

```bash
git config core.hooksPath .githooks
```

钩子只依赖 Node；其中构建 staging 测试需要可用的 Python，缺失时会明确跳过，并在 CI 上完整执行。

### 发布流程

- 推送任意分支或发起 PR：只做校验，不产出安装包。
- 推送到 `master` 时，若 `scripts/daemon.js` 的 `DAEMON_VERSION` 对应的 `v<版本>` 标签尚不存在，自动构建 4 个产品 × Setup/Portable 共 8 个包与 `SHA256SUMS.txt`，并发布 GitHub Release。
- 同一版本重复推送：Release 已完整（9 个资产）时跳过构建，只跑校验。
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
