# Agent Hub · 多智能体聊天协作网页 — 设计文档

> ⚠️ **历史文档**：本设计文档定稿于立项阶段（对应实现 v0.5），描述的是最初的产品设计。
> 项目此后演进到 v0.35+（CLI 工作区、技能、后台任务、富媒体预览等大量新能力未在此体现），
> **当前功能与使用方式请以 [README](../README.md) 为准**；逐版本的设计→实现差异记录见 [impl-notes.md](impl-notes.md)。

- 版本：v0.3（对应实现 v0.5.0）
- 日期：2026-11-30
- 状态：**全部里程碑（M1–M5）已实现并通过端到端验证**；实现差异见 impl-notes.md

---

## 1. 概述

### 1.1 一句话目标
一个可在本机跑的网页应用：你先和**父智能体**聊天与工作；父智能体能创建并管理**子智能体**（各自有系统设定、可挂工具、默认继承父模型也可换模型）；你还能把多个智能体**拉进群聊**，群里的智能体根据群内环境接话，也可以让群里其他智能体干活。

### 1.2 核心能力清单
| # | 能力 | 说明 |
|---|------|------|
| C1 | 父智能体对话 | 流式聊天，能读写、能干活（调用工具），能通过对话创建/管理子智能体 |
| C2 | 子智能体管理 | 创建、编辑、归档；每个有独立系统设定（含内置模板库） |
| C3 | 模型配置 | 子智能体默认继承父的大模型，也可指定其他模型；统一走 OpenAI 兼容接口，可配多个提供商 |
| C4 | 群聊 | 拉群、@ 指定应答、自动接话模式、成员管理 |
| C5 | 任务派发 | 群里让某个智能体干活（带工具执行），结果回帖；支持智能体间"接力" |
| C6 | 工具系统 | 内置网页抓取、天气查询等，可扩展；工具按智能体授权 |

### 1.3 非目标（本期不做，架构留位）
- 多用户账号 / 权限 / 云端同步（按**本机单人工具**设计）
- 长期记忆、RAG 知识库
- 代码执行、文件系统等重工具
- 移动端原生 App（响应式适配即可，桌面优先）

---

## 2. 核心概念

| 概念 | 定义 |
|------|------|
| **父智能体** | 内置的默认智能体，对话主入口。拥有管理类工具（创建/更新/归档子智能体、建群、邀请成员）。它绑定的模型即"全局默认模型"。 |
| **子智能体** | 由父智能体或用户在界面创建。属性：名称、头像、简介、系统设定、工具列表、模型配置（`继承父` / `自定义`）。可单聊，可被拉群。 |
| **群聊** | 一个多成员会话：用户 + 若干智能体（父智能体也可入群）。 |
| **调度器** | 群"自动模式"下的内部角色（默认复用父智能体的模型，低配参数）。只决定"谁接话、按什么顺序、是否收场"，本身不在群里发言。 |
| **提供商 Provider** | 一份 LLM 服务配置：名称 + Base URL + API Key + 模型名列表。OpenAI 兼容即涵盖 DeepSeek / OpenAI / Moonshot / SiliconFlow / 本地 Ollama 等。 |

**内置智能体模板**（示例，用户可任意改）：
- 🕷️ 网页爬读专员 —— 提示词专注"读网页并总结/抽取"，挂 `web_fetch` 工具
- 🌦️ 天气监控 —— 挂 `weather` 工具（Open-Meteo，免费无需 Key）
- 🐟 大肥鱼模仿 —— 纯风格模仿提示词，不挂工具

**父子关系语义**：父对子的管理发生在"创建期"（建它、改它的设定）；入群后各智能体是平等的群成员，仅父智能体额外持有管理工具。

---

## 3. 功能设计

### 3.1 父智能体对话（C1）
- 流式输出、Markdown 渲染、代码高亮、"停止生成"。
- 上下文管理：滚动窗口 + token 预算截断（保留系统提示词 + 最近若干轮，预算默认按模型上下文自动取）。
- 消息支持"重新生成 / 编辑重发"。
- 管理类工具：`create_agent / update_agent / archive_agent / list_agents / create_group / invite_to_group`，即"用一句话创建子智能体"。

### 3.2 子智能体管理（C2 / C3）
- **列表页**：卡片式，显示名称、角色简介、当前模型、已启用工具、状态。
- **编辑器**：
  - 基本信息：名称 / 头像（预设图标或 emoji）/ 一句话简介（群内展示用）
  - 系统设定：大文本框 + 内置模板库一键套用
  - 模型：默认 **继承父智能体**；切"自定义"后从已配置提供商中选具体模型，可设 temperature 等采样参数
  - 工具授权：勾选该智能体可用的工具
- **创建入口**：界面手动创建，或由父智能体在对话中创建（例如："帮我建个专门翻译菜谱的子智能体，语气活泼点"）。
- **删除 = 归档**（软删除），历史消息完整保留。

### 3.3 模型接入（C3）
- **提供商管理页**：增删改 Provider（名称 / Base URL / API Key / 模型名列表手填），每行有"测试连接"按钮（发一次极小请求验证）。
- **统一调用层**：内部只认 OpenAI 兼容 `/chat/completions`（SSE 流式）；封装重试、超时（默认 120s + 1 次重试）、错误映射、token 用量统计。
- **不静默降级**：自定义模型调用失败时，在会话中明确报错，绝不自动偷换模型（避免"以为在用 A 其实跑的是 B"）。

### 3.4 群聊（C4 / C5）

每个群一个"驱动模式"设置，默认 **提及模式**，可切 **自动模式**。

#### A. 提及模式（可控、零意外花费）
- 用户消息 `@智能体A @智能体B` → 被点名的应答（并发调模型，回复按各自开始时间插入群）。
- `@所有人` → 全员按名单顺序**串行**接话。
- 未 @ 任何人 → 该消息只入群上下文，无智能体应答（视为普通发言）。

#### B. 自动模式（像真群）
- 每当有新消息（用户消息，或上一条智能体回复），触发一次调度器：
  - 输入：群名、成员名单（名字 + 一句话角色）、最近 K 条消息、当前触发消息。
  - 输出：JSON `{ speakers: [agentId, ...], reason: "..." }`，可为空（没人需要说话）。
- `speakers` 依序生成回复，每位看到的是"截至自己"的实时群记录。
- **终止条件**（三者任一）：调度器返回空；达到轮次上限 `max_rounds`（默认 2，UI 可调）；用户点"停止"。
- 成本护栏：每条用户消息最多触发 `max_rounds` 次调度；调度用低 `max_tokens` 的廉价调用；决策理由以灰色系统行展示（可折叠），透明可审计。

调度器伪代码：
```
on new message in group G (auto mode, round < max_rounds):
    ctx = build_context(G, last_k_messages, trigger=message)
    plan = llm(dispatcher_prompt + ctx) -> {speakers, reason}
    for a in plan.speakers:
        reply = agent_runner.run(a, context=view_of(G, up_to_now))
        post(G, reply)          # 回复本身又是新消息 → 递归进入本流程（受 round 上限约束）
```

#### C. 任务请求（"干活"）
- 例：`@爬虫专员 把 https://example.com 读完总结成 5 条`。
- 被点名且带任务指令的 Agent 进入**任务执行**：内部开子上下文循环（思考 → 调工具 → 观察 → 再思考，步数上限默认 6），不污染群上下文。
- 群内展示为**任务卡片**：工具调用步骤可折叠查看；最终答复作为普通群消息发出。

#### D. 接力（handoff）
- 任何 Agent 回复时可调用 `handoff(to_agent, instruction)` 工具，请求群里另一位接手（例：天气监控查完 → 交给"计划员"安排行程）。
- 链路上默认最多接力 2 次，防互踢循环。

#### E. 环境感知（"根据当前环境对话"）
每位智能体发言时的上下文 =
1. 自身系统设定 +
2. 群环境说明（群名、成员名单及角色、群当前模式、"你是 X，只以自己的身份发言"）+
3. 群消息记录（标注发送者名字，按 token 预算截断）。

### 3.5 工具系统（C6）
- MVP 内置：
  - `web_fetch`：URL → 提取正文文本（截断保护），带"不可信数据"包裹防提示注入
  - `weather`：Open-Meteo 查询（免费无 Key，支持城市 → 当前/未来几天）
  - `now / calculator`：时间、四则运算（演示与实用兼顾）
- 注册机制：后端统一 registry `{ id, jsonSchema, run() }`，新增工具 = 加一条注册项，前端无需改。
- 父智能体额外持有管理类工具（见 3.1）。

---

## 4. 技术架构

### 4.1 技术选型（待确认，见 §8）
| 层 | 选择 | 理由 |
|----|------|------|
| 前端 | React 18 + TypeScript + Vite，TailwindCSS，Zustand | 生态成熟、聊天/流式渲染顺手 |
| 实时 | 原生 WebSocket（`ws`） | 流式 token、任务进度、停止指令都走事件通道 |
| 后端 | Node.js 20 + Fastify + TypeScript，`openai` SDK（自定义 baseURL） | 全栈一种语言；OpenAI 兼容层直接复用 SDK |
| 存储 | SQLite（Prisma 管理 schema） | 本机零运维，够用到很后面 |
| 部署 | 开发：`npm run dev`（Vite 代理到后端）；生产：后端静态托管前端产物 | 单进程一条命令跑起来 |

> 若你更熟 Python，后端换 FastAPI 架构不变——列为决策点，开发前说一声即可。

### 4.2 系统结构
```
浏览器 (React + Zustand)
   │  REST  /api/*   ── CRUD：providers / agents / groups / settings
   │  WS    /ws      ── chat.send / 流式回复 / 任务进度 / stop
   ▼
Fastify Server
   ├─ routes/          REST 资源层
   ├─ ws/              会话网关（连接管理、事件路由、广播）
   ├─ core/
   │   ├─ agent-runner    上下文装配 → LLM 调用 → 流式转发 → 工具循环
   │   ├─ dispatcher      群自动模式调度（决策谁接话）
   │   ├─ tools/          web_fetch · weather · 管理工具（registry）
   │   └─ llm/            OpenAI 兼容客户端（重试/超时/计量）
   └─ db/  SQLite (Prisma)
```

### 4.3 数据模型（Prisma 草案）
```prisma
model Provider {            // LLM 服务配置
  id    String @id @default(cuid())
  name  String              // "DeepSeek"
  baseUrl String            // https://api.deepseek.com/v1
  apiKeyEnc String          // 服务端加密存储，前端永不接触明文
  models String            // JSON 数组 ["deepseek-chat", ...]
  isDefault Boolean @default(false)
}

model Agent {
  id           String  @id @default(cuid())
  name         String
  avatar       String?           // emoji 或图标 id
  tagline      String?           // 一句话角色（群内展示 + 调度器输入）
  systemPrompt String
  modelMode    String  @default("inherit")   // inherit | custom
  providerId   String?
  modelId      String?
  params       String?            // JSON: temperature 等
  tools        String  @default("[]")        // ["web_fetch"]
  isParent     Boolean @default(false)
  archived     Boolean @default(false)
  createdAt    DateTime @default(now())
}

model Conversation {
  id   String @id @default(cuid())
  kind String                       // dm | group
  title String?
  members     GroupMember[]          // group 时使用
  messages    Message[]
  settings    GroupSettings?
}

model GroupSettings {
  conversationId String @id           // kind=group 时存在
  mode    String @default("mention")  // mention | auto
  maxRounds Int @default(2)
  allowHandoff Boolean @default(true)
}

model GroupMember {
  conversationId String
  agentId String?                    // null = 用户本人
  position Int
  @@id([conversationId, agentId])
}

model Message {
  id             String @id @default(cuid())
  conversationId String
  kind           String @default("text")  // text | task | system
  senderType     String                   // user | agent | system
  senderAgentId  String?
  content        String
  replyTo        String?
  meta           String?    // JSON: token 用量、工具步骤、调度理由、所用模型
  createdAt      DateTime @default(now())
}

model UsageLog {              // 花费透明
  id String @id @default(cuid())
  conversationId String
  agentId String?
  purpose String             // chat | dispatch | task
  provider String; model String
  promptTokens Int; completionTokens Int
  createdAt DateTime @default(now())
}
```

### 4.4 WS 事件协议（前后端契约）
```
C → S
  chat.send        { convId, content, mentions[], replyTo? }
  chat.stop        { convId }                      // 中断当前生成
  group.update     { convId, mode?, maxRounds? }  // 也可走 REST

S → C
  message.started    { convId, messageId, sender }
  message.delta      { messageId, text }
  message.completed  { messageId, content, meta }
  task.progress      { messageId, step, tool, state, brief }
  agent.state        { convId, agentId, state: typing|idle|error }
  usage              { conversationId, ... }
  error              { code, message, messageId? }
```
所有消息落库都经服务端；REST 只做 CRUD，不做聊天。

### 4.5 一次群聊时序（自动模式示例）
```
用户 @输入消息 ─WS→ server 落库 → 群=auto → 调度器(LLM) → {speakers:[爬虫专员]}
  → 爬虫专员 agent-runner 流式生成 → message.started/delta.../completed
  → 该回复又触发调度器(第2轮) → {speakers:[]} → 结束，写 usage
```

---

## 5. 界面结构

```
┌────────────┬──────────────────────────────────┬───────────────┐
│ 侧栏        │ 会话区                            │ 群抽屉(群聊时) │
│ · 父智能体  │  消息流：markdown/流式/@高亮       │ · 成员(邀/踢)  │
│ · 子智能体DM│  任务卡片(可折叠工具步骤)          │ · 模式: @/自动 │
│ · 群聊列表  │  调度决策(灰色系统行,可折叠)        │ · 轮次上限     │
│ [+ 新建群]  │ ────────────────────────────     │               │
│ · 智能体管理│  输入框(@ 自动补全成员, 停止生成)   │               │
│ · 设置      │                                  │               │
└────────────┴──────────────────────────────────┴───────────────┘
```
- **设置页**：提供商管理（增改 / 测试连接）· 默认模型选择 · 外观。
- **智能体管理页**：列表 + 编辑器（见 3.2），模板库入口。
- 调试透明：每条智能体消息右下角小字标注实际使用的模型（可关）。

---

## 6. 安全与成本
- API Key 只存服务端（加密），前端从不下发明文。
- 所有 LLM 调用有超时与重试上限；调度器调用限制输出长度（廉价）。
- 自动模式硬上限：轮次、每轮发言人数、单条用户消息总 token 预算。
- `web_fetch` 抓回的网页内容用分隔符包裹并声明"不可信外部数据"，缓解提示注入。
- 全局"今日用量"统计页（来自 UsageLog），可随时设软预算告警。

---

## 7. 里程碑（每个里程碑交付可运行 Demo）

| 里程碑 | 内容 | 依赖 |
|--------|------|------|
| **M1 骨架** | 项目脚手架 + Provider 管理 + 父智能体单聊（流式、上下文截断、落库） | 决策点确认 |
| **M2 子智能体** | 增删改查 + 模板库 + 继承/自定义模型 + 子智能体单聊 | M1 |
| **M3 群聊·提及** | 建群、邀请、@ 应答、成员管理抽屉 | M2 |
| **M4 群聊·自动+干活** | 调度器自动接话、任务卡片、`web_fetch`/`weather` 工具、handoff 接力 | M3 |
| **M5 打磨** | 父智能体对话式建 Agent 的管理工具、用量统计页、导出会话、错误恢复 | M4 |

MVP = M1–M4。

---

## 8. 决策点（2026-11-30 确认结果）

| # | 决策点 | 结果 |
|---|--------|------|
| 1 | 部署形态 | ✅ **本机单人、无登录** |
| 2 | 首批模型 | ✅ **通用"自定义模式"**：界面里自行填写 OpenAI 兼容的 Base URL + API Key + 模型名（DeepSeek、OpenAI 等均适用），不写死任何厂商 |
| 3 | 技术栈 | ✅ React + Node/TS + SQLite，全栈 TypeScript |
| 4 | 群的默认模式 | 默认 **@提及模式**（未提异议，按文档 §3.4 执行；UI 上可随时切换为自动模式） |
| 5 | 目录 / 命名 | 应用名 **Agent Hub**（规划时的 Windows 目录已作废：现开发于 Linux 工作区，实际部署为 mypc 上的 Docker 容器） |
