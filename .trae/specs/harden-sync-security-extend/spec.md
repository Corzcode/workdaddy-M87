# WorkDaddy 5.2.x 稳定性修复与扩展 Spec

## Why

当前 5.2.0 已完成一批性能优化（事件驱动调度、缓存、长轮询、worker 哈希），但多账号同步、API 边界和缓存失效仍存在边界缺陷。最高风险是「重复会话 / 漏同步」以及 daemon 被异常请求打断；其次是缓存导致的状态不一致。需要一次以正确性优先的收敛，并给出后续本地优先扩展的落地路径。

## 初步审计发现（按严重度）

1. **高：请求回调无顶层异常隔离**。[daemon.js](file:///E:/WorkDaddy/scripts/daemon.js#L14167-L14168) 直接调用 `handleApi`；非法 URL/Host 或路由同步抛错会进入 `uncaughtException`，daemon 5.5 秒后退出。
2. **高：退出登录未失效当前账号缓存**。`currentAccount()` 现有 5 分钟缓存；`/api/logout` 的普通分支和 CodeBuddy 原生分支没有显式失效，退出后可能继续显示旧账号。
3. **中：异步日志与诊断读取存在时序差**。[log()](file:///E:/WorkDaddy/scripts/daemon.js#L1815-L1826) 已改为 120ms 批量异步写；`readLogTail` 直接读文件，诊断可能缺少最后一批日志。
4. **中：哈希 worker 无超时**。[hashInWorker](file:///E:/WorkDaddy/scripts/session-sync.js#L18-L65) 在 worker 卡死时会让同步 Promise 永久等待，没有回退路径。
5. **中：会话体积缓存可能短暂过期**。复制/删除/导入后没有主动失效 [sessionSizeCache](file:///E:/WorkDaddy/scripts/daemon.js#L5107-L5190)，目标/已删除会话的体积可能沿用旧值直到 TTL。
6. **中：自动化失败屏障恢复路径不明确**。[accountSyncFailures](file:///E:/WorkDaddy/scripts/daemon.js#L3982-L4070) 只在新 job 成功后清除，失败后自动化切换可能长期被阻止。
7. **观察项：`readSessionFingerprintAsync` 当前未发现调用方**。如果确认是死代码，应删除或标注，避免后续误用其浅层 fingerprint 造成漏同步判断。

## What Changes

### 正确性修复

- **API 请求边界加固**：`startServer` 的请求回调目前直接调用 `handleApi`，同步异常（非法 URL/Host、路由内 `buildAutomationSnapshot` 抛错等）没有兜底，会进入 `uncaughtException` 并导致 daemon 退出。增加顶层 try/catch，返回 500 JSON，并校验 Host 只允许 loopback/profile 主机。
- **账号缓存失效补齐**：`/api/logout`（含 CodeBuddy 原生分支）、账号导入/删除后立即失效 `currentAccountCache`，避免退出后仍显示旧账号最长 5 分钟。
- **日志尾部一致性**：日志已改为异步批量写入，`/api/diagnostics` 的 `readLogTail` 直接读文件可能缺少最后 120ms 内的日志；读取前先 flush。
- **会话体积缓存失效**：会话复制、删除、导入后主动失效对应 `sessionSizeCache` 条目，避免目标会话体积在 24 小时 TTL 内显示旧值。
- **同步 worker 超时**：`hashInWorker` 没有超时，worker 卡死会让整个同步 Promise 永久挂起；增加按文件大小估算的超时和终止回退。
- **自动化失败屏障**：`accountSyncFailures` 只在新 job 成功后清除，失败后自动切换循环可能长期无法继续；增加过期/显式重试/手动清理路径。

### 会话同步一致性

- 新增只读一致性审计：检查 `mapping.targetId` 对应行是否存在、lineage member 是否登记、同一 uid 是否出现重复成员。
- 新增 `GET /api/sessions/duplicates`（默认只读）返回审计报告。
- 安全修复：仅当两份会话的语义快照完全相等时，允许合并重复 member 的 mapping；不自动删除任何会话文件或用户数据。
- 补齐回归测试：`selectTargetSnapshot` 冲突重读、`compareSnapshots`、planner 生命周期判定、目标 UPDATE 0 行。

### 性能优化

- auto-copy 规划阶段收敛元数据读取：一次 plan 内复用 `readMeta/getAutoCopyRules/getAutoCopyMappings` 快照，减少重复 JSON 解析。
- 自动化面板长轮询：面板关闭时主动 abort 在途请求，避免最多 25 秒的悬挂连接。
- 注入耗时探针：记录 `Runtime.evaluate` 注入耗时，为后续是否拆分注入脚本提供数据；本 spec 不做注入拆分。
- 可选 worker 池：`WORKDADDY_HASH_WORKERS` 支持 2 个哈希 worker，默认仍为 1。

### 扩展创新（本 spec 只落地前两项，其余列为后续独立 spec）

1. **重复副本管理 UI**：会话页展示重复 lineage 成员，允许按内容比较后保留一个、合并 mapping。
2. **账号健康与额度预测**：token 剩余时间、刷新失败、模型限流、积分耗尽预测合成健康分，给出切换建议。
3. 本地会话全文检索（SQLite FTS5 + 中文 trigram）。
4. 受权限控制的 MCP 网关，把账号/积分/会话/自动化暴露给本机 AI。
5. 加密账号保险箱（DPAPI/口令派生密钥 + AES-GCM）。

## Impact

- Affected specs: daemon-api、account-lifecycle、session-sync、renderer-panel、automation
- Affected code: `scripts/daemon.js`、`scripts/lib.js`、`scripts/session-sync.js`、`scripts/session-db.js`、`scripts/session-dirty.js`、`scripts/inject.js`、`scripts/automation.js`、`scripts/token-refresh.js`
- 新增测试：`scripts/test/*.test.js`（node:test）或等价测试入口
- 无破坏性接口变更；新增重复审计接口默认只读，修复动作需显式确认

## ADDED Requirements

### Requirement: API 请求异常隔离

系统 SHALL 保证任何单个 HTTP 请求的同步异常都不会终止 daemon。

#### Scenario: 非法 Host / URL

- **WHEN** 本地进程向 daemon 发送非法 `Host` 或畸形 URL
- **THEN** 返回 400/403 JSON，daemon 进程继续运行
- **AND** 日志只记录脱敏后的错误摘要

#### Scenario: 路由内部同步异常

- **WHEN** 某个 GET 路由在组装响应时抛出异常
- **THEN** 返回 500 JSON `{ok:false,error:'内部错误'}`
- **AND** 不触发 `uncaughtException` 退出流程

### Requirement: 会话同步一致性审计

系统 SHALL 提供只读审计，识别 mapping、lineage member 和物理会话行之间的不一致。

#### Scenario: mapping 指向已删除目标

- **WHEN** 某 lineage 的 mapping.targetId 在 sessions 表中不存在
- **THEN** 审计报告标记该 mapping 为 `missing-target`
- **AND** 不自动创建新会话

#### Scenario: 同一账号出现重复成员

- **WHEN** 同一 lineage 的同一 uid 下存在多个物理会话
- **THEN** 审计报告列出每个 member 及其内容是否与源一致
- **AND** 只有语义快照完全相同的成员才允许合并

### Requirement: 同步 worker 有界执行

系统 SHALL 保证哈希 worker 不会让同步任务无限等待。

#### Scenario: worker 卡死

- **WHEN** worker 在超时时间内未返回
- **THEN** 终止 worker 并回退主线程哈希
- **AND** 记录一次可诊断日志

### Requirement: 缓存失效与时序正确

系统 SHALL 在账号、日志、会话体积发生变更后及时失效对应缓存。

#### Scenario: 退出登录

- **WHEN** 用户退出当前账号
- **THEN** 下一次 `/api/accounts`、`/api/status` 不再返回旧账号

#### Scenario: 复制/删除会话后查看大小

- **WHEN** 复制或删除会话后立即打开会话面板
- **THEN** 目标/已删除会话的体积立即更新或消失，不等待 10 分钟/24 小时 TTL

## MODIFIED Requirements

### Requirement: 自动同步失败处理

自动切换在同步失败后 SHALL 有明确恢复路径，不得永久阻塞后续切换。

- 失败屏障增加 TTL 或手动重试入口
- 重试仍使用现有 lineage 锁和幂等复制流程
- 冲突/分叉状态保留双方内容，不自动覆盖

### Requirement: 日志异步写入

日志异步批量写入 SHALL 在诊断读取和进程退出前完成可见性刷新。

- `/api/diagnostics` 读取日志前 flush
- 进程退出继续使用同步 flush
- 轮转行为不变

## REMOVED Requirements

### Requirement: 无

**Reason**: 本 spec 不移除现有功能。

**Migration**: 不适用。
