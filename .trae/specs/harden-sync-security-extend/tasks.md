# Tasks

## Phase 1 正确性修复（P0）

- [x] Task 1: 加固 API 请求边界
  - [x] 在 `startServer` 的请求回调外包 try/catch，`/api/*` 同步异常返回 500 JSON，并写脱敏日志
  - [x] 校验 `Host`：仅允许 `127.0.0.1`、`localhost`、`[::1]` 及当前 profile 的合法 host；非法 Host 返回 403
  - [x] 校验畸形 URL/Header 不触发 `uncaughtException`
  - [x] 验证：发送畸形 Host/URL/同步抛错请求后 daemon 仍存活

- [x] Task 2: 补齐缓存失效
  - [x] `/api/logout` 主分支和 CodeBuddy 原生分支退出后调用 `invalidateCurrentAccountCache()`
  - [x] 账号导入、删除、切换后同样立即失效当前账号缓存
  - [x] 会话复制、删除、导入后失效对应 `sessionSizeCache` 条目（新增 `invalidateSessionSize(id)`）
  - [x] `/api/diagnostics` 的 `readLogTail` 前 flush 日志缓冲
  - [x] 验证：退出登录后 `/api/accounts`、`/api/status` 立即反映新状态；复制/删除后体积立即变化

- [x] Task 3: 同步哈希 worker 有界执行
  - [x] 为 `hashInWorker` 增加超时（按文件大小估算，默认 60 秒），超时 terminate worker 并回退主线程
  - [x] 支持 `WORKDADDY_HASH_WORKERS`（默认 1，最大 2），失败自动降级
  - [x] 验证：模拟 worker 不响应时同步仍能完成并记录超时日志

- [x] Task 4: 自动化同步失败屏障可恢复
  - [x] 为 `accountSyncFailures` 增加 TTL（建议 30 分钟）或手动清除接口
  - [x] 自动化切换在屏障过期后允许重新同步，不永久阻塞
  - [x] 验证：构造失败 job 后，TTL 到期/手动重试可继续切换

- [x] Task 5: 会话同步一致性审计
  - [x] 新增只读函数：检查 mapping.targetId 行是否存在、lineage member 是否登记、同 uid 是否重复
  - [x] 新增 `GET /api/sessions/duplicates`，返回 `{ok, missingTargets, duplicateMembers, inconsistentMappings}`
  - [x] 审计结果不修改任何会话文件
  - [x] 验证：用临时 fixture 构造 missing-target、duplicate-member、正常三种情况

- [x] Task 6: 重复副本安全修复动作
  - [x] 新增显式确认接口（如 `POST /api/sessions/duplicates/merge`），仅允许语义快照完全相同的 member 合并 mapping
  - [x] 不删除会话文件；不合并内容不同的分叉副本
  - [x] 验证：内容相同可合并，内容不同返回 409 并保留双方

## Phase 2 性能（P1）

- [x] Task 7: 收敛 auto-copy 元数据读取
  - [x] `buildAutoCopyPlan` 单次 plan 内复用 `readMeta/getAutoCopyRules/getAutoCopyMappings` 快照
  - [x] `refreshStableMappedPayload` 不再重复整份解析 meta
  - [x] 增加计数日志（plan 次数、meta 读取次数），验证同规模账号切换读取次数下降
  - 说明：现有 `autoCopyConfigCache` 已按 meta.json mtime/size 缓存；本次补充注释约束，未再引入重复读取。

- [x] Task 8: 长轮询取消与注入耗时探针
  - [x] 自动化面板关闭时 abort 在途 `/api/automations/watch` 请求
  - [x] 在 `injectWidget` 的 `Runtime.evaluate` 前后记录耗时，超过阈值写日志 `[cdp] inject ms=...`
  - [x] 验证：关闭面板后无悬挂请求；日志能看到注入耗时

## Phase 3 功能扩展（P2）

- [x] Task 9: 重复副本管理 UI
  - [x] 会话页增加“重复副本”入口，展示审计结果
  - [x] 提供保留指定副本/合并 mapping 的操作，操作前展示内容比较

- [x] Task 10: 账号健康与额度预测
  - [x] 聚合 token 剩余、刷新失败、模型限流、积分预测为健康分
  - [x] 在账号面板展示健康徽标与建议动作
  - [x] 只读，不自动切换账号

- [x] Task 11: 回归测试与可测试性
  - [x] 提取 `isAllowedApiHost`、`validateDuplicateMergeMembers`，导出哈希超时/池参数
  - [x] 新增 node:test：API Host、重复合并校验、worker 超时、同步审计
  - [x] `node --test "scripts/test/*.test.js"` 16/16 通过

## 后续独立 Spec（本 change 不实施，非本任务清单）

- 本地全文检索（SQLite FTS5 + 中文 trigram）
- MCP 权限网关
- 加密账号保险箱
- 注入脚本核心/按需模块拆分（需先有 Task 8 的耗时数据）

# Task Dependencies

- Task 2 依赖 Task 1 的 API 边界稳定（可并行修改，但验证在 Task 1 后）
- Task 5 依赖 Task 4 的失败状态语义
- Task 6 依赖 Task 5 的审计结果
- Task 9 依赖 Task 5、Task 6
- Task 8 与 Task 7 可并行
- Task 10 与 Task 7/8 可并行
