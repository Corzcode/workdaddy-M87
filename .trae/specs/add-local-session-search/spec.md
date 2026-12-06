# 本地跨账号会话检索 Spec

## Why

WorkDaddy 已支持多账号、会话同步和本地面板，但会话内容仍然只能在官方客户端中按当前账号查看。对多账号用户来说，「找上周某个会话 / 搜一段代码 / 跨账号确认是否重复」是高频需求，而本次审计后四项候选中，本地全文检索的用户价值最高、依赖最少、隐私风险最低。

### 四项候选的取舍

| 候选 | 是否需要 | 价值 | 成本/风险 | 结论 |
|---|---|---|---|---|
| 本地全文检索 | 建议做 | 高：跨账号、跨工作区、按代码/标题搜索 | 中：需后台索引、增量更新、中文 trigram | **本 spec 实施** |
| MCP 权限网关 | 可做但需要权限模型 | 中高：让本机 AI 调用账号/积分/会话能力 | 中高：敏感数据暴露、scope、审计 | 下一独立 spec |
| 加密账号保险箱 | 安全需求明确时做 | 高：token/账号备份加密 | 高：DPAPI/口令派生、迁移、锁死风险 | 独立安全 spec |
| 注入脚本核心/按需拆分 | 暂不做 | 低中：实测首次编译约 20ms，页签已懒构建 | 高：2 万行闭包拆分、无 UI 测试 | 等注入耗时探针数据 |

## What Changes

- 新增 `scripts/session-search.js`：索引器 + 查询器，独立于官方 sessions.db。
- 新建本地索引库 `%APPDATA%\WorkDaddy\session-search.db`，使用 SQLite FTS5 `trigram` 分词；不写入官方数据库。
- 索引内容：会话 id、账号 uid、标题/自定义标题、cwd、最后活动时间、消息正文、产物文件名（首期只做标题+正文）。
- 首次全量索引在后台执行，限速/分批，不阻塞 daemon 主流程；后续按会话文件 mtime/hash 或现有 dirty/sync 事件增量更新；删除会话时清理索引。
- 新增 `GET /api/search`：
  - 参数：`q`、`account`、`from`、`to`、`workspace`、`limit`（默认 20，最大 50）、`offset`。
  - 返回：session 元数据、账号、命中片段、命中数；不返回 token 或完整附件。
  - 查询长度 ≥3 使用 FTS5 trigram；1–2 字符使用 `LIKE` 回退，避免 trigram 最小长度限制。
- 注入面板会话页增加本地搜索框/结果列表；结果按账号/工作区分组，点击打开对应会话；无结果/索引构建中显示状态。
- FTS5 或 trigram 不可用时回退为本地 `LIKE`/简单扫描，并提示索引能力受限；索引损坏可删除重建。

## Impact

- Affected specs: session-sync、renderer-panel、daemon-api
- Affected code: 新增 `scripts/session-search.js`；修改 `scripts/daemon.js`、`scripts/inject.js`、`scripts/session-sync.js`（增量事件）、`scripts/session-dirty.js`（可选索引信号）
- 新增本地数据库与索引磁盘占用；不新增网络请求/遥测
- 无破坏性接口变更；搜索 API 只读

## ADDED Requirements

### Requirement: 本地索引生命周期

系统 SHALL 在本地维护可重建的会话全文索引，不修改官方会话数据库。

#### Scenario: 首次构建

- **WHEN** daemon 启动且索引不存在
- **THEN** 后台分批扫描所有未删除会话并建立索引
- **AND** 扫描期间搜索接口返回「索引构建中」状态，不阻塞其他 API

#### Scenario: 增量更新

- **WHEN** 会话文件发生变化或同步完成
- **THEN** 只重新索引该会话
- **AND** 会话被删除时从索引移除

#### Scenario: 索引损坏

- **WHEN** 索引库无法打开或 FTS 表损坏
- **THEN** 自动重建，不影响官方会话数据

### Requirement: 跨账号搜索

系统 SHALL 支持按关键词跨账号、跨工作区、按时间范围检索会话。

#### Scenario: 正常搜索

- **WHEN** 用户输入 3 个及以上字符
- **THEN** 使用 FTS5 trigram 返回相关会话、账号、片段和命中数
- **AND** 支持 account/from/to/workspace 过滤和分页

#### Scenario: 短关键词

- **WHEN** 用户输入 1–2 个字符
- **THEN** 使用 LIKE 回退搜索
- **AND** 结果标注为「简单匹配」

### Requirement: 搜索隐私与资源边界

系统 SHALL 保证索引只保存在本机，并限制资源占用。

- 不索引 auth/账号备份/token 文件
- 不发送任何搜索内容到网络
- 单次索引批量和 DB 大小有上限；索引失败只影响搜索，不影响会话同步
- API 继续使用本地 token 鉴权

## MODIFIED Requirements

### Requirement: 会话页面

会话页 SHALL 增加本地搜索入口，并在结果中展示账号与工作区。
- 不改变现有会话列表筛选/同步/删除流程
- 搜索失败/索引构建中不能阻塞现有会话操作

## REMOVED Requirements

### Requirement: 无

**Reason**: 本 spec 不移除现有功能。

**Migration**: 不适用。
