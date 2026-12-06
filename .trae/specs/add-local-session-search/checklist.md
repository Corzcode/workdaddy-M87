# Checklist

- [x] 本地索引库位于 `%APPDATA%\WorkDaddy`，不写入官方 sessions.db
- [x] FTS5 trigram 可用；1–2 字符查询走 LIKE 回退且结果有标注
- [x] 首次全量索引在后台分批执行，不阻塞现有 API/会话操作
- [x] 会话修改后只重新索引该会话；删除后索引移除
- [x] 索引损坏或 FTS5 不可用时自动重建/降级，不影响 daemon
- [x] `GET /api/search` 需要本地 token，limit 最大 50，过滤参数生效
- [x] 搜索结果只返回本机数据，不发送网络请求、不输出 token
- [x] 会话页搜索结果按账号/工作区分组，点击能打开会话
- [x] 搜索 UI 文本全部转义，无 XSS
- [x] 索引构建中/不可用/无结果均有明确状态
- [x] 索引 DB 大小和单批处理有上限，超大文件跳过正文
- [x] 新增测试覆盖：中文 trigram、短词回退、增量更新、删除、过滤、API 参数
- [x] `node --check` 与 `node --test "scripts/test/*.test.js"` 全部通过
- [x] 未新增远程遥测；搜索内容不离开本机
