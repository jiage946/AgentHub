# 实现说明（与 v0.2 设计文档的差异与细节）

## 与设计文档的差异（均为简化实现，不改变产品行为）

| 设计文档 | 实际实现 | 原因 |
|----------|----------|------|
| Prisma + better-sqlite3 | **Node 内置 `node:sqlite`** + 手写迁移 SQL | 本机 Node ≥ 22.5 自带；零原生依赖、零代码生成，装完即跑 |
| REST + WS 双通道（设计不变） | 同 | — |

其余与文档一致：消息协议、数据模型（SQLite 方言）、错误语义（不静默降级）、Key 加密存储。

## 关键实现细节

- **消息流**：客户端只经 WS 收事件；用户消息由服务端落库后广播 `message.new`，前端不做乐观渲染（避免竞态）。
- **生成中断**：`chat.stop` → AbortController 终止流，部分内容 + `meta.stopped` 落库。
- **失败消息**：写入 `meta.error`，不进上下文（context.ts 过滤），UI 红色提示。
- **流式计量**：请求带 `stream_options.include_usage`；个别兼容服务报 4xx 时自动去掉重试一次。
- **上下文**：最近 50 条 / 60k 字符预算，从最新往回保留；群聊中他人发言加【名字】前缀（M3 使用）。
- **默认模型 = 父智能体模型**：`resolveModelForAgent` 里 inherit 即读 settings 表，与文档语义一致。
- **API Key**：`server/data/.master.key` 作为 AES-256-GCM 主密钥；REST 响应只回 `hasKey`。
- **端口**：后端 8787；`web/dist` 存在时由后端直接托管（单端口）。前端 dev 5175 代理过去。

## 冒烟测试

`server/scripts/mock-llm.mjs` 是一个假 OpenAI 兼容服务（流式/非流式），
`npm run smoke -w server` 在真实后端上跑完整链路：
health → 建 provider → test → 设默认 → 建临时会话 → WS 流式对话 → 断言增量拼接与落库 → 清理。

不消耗任何真实 API，CI/改代码后回归都用它。
