# WorkDaddy（社区维护分支）

WorkBuddy 桌面端增强助手 workdaddy 修复更新分支：多账号独立备份、点切即用；免打扰模式让 AI 无人值守跑长任务；跨账号会话迁移、异常中断自动续接；暂存/快捷提示词；毛玻璃主题与更多实用功能，账号与配置全部留在本机。本机回环 CDP 注入。

本仓库基于本机安装版 **1.2.23** 的完整源码重建，用于在原作者停止维护后继续修复与安全维护。

- 项目仓库：https://github.com/M87shaonv/workdaddy-M87
- 上游状态：原上游仓库已不可用，本仓库为独立维护分支。
- 当前版本：`5.2.0.1`（`DAEMON_BUILD_ID = release-5.2.0.1-sidebar-indexed-sessions`）
- 源码目录：`scripts/`（纯 Node.js / 浏览器 JavaScript，无构建期打包）
- 平台：Windows 10/11（当前维护重点）；macOS / Linux 脚本保留

## 本分支已做的修复

1. **修复账号读取失败 / 自动登录失效**
   WorkBuddy 5.12+ 改为版本化安装，根目录 `WorkBuddy.exe` 只是启动桩；旧逻辑用它取 at-rest 密钥会静默 `exit=0`，导致所有 `$wbEncrypted` 字段解密失败。现优先发现 `versions/<ver>/*-app.exe` 真实 Electron 入口。
2. **移除远程遥测与上传**
   - 移除 Sentry DSN 并硬关闭远程诊断上报
   - 关闭作者的每日使用统计上报
   - 关闭收藏服务上传
   - 清理本地排队遥测事件
3. **停用远程自动更新**
   原更新源已不可信，检查、下载、安装全部短路，避免供应链投毒。
4. **保留本地 API 安全边界**
   仅监听 `127.0.0.1`；除公开状态路由外均要求 `X-WorkDaddy-Token`。

## 开发与构建

要求 Node.js >= 22（daemon 使用 `--experimental-sqlite`）。

```powershell
node --check scripts/daemon.js
node --check scripts/inject.js
node --check scripts/win-launcher.js

# Windows 原生启动器（需要 Go 1.24+）
powershell -File scripts/build-windows-native.ps1

# Windows 安装包（需要 Git Bash、Inno Setup、Python，详见脚本参数）
powershell -File scripts/build-win-release.ps1 -Version 5.2.0.1
```

运行数据默认位于 `%APPDATA%\WorkDaddy`，账号备份位于其 `accounts/` 子目录；这些数据不属于源码，已被 `.gitignore` 排除。

`scripts/node_modules/ws` 是运行时唯一内置依赖（MIT），为保持仓库可直接运行而保留；新增依赖时请同时提交 `package.json` 与锁文件。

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
