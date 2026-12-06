# Tasks

- [x] Task 1: 确认索引能力与数据边界
  - [x] 记录 bundled Node 的 SQLite FTS5/trigram 可用性（已实测：trigram 可用，≥3 字符；1–2 字符需 LIKE 回退）
  - [x] 明确索引字段与排除项（不索引 auth/账号备份/token/附件二进制）
  - [x] 定义索引库路径、版本号、重建策略与磁盘上限

- [x] Task 2: 实现搜索引擎模块
  - [x] 新增 `scripts/session-search.js`：建库、FTS5 表、插入/更新/删除、查询
  - [x] 从会话 JSONL 提取标题/正文的轻量解析器（复用现有 JSONL 语义，不读写官方 DB）
  - [x] 查询封装：3+ 字符 FTS5 trigram；1–2 字符 LIKE 回退；account/from/to/workspace/limit/offset
  - [x] 索引库损坏/FTS5 不可用时回退或重建，不抛出到 daemon 主流程
  - [x] 单元测试：临时目录 + `node:sqlite`，覆盖插入、更新、删除、中文 trigram、短词回退、过滤、分页

- [x] Task 3: 后台全量/增量索引
  - [x] daemon 启动后延迟启动索引器；分批扫描未删除会话，限制并发/每批数量
  - [x] 使用会话文件 mtime/size/hash 或现有 dirty/sync 事件做增量更新
  - [x] 会话删除/导入/同步完成后更新索引
  - [x] 索引过程中可查询已索引部分；失败只记录日志，不影响 daemon
  - [x] 验证：临时会话 fixture 全量建索引、修改后增量更新、删除后移除

- [x] Task 4: 搜索 API
  - [x] 新增 `GET /api/search`，沿用现有本地 token/Host 校验
  - [x] 参数校验：q 长度、limit 上限 50、日期范围、账号/工作区过滤
  - [x] 返回 session 元数据、账号、片段、命中数、索引状态（building/ready/degraded）
  - [x] 错误返回结构化 JSON；不泄露 token/绝对敏感路径
  - [x] 测试：API 参数校验、空查询、索引构建中、无结果

- [x] Task 5: 会话页搜索 UI
  - [x] 会话页工具栏增加搜索输入框/按钮；输入防抖，调用 `/api/search`
  - [x] 结果按账号/工作区分组，展示标题、时间、命中片段；点击打开对应会话
  - [x] 显示「索引构建中/索引不可用/无结果」状态；不阻塞现有会话列表
  - [x] 结果文本全部 `esc/escAttr` 转义
  - [x] 验证：面板内搜索、过滤、打开会话、清空恢复原列表

- [x] Task 6: 性能与资源收口
  - [x] 索引库大小/单批文件数/解析字节上限；超大文件跳过正文但保留标题
  - [x] 索引器后台让出事件循环，不影响 HTTP/CDP
  - [x] 记录索引耗时/文档数/失败数日志，不包含会话正文
  - [x] 回归：`node --check`、`node --test "scripts/test/*.test.js"`

# Task Dependencies

- Task 2 依赖 Task 1 的字段/路径/回退定义
- Task 3 依赖 Task 2 的索引接口
- Task 4 依赖 Task 2 的查询接口
- Task 5 依赖 Task 4 的 API 契约
- Task 6 依赖 Task 2–5
- Task 4 与 Task 3 可并行（API 可先返回 building 状态）
