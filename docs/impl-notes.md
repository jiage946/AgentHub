# 实现说明（与 v0.2 设计文档的差异与细节）

## 与设计文档的差异（均为简化实现，不改变产品行为）

| 设计文档 | 实际实现 | 原因 |
|----------|----------|------|
| Prisma + better-sqlite3 | **Node 内置 `node:sqlite`** + 手写迁移 SQL | 本机 Node ≥ 22.5 自带；零原生依赖、零代码生成，装完即跑 |
| 内置智能体模板库 | **已移除**（用户要求）| 直接手动创建即可；头像仍可从一组 emoji 里选 |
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

`server/scripts/mock-llm.mjs` 是一个假 OpenAI 兼容服务（流式/非流式/工具调用/调度器/故障注入），
`npm run smoke -w server` 在真实后端上跑完整链路（19 组断言，覆盖 M1–M5）：
health → provider CRUD → 流式对话 → 子智能体继承/自定义模型隔离 → 群 @路由 → 自动模式轮次上限 → 工具任务卡 → handoff 接力 → 管理工具 → 用量 → 导出 → 失败重试。

不消耗任何真实 API，改代码后回归都用它。

## 其他实现决策

### v0.6 群聊交互重构（去中心化 + 队列）
- **消息队列**：`Hub` 每个会话维护一个 FIFO 队列 + 单一处理循环（`kick`/`runProcessor`）。`chat.send` 立即落库广播并入队，前端不等就返回，可继续发下一条；处理完整个队列才发 `chat.idle`。`chat.stop` 清空未处理队列 + abort 当前。
- **去中心化自动接话**：移除集中式"调度器选谁说"（旧 `dispatcher.ts`，已删）。改为每条消息对每位成员做一次**极短自判决**（`autoTalk.selfCheckSpeaking`，max_tokens=8，输出"要接话/忽略"）→ 愿意者发言。默认沉默；解析失败/模型异常一律视为沉默，绝不打扰也不卡。
- **防失控护栏**：每轮最多 `MAX_SPEAKERS_PER_ROUND=3` 人发言；连锁轮次 = 群设置 `maxRounds`（1~5）；每轮开始**复读群模式**，若已切到 @提及则立即终止整条自动链。显式 @ 仍保证被点名者应答（并从首轮自判决中排除它，避免重复）。
- 旧 `chat.retry` 分支：在 idle 时用独立 ac 直接跑一次，先删掉最后一条用户消息之后的失败/停止回复。


- **重试语义**：OpenAI SDK `maxRetries: 1` + 120s 超时（与设计一致）。用户侧"重试"按钮（`chat.retry`）会删除上一轮失败/停止的消息再重放最后一条用户消息；历史保持只有一条有效回复。
- **管理工具**（`tools/admin.ts`）：只注入给父智能体，与普通工具的区别是需要执行上下文（当前会话 id、调用者）。工具返回值是给模型看的中文。
- **父提示词迁移**：`seed()` 检测到旧提示词（不含 `create_agent`）时一次性升级；用户自定义过的新版提示词不会被覆盖。
- **调度器降级**：调度 LLM 调用失败 = 返回"无人接话"，不打断群聊；决策理由存在系统消息 meta.dispatch，UI 灰色行展示。

## v0.10 CLI 编程智能体后端

- **入口分流**：`runAgentTurn` 顶部按 `agent.backend==='cli'` 转交 `cliRunner.runCliTurn`；其余链路（消息落库、WS 事件、任务卡、停止、用量）与模型 API 完全共用。
- **适配器**：`server/src/cliAgents/{dsh,codex,claude}.ts` 各自实现 `build()`（拼命令行）与 `parseLine()`（各家 JSONL → 统一 `CliParsedEvent`）。未识别事件一律忽略，向前兼容 CLI 升级。Codex/Claude 按公开 stream-json 文档实现，待装好 CLI 后实测校准。
- **工作区**：CLI 进程 `cwd = agent.workspace`（绝对路径，创建/编辑时校验格式，运行前校验存在）。DSH 用 `dsh headless --json --approval-policy never --permission-mode workspace-write`，任务文本走 stdin。
- **会话续接**：适配器解析出的 session id 存 `cli_sessions(conversation_id, agent_id)`，下一条消息带 `--session-id/--resume` 续接；修改 CLI 类型或工作区时清空该智能体的全部映射。
- **角色设定**：CLI 无系统提示参数，首轮把 `systemPrompt` 以 `[角色设定]` 块注入任务文本；续接轮靠 CLI 自身记忆。
- **触发文本**：`lastTriggerText` 取最近一条非本智能体的可见消息（支持用户直接发消息与群里接力/@ 两种触发）。
- **停止**：AbortSignal → SIGTERM，5 秒后 SIGKILL；已产出文本保留（`meta.stopped`）。
- **可用性探测**：`GET /api/cli-backends` 对每个 bin 跑 `--version`（8s 超时），编辑器展示 ✓/✗。
- **已知边界**：CLI 智能体不提供 handoff；群自动接话的"要不要说话"判定仍走主智能体模型，不受后端影响。

## v0.11 主智能体运行模式（会话级）

- **需求**：和主智能体聊天时也能选 CLI + 工作区，像 DSH 打开目录那样直接干活。
- **实现**：`conversations` 增列 `cli_kind` / `cli_workspace`（会话级覆盖，仅 DM）。`runAgentTurn` 顶部：主智能体且本会话 `cli_kind` 非空时，复制 agent 为 CLI 后端走 `runCliTurn`（不改 agent 本身，纯会话覆盖）。
- **切换即重置续接**：`setConversationCli` 改工作区时删该会话 `cli_sessions`（换目录=新任务）；切回模型 API 同样清空，不影响历史消息。
- **API**：`PUT /api/conversations/:id/cli-mode`（kind=null 切回）；`GET /api/cli/workspaces?path=` 浏览目录（列子目录，限 500）；`POST /api/cli/workspaces` mkdir -p 新建。
- **前端**：`RunModeChip` 挂在 Composer（仅主智能体 DM 显示）。芯片显示当前模式+工作区末段；展开可选模型 API / 三个 CLI（带本机可用性探测），CLI 选中后出现工作区输入 + 目录浏览器 + 应用/新建。改模式即时 PUT，会话对象按返回值更新（乐观回滚由 setCliMode 失败提示兜底）。
- **边界**：群聊不提供此开关（群成员各有后端）；CLI 模式沿用 v0.10 的停止/错误/任务卡链路。

## v0.12 工作区权限

- **三档统一模型** `CliPermission`：`read-only` / `workspace-write`（默认）/ `full-access`，优先级：**会话覆盖（主智能体 DM）> 智能体设置 > 设置页全局默认**；生效档位写入 `meta.cliPermission`（透明可查）。
- **各 CLI 映射**：
  - dsh：`--permission-mode read-only|workspace-write|danger-full-access`（+ 恒 `--approval-policy never`）
  - codex：`--sandbox read-only|workspace-write|danger-full-access --ask-for-approval never`
  - claude：`--permission-mode plan` / `--permission-mode acceptEdits --allowedTools Read Grep Glob Write Edit Bash` / `--dangerously-skip-permissions`；任务改走 stdin（--allowedTools 是变长参数，避免吞位置参数）
- **隔离强度差异**（UI 已注明）：DSH/Codex 由自身沙箱强制；Claude 的中间档靠权限模式+工具白名单，约束相对宽松。
- **存储**：`settings.cliPermDefault`（键值）、`agents.cli_permission`、`conversations.cli_permission`（均 NULL=继承）。
- **实测**：继承全局只读时 DSH 写文件被沙箱拒绝（`file access denied under read-only mode`）；会话覆盖为可写后立即成功。

## v0.13 技能（Slash Skills）

- **模型**：技能=命名的指令模板（name/emoji/description/content）。用户在输入框以 `/name 正文` 发送；服务端解析出技能并把其 `content` 注入本轮，指导如何处理这条消息。
- **解析**：`store.parseSkill(text)` 匹配 `^/(\S+)(\s+rest)?$`，命中已存在技能才算技能（否则原样当普通文本）。`chat.send` 里解析：命中的用户消息 `meta.skill=name`、正文取其后内容（空则给一句引导语），队列传正文。
- **注入（两条路径都覆盖）**：
  - 模型 API：`buildChatMessages` 遍历历史时，带 `meta.skill` 的用户消息后紧跟一条 system 注记「【技能：…】…」——放在该消息紧邻处、且每轮都在，保证延续。
  - CLI：`lastTriggerWithSkill` 一并回传技能，`cliRunner.buildPrompt` 把技能说明拼在任务文本前（角色设定之后）。
- **前端**：Composer 监听输入以 `/` 开头且无空格时弹出匹配技能（复用 @ 提及的浮层/键盘交互：↑↓/Tab/Enter 选择、Esc 清空）；选中插入 `/name `。用户气泡带 `meta.skill` 时渲染 ⚡ 技能徽章。
- **管理**：`skills` 表；`/api/skills` CRUD；首次播种 4 个内置（翻译/总结/润色/代码审查，`builtin=1`，用户删除不复活——以"表非空"为已播种标志）。设置页「技能」区可增删改；自定义技能名唯一、限中英文数字下划线连字符 ≤24。
- **边界**：技能仅匹配消息开头的 `/命令`（与 DSH 一致，避免误伤正文里的斜杠）；技能内容计入上下文预算。

## 侧栏工作区按目录分组（v0.13.x 调整）

- 「⌨️ 工作区」不再平铺：按会话绑定的工作区路径分组（`wsPathOf`：主智能体取 `conversations.cli_workspace`，CLI 智能体取 `agents.workspace`），每个目录一个可折叠子组（📁 目录名 + 计数，悬停显完整路径），组内会话缩进、副标题恢复消息预览；普通聊天保持平铺。同目录多会话/不同智能体同目录都会聚到一组。

## v0.13.1 运行模式改为"开局选定、首条消息后锁定"

- 需求：普通聊天开始后不再显示"模型 API"芯片；模式与工作区一旦选定不可改，要改请新建对话。
- 前端 `RunModeChip`：以 store 中该会话消息数判断 `started`；`started && 无 cliKind` → 不渲染；`started && 有 cliKind` → 渲染 🔒 静态徽章（tooltip 说明"新建对话以更换"）。空对话仍是可交互选择器。锁定分支置于所有 hooks 之后（遵守 Hook 顺序）。
- 服务端 `setConversationCli`：会话已有任意消息则拒绝（BAD_REQUEST：该对话已经开始…），双保险防绕过前端。

## v0.13.2 权限独立于模式锁定

- 需求：工作区权限是运行时属性，不应随模式一起锁——拆成独立控件，随时可改。
- 前端 `RunModeChip` 拆出 `PermChip`（🛡 下拉：继承默认/只读/工作区可写/完全访问，显示当前生效值）。已开始的会话渲染 [🔒 模式静态标识] + [🛡 PermChip]；空会话渲染 [模式选择器] +（选了 CLI 时）[🛡 PermChip]。模式选择器内部不再含权限段；apply/createAndUse 透传现有权限避免被重置。
- 服务端 `setConversationCli` 语义细化：started 时先判断本次请求是否改动模式（kind+workspace 与当前一致=没改）——没改则仅更新 cli_permission 放行；改了才拒绝（提示"权限仍可随时调整"）。
- 生效时机：权限在每轮 runCliTurn 现取（agent.cliPermission ?? settings default 链），下一条消息即生效，无需重开 CLI 会话。

## v0.14 CLI 使用 Agent Hub 配置的模型（cliModel）

- 动机：服务器上没配 OPENAI/ANTHROPIC 密钥也能用 Codex / Claude Code——直接复用设置页的供应商。用户的 strata 网关实测同时支持 /v1/chat/completions 与 /v1/messages。
- 数据：`agents.cli_model` / `conversations.cli_model`，值 `"providerId::modelId"`，null=CLI 自身账号。优先级沿用权限链：会话覆盖 > 智能体设置 > 自身账号。解析 `store.resolveCliModel` 现取（改供应商密钥即时生效）；校验 provider 存在且模型在其列表内。
- 注入：`backend.build({ ..., model })`。
  - codex：`exec` 级 `-c model_provider="ah" -c model_providers.ah.base_url=... -c model_providers.ah.env_key="AH_CLI_API_KEY" -c model=...` + 环境变量传密钥（不落命令行）。
  - claude：`ANTHROPIC_BASE_URL`（去掉尾部 /v1，CLI 自己拼 /v1/messages）+ `ANTHROPIC_AUTH_TOKEN` + `ANTHROPIC_MODEL` + `ANTHROPIC_SMALL_FAST_MODEL`。
  - dsh：忽略（自有配置体系），UI 明确提示。
- 语义：模型属于"模式"的一部分——会话开始后随模式一起锁定（modeUnchanged 比较包含 cliModel）；权限仍独立随时可调（PermChip 请求需带上当前 cliModel，避免被误判为改模式）。
- **Codex 0.172 兼容修复**：`codex exec` 无 `--ask-for-approval`（v0.10 起就没人跑通过），改用 `-c approval_policy="never"`；非 git 目录需 `--skip-git-repo-check`。
- 面板流程修复：kind 选择恢复 pending 状态——先填工作区再点 CLI 卡片立即生效；"应用/新建"按 pending 处理，不再误落 dsh。

## v0.14.1 智能体编辑器防误触

- 编辑器弹窗去掉遮罩点击关闭（含 stopPropagation 一并移除）：仅「取消」或保存成功可关闭，避免点错丢失已填内容。浏览器实测遮罩不关、取消可关。

## v0.15 工作区模式显示思考过程

- 通道：`CliParsedEvent` 新增 `thinking`；三适配器解析——dsh `thinking` 事件、codex `item.completed(item.type=reasoning)`（text 或 summary 数组兼容）、claude assistant content 的 `thinking` block。
- cliRunner：累积 `thinkingAcc`（尾部截断 20k）→ 实时广播 `message.thinking {messageId,text}` → 完成/中止时写入 `meta.thinking` 持久化（messages.meta JSON）。
- 前端：store 处理 message.thinking 追加到流式消息 meta；MessageItem `ThinkingCard` 折叠区——仍在思考且无正文时自动展开（"正在思考…"），正文开始输出后收起为可展开条目；位于工具步骤卡之上。
- 普通聊天（模型 API 路径）不受影响：streamChat 未接 reasoning（按需求仅工作区显示）。

## v0.15.1 思考过程改用中文

- 思考文本是模型原始推理流，无法事后"翻译"，只能引导模型用中文推理：
  - 通用：`cliRunner.buildPrompt` 首轮注入 `[输出约定] 请始终使用中文进行思考与回答…`（原先仅在有角色设定时才注入首轮块，现在无角色设定也注入）；CLI 会话记忆会延续到后续轮次。
  - Claude Code 额外每轮带 `--append-system-prompt`（含续接会话，约束更稳）。
- 尽力而为：纯数学/代码类推理中符号与术语仍会夹杂英文，属正常现象。

## v0.16 提问选项（Ask Options）

- 协议：约定式文本块 `<ask>\n问题？\n- 选项…\n</ask>`，多个问题写多段。注入三处：composeSystemPrompt（模型 API）、cliRunner 首轮 LANG_NOTE（全部 CLI）、claude --append-system-prompt（每轮）。共享文案 `ASK_PROTOCOL_NOTE`（prompts.ts）。
- 前端 MessageItem：`splitAsk` 只切分**已闭合**的块（流式未闭合部分按普通文本渲染，闭合瞬间变卡片）；AskCard 解析问题行与 `- ` 选项行，选项按钮点击 → store.send(选项文本) 直接发送（服务端队列天然支持生成中回答），卡片本地切换为"已回答：×"态。
- 与 DSH ask_user 的区别：无工具调用回路，纯文本约定，胜在跨后端通用、零协议侵入；模型不遵守约定时退化为普通文本，无损。

## v0.16.1 多问题收集模式

- AskCard → AskGroup：同一条消息里的所有 ask 块收拢为一组（渲染在首个位置）。
  - 单题：保持"点选项直接发送"的快捷路径。
  - 多题：逐题点选（再点可取消/换），按钮显示进度"已选 n/N"，选齐变「发送回答」，合成一条 `1. 问题：选项` 多行消息发送；发送后各卡片显示已回答态。
- 浏览器实测：3 问卡片 → 逐题选择 → 发送回答 → 用户气泡为合并文本。

## v0.16.2 CLI 模型默认跟随全局

- 用户反馈：服务器上的 CLI 没有"自身账号"可配，默认选项名不副实。
- 语义改为三级：`cli_model = null`（默认）→ 运行时自动取 `settings.defaultProviderId::defaultModelId`；`'self'` → 显式用 CLI 自身账号；`'pid::mid'` → 显式指定。parseCliModel 放行 'self'；resolve 在 cliRunner 现取（设置页改默认模型即时生效，无需动会话）。
- UI：模型下拉首项「🌐 跟随全局默认（供应商/模型名）」；「🔑 自身账号」降为末项高级选项；锁徽章 tooltip 同步显示生效来源。
- 调试设施：cliRunner 增加 AH_CLI_DEBUG=1 门控，把 spawn 参数与原始 stdout 行打到服务日志（排障用）。
- 教训：测试脚本轮询 `!a.streaming` 判完成是错的（MessageDto 无 streaming 字段），曾把"尚未完成"误读成"空回复"；应以 message.completed 事件为准。

## v0.17 工作群聊

- 概念：群聊会话同样可设 CLI 运行模式（此前仅主智能体单聊）。适用于**包含主智能体的任何会话**——`setConversationCli` 的 DM 限制改为"成员里必须有 PARENT_AGENT_ID"（DM/群统一查 group_members）。
- 触发规则：工作群（conv.cli_kind 非空）中主智能体**不参与自动接话判定**（selfTalkLoop 过滤 `cliConv && m.isParent`），只在显式 @ 时经 runChain 走 CLI——与工具型成员同权。其他成员判定照旧。
- 群聊上下文同步：`cli_sessions` 加 `context_upto` 水位列；`store.groupBriefingForCli(conv, agent)` 取"上次进场之后"的消息（排除 system 与自己的发言），格式化为【群聊近况】+【给你的任务】拼进 userText（runner 两个 CLI 分支统一经 withGroupBriefing）。水位在构建时推进，执行期间新消息留给下次；无行时先插占位行（getCliSession 空串按 null 处理）。
- 建群锁定 bug 修复：模式锁的"已开始"判定排除系统消息（建群会插"加入"系统行，否则新群永远设不了模式）。
- UI：NewGroupDialog 加群类型二选一 + CLI/路径/权限设置（工作群自动把主智能体拉进群）；createGroup 返回创建的会话供链式 setCliMode；Composer 运行模式芯片条件放宽为"成员含主智能体的任意会话"；侧栏 wsPathOf 对带 cliKind 的群直接归目录组。建群对话框同样去掉遮罩关闭。

## v0.17.1 建群对话框引擎选择降噪

- 用户反馈两连：①工作群为何要选 CLI → 三按钮收进「执行引擎：DeepSeek Harness [更换▾]」紧凑行；②澄清概念——群成员本来就各用自己的后端发言（实测同群 A=DSH、B=Claude 各自应答，meta.model 正确），工作群的引擎只为主智能体配置。文案改为「主智能体的执行引擎」并注明其他成员用各自配置。

## v0.18 群工作区共享读取（模型成员只读文件工具）

- 需求：群成员应能访问工作群的工作区。模型成员没有文件系统，给它三个只读工具。
- `server/src/tools/wsFiles.ts`：ws_list / ws_read / ws_search —— 由 runner 在"会话设置了 cli_workspace"时动态注入（不进全局注册表/编辑器）；路径 resolve 后强制在工作区内（越狱拒绝）；读 8k 截断可分页（from 行号）、二进制识别、搜索跳过 node_modules/.git 等有界遍历。
- 系统提示：composeSystemPrompt 增加【群工作区】段（目录路径 + 只读承诺 + "要改文件交给主智能体/CLI 成员"），buildChatMessages 从 conv.cli_workspace 传入。
- 分发：runner 工具循环按 WS_TOOL_NAMES 分流到 runWsTool(name, args, wsPath)。
- 设计边界：只读避免与 CLI 写冲突；主智能体在 CLI 模式走的是自己的执行器不经过这里（无递归）。
- 实测：工作群内 @书生 "notes.txt 第三行暗号" → 调用 ws_read → 答出"青柠布丁"。

## v0.18.1 锁旁「＋ 新会话」（同配置重开）

- 需求：模式锁定后想重开——群应"成员不变、配置不变"地新建会话。锁徽章行加「＋ 新会话」按钮。
- `store.newSessionLike(convId)`：群→createGroup(原标题, 原成员)；单聊→createDm(同对象)；若源会话有 cli 模式则 setCliMode 复制 kind/工作区/权限/模型；打开新会话并 refreshStatic。新会话未开始，模式仍可微调。
- 一致性修复：前端 RunModeChip 的 `started` 之前把系统消息（建群/成员进出）也算作已开始，与后端锁（已排除 system）不一致，导致复制出的新群直接显示锁。改为只数非 system 消息。

## v0.18.1 调整：「＋ 新会话」移到输入框工具行

- 按反馈从锁徽章行移出，改为与 📎 并排的 ＋ 图标按钮（位于 📎 左侧，样式一致）；任何会话可用（群=同成员同配置复制，单聊=同对象新会话，带工作区模式则一并复制）。锁徽章行恢复为 锁+权限 两项。

## v0.18.2 修复：@主智能体 无响应（工作区不存在 + 错误被吞）

- 根因链：用户建工作群填了不存在的目录 → runCliTurn 在「创建消息之前」抛 CLI_WORKSPACE → finishFailed 因 messageId 为 null 直接返回，不落库不广播 → 界面完全静默，看起来像"没理人"。
- 修复1：工作区目录不存在时自动 `mkdir -p`（用户配置的目录，创建是合理预期）；仍失败才报错。
- 修复2：finishFailed 兜底——若消息尚未创建，先 insertMessage（含 error meta）再广播 message.new + message.error，任何前置失败都必须在聊天里可见。
- 实测：用户「工作群」@主智能体 → 目录自动创建 → 主智能体正常应答。

## v0.18.3 回复底注改短标签

- 需求：底注别刷长模型 id；用提供商名指代模型，引擎后接实际来源。
- 前端 MessageItem 底注规则：模型 API 消息显示 `meta.provider`（即提供商名，如 strata）；CLI 消息显示 `meta.model`（引擎标签，带网关时 `Claude Code · strata`）。
- cliRunner 的网关标注从 `引擎 · 模型id` 改为 `引擎 · 提供商名`（resolveCliModel 顺带返回 providerName）。meta.model 原始值仍入库供统计。
- 已知边界：dsh CLI 的模型由它自身 profile 决定、事件流不上报。（v0.18.4 已解决，见下）

## v0.18.4 dsh 底注接上供应商

- 上一版说"dsh 的模型探测不到"，收回：`dsh --profile headless --dump-config` 会打印组合后的配置树，`agent-default-model` 节点带 `provider:`/`model:`。
- cliRunner 加 detectDshProvider()：execFile dump-config → 正则取 provider（进程内缓存一次，失败静默 null 不影响主流程），dsh 底注变为 `DeepSeek Harness · deepseek-official`。
- 注意：profile 名与适配器启动参数一致（`dsh headless` = profile headless）。

## v0.19.0 DSH 走 Agent Hub 网关（compose 去 key）

- 需求：compose 里硬编码的 DEEPSEEK_API_KEY 删掉，DSH 只用 Agent Hub 里配置的模型出口。
- 探测：dsh-llm-deepseek 读 `DEEPSEEK_BASE_URL`（Anthropic Messages 协议端点）；dsh-llm-deepseek-api-key 的凭据 ref 默认读 `DEEPSEEK_API_KEY`。strata 网关支持 Messages（Claude 已在用），故 base 取 provider.baseUrl 去尾 /v1，与 claude.ts 同款处理。
- 模型 id：provider 路由不变（deepseek-official），仅换 model——用 `--patch <file>` 覆盖 agent-default-model 行。**patch 方言要点**：config 整行替换、必须重述全部必填字段（provider+model）；`--patch` 必须放在 profile 名之后（`dsh headless --patch x.yml ...`，放前面报 "--profile <name> is required"）。patch 文件按模型 id 哈希写 /tmp，幂等复用。
- 统一化：cliRunner 不再豁免 dsh 的模型解析（显式>全局默认>self 链路三家一致）；RunModeChip 的 dsh"不跟随"提示移除，模型下拉三家通用；选「自身账号」(self) 时不注入，dsh 回退自身配置（探测供应商标注仍显示）。底注：有网关 → `DeepSeek Harness · strata`。
- compose：删 DEEPSEEK_API_KEY 行（备份 docker-compose.yml.bak-with-dsh-key）。
- 实测：无 key 环境下 dsh DM 正常应答，底注 `DeepSeek Harness · strata`。

## v0.19.1 建群对话框可选已有工作区

- NewGroupDialog 工作区输入框旁：①「已有：」快捷 chips（去重收集所有会话 cliWorkspace + CLI 智能体 workspace，最多 6 个，点击填入）；②「📁 浏览」内嵌目录浏览器（复用 /api/cli/workspaces，进入/双击选中/选择当前目录），与运行模式芯片同款交互。

## v0.19.2 群设置邀请改多选弹窗

- GroupDrawer：移除内联「邀请智能体」下拉（单个邀请），标题行右上角加「＋ 邀请」按钮 → 弹窗多选（排除已在群成员），「确认邀请（n）」逐个调用 inviteMember 后统一 toast；无候选人时按钮禁用。

## v0.20.0 工具调用审批（人在回路）

- 需求：敏感操作"需要我允许才能下一步"。范围=模型 API 工具回路（CLI 内部动作无法中途暂停，由其权限档位护栏覆盖）。
- 协议：`approval.request`（服务端→，含 approvalId/conversationId/messageId/agentName/tool/argsBrief）+ `approval.respond`（←，decision: allow|always|deny）+ `approval.resolved`（超时撤销用，timedOut 标记）。
- 服务端：hub.requestApproval 返回 Promise（Map<id,cb> 等待池，5 分钟超时自动拒绝并广播 resolved）；runner 工具循环执行前设闸门——APPROVAL_GATED(web_fetch/ws_*) ∪ ADMIN_NAMES 且设置开启且未"本会话总是"时等待决定；deny → 以"用户拒绝，勿原样重试"作为 tool 结果回给模型（继续对话不报错）。always = 进程内 Set(`${convId}:${tool}`)，重启失效。
- 设置：`requireToolApproval` 默认开（getSetting!=='0'）；设置页复选框。
- 前端：approvals 按 approvalId 存 store；消息流中 messageId 匹配处渲染 ApprovalCard（琥珀色卡片，工具中文名映射：内置 dict + /api/tools 元数据兜底）；message.completed 不清（同一条消息可能有后续工具轮），超时/响应即移除。
- 实测：允许路径（create_agent 被拦→批准→执行）；拒绝路径（web_fetch 被拒→模型回复"你取消了该操作"并给出 <ask> 选项，未重试）；UI 卡片渲染与三按钮齐全。

## v0.20.2 恢复：工作群必含主智能体

- 讨论后定案：群工作区的语义是"主智能体的手"，没有手就不该有工作区 → 建群对话框选「工作群聊」时自动勾选主智能体并禁用其复选框（不可取消），徽章提示"工作群必含·已自动加入"；切回普通群解除锁定。后端 setConversationCli 的 hasParent 校验保留。

## v0.20.3 模式面板支持选已有工作区

- RunModeChip 工作区路径输入框下加「已有：」快捷 chips（与 v0.19.1 建群对话框同源：会话 cliWorkspace + CLI 智能体 workspace 去重，最多 6 个），点击填入输入框，仍需「应用」才生效。

## v0.21.0 技能随镜像可用（godot / comfyui-pro 工具链内置）

- 背景：把 DSH 侧技能（godot、connect-my-pc、game-dev、comfyui-pro）导入 Agent Hub 技能库后，逐一核对环境差异并适配。
- 镜像：Dockerfile 增装 openssh-client + python3；`tools/` 目录随镜像分发——godot/godot-shot/godot-export（密钥查找泛化为 /opt/ah-secrets → 原路径）进 /usr/local/bin，comfyui-pro 脚本+workflows 进 /opt/ah-tools/comfyui-pro（脚本用 parents[1] 定位 SKILL_DIR，必须保持 scripts/ 层级）。
- 服务器 compose（备份 .bak-skills）：agent-hub 挂载 godot 私钥（ro）+ STRATA_API_KEY 从 /data/docker/pro/.env 注入（600 权限、属主 jiage——root 属主会让 compose 报 permission denied）；godot 容器加挂 agent-hub workspaces 到 /workspaces（同路径挂载，wrapper 的 cd $(pwd) 才能两边一致）。
- 技能文本修正：godot 补"工程必须在 /workspaces/ 下"；comfyui-pro 路径改 /opt/ah-tools/...（并说明 STRATA key 已注入）；connect-my-pc 整篇重写为"Agent Hub 就跑在我电脑上"的环境速览（能力边界 + 局域网服务表）；game-dev 补 Agent Hub 环境段。
- 实测：容器内 godot --headless --version → 4.7.2.stable；comfyui_pro.py --list → 22 工作流；主智能体 /godot 技能端到端建工程 + 真实截图 out.png。

## v0.22.0 后台任务（run_bg / bg_status + 完成通知）

- 需求：对标 DSH 后台任务——comfyui-pro 这类几分钟的生成不该占着回合干等。
- `server/src/tools/runBg.ts`：内存任务表（id/label/command/cwd/tail/exit），/bin/sh -c 起子进程，cwd=会话工作区（无则 /workspaces）；输出环形尾 4KB；30 分钟超时 SIGKILL；保留最近 20 条已结束任务。完成/失败/超时 → pushSystemMessage 到会话（含提交人与输出尾部），前端零改动（系统消息已渲染）。
- 注入：模型路径恒定提供两个工具；run_bg 加入审批闸门（BG_GATE），bg_status 免审批。系统提示加【后台任务】段引导"长任务提交后先回复用户"。
- 边界：任务表在内存，服务重启清空（运行中子进程随容器终止）；CLI 模式不经过这里（dsh 自带作业系统）。comfyui-pro 技能文本已补"长任务走 run_bg"。
- 实测：书生 run_bg sleep 8 → 审批卡片 → 立即回复"已提交 bg-…" → 8 秒后系统通知 ✅ 含输出尾部。

## v0.22.1 修复：Codex 在容器内执行命令必炸（bwrap 权限）

- 症状：Codex 模式跑任何 shell 命令报 `bwrap: Creating new namespace failed / bwrap: No permissions to create a new namespace`；纯聊天正常（不进沙箱），一执行命令就失败。
- 根因：Codex 0.172 在 Linux 上用自带 bwrap（vendor/.../codex-resources/bwrap）做命令沙箱；需要创建用户/挂载命名空间。agent-hub 容器默认无 CAP_SYS_ADMIN，且 Ubuntu 24.04 `kernel.apparmor_restrict_unprivileged_userns=1` → 拒绝。cap_add SYS_ADMIN 只解决命名空间（接着报 Failed to make / slave），最终 compose 给 agent-hub 加 `privileged: true`（局域网个人服务器，容器本就挂载工作区，可接受）。
- 验证：bwrap echo OK；真实链路：Codex 模式 DM "创建 sandbox-proof.txt" → 文件落盘、回读校验、底注 Codex CLI · strata。
- run_bg 边界说明：后台任务工具只注入模型 API 路径；CLI 模式各有原生工具（dsh 自带作业系统），用户点名 run_bg 时 CLI 会如实说没有——修复沙箱后 CLI 能正常跑长命令（前台执行，可停止）。

## v0.23.0 技能分级：基本技能自动注入 + 群技能

- skills 加 is_basic；group_settings 加 skill_ids(JSON)。
- 基本技能（seedBasicSkills 按名字幂等播种，删了重启会回来、不可删除）：🛰️后台任务（原 context.ts 硬编码的【后台任务】段迁入）、🗺️先计划后执行、❓先澄清再动手、🤝诚实与边界、📦交付规范。
- 注入：`store.injectedSkillText(convId)` = 全部基本技能 + 本群勾选的群技能；模型路径 composeSystemPrompt 拼入，CLI 路径 buildPrompt 首轮拼入（续接轮靠 CLI 会话记忆）。
- 群技能：updateConversation 支持 skillIds（只允许非基本，上限 10）；api PATCH 透传；GroupDrawer 群设置加勾选区；ConversationDto.group 带 skillIds。
- 前端：/ 菜单过滤 isBasic；设置页分「基本技能（不可删）/其他技能」两段。
- 实测：群勾代码审查后发裸代码 → 回复自带 🔴 分级格式；/后台 不出现在斜杠菜单；5 条基本技能带徽标只读展示。

## v0.24.x 后台任务面板 + 侧栏工作区菜单 + 智能体分类 + 跨区审批

- v0.24.0 后台任务可视化：`bg.update` WS 事件（启动/退出/运行中 3s 节流推送 tail 1.5KB）；GET /api/bg-tasks?conversationId=；前端 bgTasks 按 id 存 store（openConv 拉取合并），ChatView 头部 BgTasksPanel：🛰️ 徽标（运行中计数+脉冲点）、下拉列表（状态图标/耗时秒级刷新/命令/展开输出/清除已完成）、完成 toast（running→终态转移时触发，避免重复）。任务不阻塞聊天（run_bg 本就异步）；完成通知双通道（系统消息 + toast）。
- v0.24.1 批量：
  - 侧栏工作区分组：数量改「⋯」菜单（重命名=workspace_meta 表存别名，显示 alias||basename；删除=批量删该路径下会话，磁盘文件不动）。
  - 智能体页分类 Tab（全部/角色/工具/已归档，带计数；主智能体始终不在列）。
  - 跨工作区审批：runner 对 run_bg 解析命令中的绝对路径，若引用本会话工作区之外且生效权限≠full-access → 强制审批（无视全局开关），审批卡片附 ⚠️ 路径提示。
  - 设置页技能区只列其他技能（基本段落移除，说明文字指路）；群技能从内联复选改为群设置头部「⚡ 技能(n)」按钮 → 多选弹窗 → 确定（上限 10）。

## 群成员上下文说明 + CLI 群认知补全

- 上下文=整个群的聊天（不是各说各的）：模型成员每轮拿全群最近 50 条（含群事件），自己的发言以 assistant 角色、他人以 user 角色加"（成员·名字）/（用户·真人）"前缀，系统提示配【群聊环境】（群名/名单/归属规则）；长会话走记忆压缩。
- CLI 成员（工作群主智能体）：自身 CLI 会话记忆 + 全群增量简报（groupBriefingForCli，自上次发言后所有人说的，排除自己）。缺群名/名单/规则 → withGroupBriefing 现在每轮前置【群聊环境】短说明（store.groupMemberNames 出名单，自己标注"这是你自己"）。
- 实测：认知测试群 @主智能体 "你在哪个群里？都有谁？" → "我在群聊「认知测试群」里，成员有主智能体（我）和书生。"

## v0.24.2 群内长按头像 @ 提及

- `web/src/useLongPress.ts`：pointerdown 450ms 触发（移动>12px 取消、右键菜单屏蔽、支持 navigator.vibrate 反馈）。
- 桥接：`mentionAgent(name)` 广播 window CustomEvent `ah-mention`；Composer 监听后在 textarea 光标处插入 `@名字 `（selectionStart 定位，无光标则追加），focus + autoResize。
- 挂点：MessageItem 智能体头像（仅群聊，isGroup 从 store 判定）+ GroupDrawer 成员列表头像（用户自己的行不挂）。
- 实测：群设置长按主智能体头像 → 输入框出现 `@主智能体 `。消息头像同机制（同群有历史消息时生效）。

## v0.25.0 图片理解（看图）

- 发现：后端 toMultimodal（markdown 图片→data URL parts）与前端 ZoomImg 早已存在，唯独 Composer 把附件插成 [链接] 而非 ![图片]，导致多模态通道从未被触发。
- 打通：Composer 对 png/jpe?g/gif/webp/bmp 插入 `![name](/uploads/…)` → 自己气泡渲染缩略图（ZoomImg 可放大）→ buildChatMessages(withImages) 把用户消息转 image_url parts（≤MAX_IMG_BYTES，历史消息同样生效）。
- 开关：providers.vision（默认 1；设置→提供商→"📷 模型支持图片"复选框）。关闭时图片保持纯链接不传给模型。resolveModelForAgent→runner 传 withImages=Boolean(provider.vision)。
- CLI 模式：沙箱看不到 /uploads 路由 → cliImageNote 把图片引用翻译成"容器内绝对路径请直接打开"提示（dsh/codex 自己能读文件）。
- lastTriggerWithSkill 附带 meta.attachments（预留）。
- 实测：四色象限 PNG（红绿蓝黄）→ 书生经 strata 网关完全答对。

## v0.26.0 智能体广场（基本技能）

- 问题：CLI 模式主智能体没有 list_agents 管理员工具（那套工具只在模型路径注入），首prompt 也无名册 → "看不到其他智能体"。
- 方案演进：先做了"代码注入名册到 CLI 首轮"，与用户讨论后改为**基本技能「🏪 智能体广场」**——不写死名单，教方法：`curl -s http://127.0.0.1:8787/api/agents`（模型对话用 web_fetch 同地址），过滤 archived。代码注入已回退。优点：用户可编辑、模型/CLI 通吃、名册永远实时。
- 镜像：apt 层加 curl（CLI 智能体常用；此前只有 wget 都没有）。
- 实测：DSH 模式主智能体被问"除了你还有哪些智能体"→ 自行 curl → 完整列出 15 个成员。

## v0.26.1 修复：触屏上"消失"的按钮（hover-only 陷阱）

- 症状：手机上智能体卡片的 聊天/编辑/归档 不见了。
- 根因：按钮样式 `opacity-0 group-hover:opacity-100`——触屏无 hover 态，永远隐藏。同类还有侧栏会话行的 ✕ 与群成员移除的 ✕（`hidden group-hover:block`）。
- 修复：三处全部改为常驻可见。教训：这个项目的主战场是手机浏览器，任何 hover 才出现的控件都等于没有；新 UI 一律默认可见，用颜色/尺寸表达层级。

## v0.27.0 侧栏「网页」面板（工作区 HTML 一键打开）

- 需求：主智能体常生成 HTML 作品（鹈鹕骑行动画等），用户没处点开看。
- 服务端：GET /api/ws-html 递归扫 /workspaces 的 .html/.htm（深度≤4、跳过隐藏/node_modules 等、4000 条目预算、mtime 倒序取前 100）；GET /ws-view/* 内嵌文件服务——路径 normalize 后必须落在 /workspaces 内（越狱 404），MIME 白名单（html/图片/音视频/字体/wasm/gltf 等，页面相对资源同前缀可解析），≤50MB。
- 前端：侧栏底部「🌐 网页」→ WebPagesModal（列表：名称/目录/相对时间/大小 + 关键词过滤 + ↻ 重扫），点击 window.open('/ws-view'+encodeURI(path))。
- 实测：面板列出 pelican-bicycle.html 与 godot 的 index.html；鹈鹕页在新标签完整渲染（含滑杆交互）；/../etc/passwd 越狱返回 404。

## v0.27.1 消息复制按钮

- 用户与智能体的每条消息（非流式、有内容）时间旁常驻「⧉ 复制」；成功变"✓ 已复制"并 toast。
- http 非安全上下文无 navigator.clipboard：三级兜底 = clipboard API → 隐藏 textarea + execCommand('copy') → window.prompt 展示文本手动复制。headless 测试环境三者中前两者均不可用（无剪贴板集成），真实手机浏览器 execCommand 可用。
- 教训延续：不依赖长按选择（触屏+http 下不可靠），显式按钮常驻。

## v0.28.0 富媒体消息：代码块复制 + 文件卡片 + 右侧预览抽屉

- 需求：回复里的代码要能框选复制；提到的图片/视频/音频/网页/文档用卡片展示，点击右侧栏内嵌预览（图放大、音视频播放、网页文档直接展示）。
- 代码块：ReactMarkdown `pre` 换 CodeBlock——border + 右上角 ⧉（取 innerText 去尾换行，复用 copyText 三级兜底）。
- 文件识别：linkifyFiles() 把正文裸路径 /workspaces /uploads /app/server/data/uploads + 反引号包裹的，转成 `[路径](file:<encodeURI>)` 特殊链接；react-markdown 加 `urlTransform={(u)=>u}`（默认会清洗 file: 协议导致 href 空——这是首轮不显示的根因）。
- SmartAnchor（a 组件）：file: → FileChip 卡片（图标按扩展名 + 文件名 + "预览›"）；普通链接新标签打开。已有 markdown 图片/链接用 `(?<!\]\()` 负向后顾避免二次包裹。
- FileViewerPanel（挂在 ChatView）：读 store.viewer；按 kindOf 分渲染——image→ZoomImg(openLightbox)、video/audio→controls 自动加载、html/pdf→iframe(sandbox allow-scripts same-origin)、md/txt/json…→fetch 后 md 走 ReactMarkdown 其余 pre、其它→兜底外链。顶栏：名称、↗新标签、✕关闭。
- 用户气泡：splitWithChips() 纯文本版（不渲染 markdown，保真）同样识别路径成卡片。
- 实测：与主智能体会话里 pelican-bicycle.html → 🌐 卡片 → 点击右栏 iframe 渲染出鹈鹕动画（截图确认）。

## v0.28.1 侧栏精简 + 打赏

- 侧栏底部移除「🌐 网页」入口与版本行（WebPagesModal 组件保留但不再挂载；网页预览走消息卡片/ws-view）。
- 设置下方新增「☕ 打赏」→ TipModal：双码并排（/tips/alipay.webp、/tips/wechat.webp，web/public/tips/ 静态资源），文案"您的打赏就是持续更新的动力 ❤️"，点二维码 openLightbox 放大。

## v0.28.2 预览抽屉可拖拽调宽

- FileViewerPanel 左边缘 2.5px 手柄（cursor-col-resize、touch-none 兼容触屏）；pointerdown 后跟踪 window pointermove：width=innerWidth-clientX，clamp [300, innerWidth-60]，上限 96vw。
- 松手存 localStorage(ah.viewerW)，下次打开恢复；默认 min(640, 92vw)。
- 实测：拖拽 640→888px 即时生效并持久化。

## v0.28.3 预览抽屉移除"在新标签打开"按钮

- 按用户要求去掉头部 ↗，只留名称 + ✕ 关闭（浏览器系统菜单里仍可打开）。实测按钮消失、关闭正常。

## v0.29.0 CLI 权限：默认改「完全访问」+ 受限模式诚实提示

- 用户疑问："需要权限为什么不弹让我允许？"——根因：dsh headless 的审批策略 ask 是"委托给已注册应答者，无人应答=fail-closed 拒绝"，无头模式没有接人工应答的通道（读了 DSH 源码 docs/subsystems/approval.zh.md 确认）；受限档位下越界操作被确定性地自动拒绝，模型只能看到"被拒绝"。
- 决策：容器本身就是隔离边界，受限档位在容器内只会造成"默默失败"。默认档位 workspace-write → **full-access**（store 默认、cliRunner 回退、RunModeChip 回退、设置页显示回退、线上设置已改）。档位保留可选手动收紧。
- 补偿：受限模式下每轮任务追加【沙箱提醒】——越界会被自动拒绝、没有人工审批，需要权限时明确引导用户点运行模式切「完全访问」，不要反复重试。设置页说明同步更新。
- 实测：新 DSH 会话读 /root/.bashrc（旧默认下必被拒）→ 成功读取并复述内容。

## v0.30.0 CLI 模式的后台任务改走 HTTP 通道

- 症状：主智能体（DSH CLI）"提交后台任务 bash ah-…"后石沉大海。根因：Agent Hub 的 CLI 是一轮一个 dsh headless 进程，进程自带的后台任务随进程退出被杀、通知无人送达。run_bg 工具只存在于模型路径。
- 方案：POST /api/bg-run?conv=<id> {command,label} —— hub 侧复用 runBgTool（同引擎：30min 超时/输出尾/系统通知），cwd 取会话工作区；agentName 默认"主智能体（CLI）"。
- 注入：cliRunner spawn 时给子进程 env 加 AH_API=http://127.0.0.1:8787、AH_CONV_ID=会话id；「后台任务」基本技能（种子+线上）改写：CLI 模式禁用自身进程后台任务，改用 curl -X POST "$AH_API/api/bg-run?conv=$AH_CONV_ID"。
- 实测：DSH 会话"把 sleep 6 && echo 后台通道OK 放后台"→ 立即回执 bg-mx5s1o5n-3mi3 → 6 秒后系统通知 ✅ 含输出尾部。

## v0.30.1 后台任务通道推广到所有智能体

- 模型成员：本就有 run_bg 工具（审批+通知齐全），无需改动。
- CLI 成员：子进程 env 增 AH_AGENT_NAME；POST /api/bg-run 的 agentName 取请求体/?agent（不再写死"主智能体（CLI）"）。"后台任务"技能（种子+线上）补充：-d JSON 附带 agentName=$AH_AGENT_NAME，通知显示真实提交人。
- 实测：bg-run 带 agentName=测试代理X → 系统通知"提交人：测试代理X" ✓。

## v0.30.2 新建/编辑智能体可选工作区（WorkspacePicker）

- 新组件 WorkspacePicker.tsx：手输路径下方「📂 浏览选择目录…」→ 最近使用 chips（会话∪CLI智能体的既有工作区，去重≤8）+ 服务器目录浏览（上层/进入/✓选这个，走 GET /api/cli/workspaces）。
- 接入 AgentsPage CLI 表单的工作区输入框。运行模式面板/新建群里的旧选择器不动（已工作）。
- 实测：新建智能体→CLI→浏览：最近 2 项、目录 5 个、进入/上层/选这个均正常，选中回填输入框。

## v0.30.3 工作区路径提示纠偏

- 用户问"要不要加 /home/dsh/ 前缀"——不需要：智能体在 agent-hub 容器内运行，表单/选择器面对的都是容器路径（/workspaces ↔ 宿主机 /data/docker/pro/agent-hub/workspaces）；/home/dsh 是 deepseek-harness 容器的路径体系，那里根本没有。
- 表单 label 改为明确说明容器路径与宿主对应关系。

## v0.30.5 修复：新建 CLI 智能体"无法保存"

- 复现：点「CLI 编程智能体」卡片只设 backend=cli，不选具体后端时 cliKind 为空 → 保存按钮禁用且无任何提示，用户以为坏了。
- 修复：①点 CLI 卡片自动选中第一个可用后端（探测未返回时兜底 dsh）；②保存按钮禁用时在旁边显示琥珀色原因提示（缺名称/后端/工作区/系统设定）。
- 实测：只点 CLI 卡片 → DeepSeek Harness 自动高亮、填工作区后保存直接成功。

## v0.31.0 收藏（智能体 + 技能）

- agents/skills 各加 favorite 列；listAgents 排序 is_parent DESC, favorite DESC, created_at；listSkills 排序 is_basic DESC, favorite DESC, created_at。
- 端点：POST /api/agents/:id/fav、/api/skills/:id/fav {on}（store.setAgentFavorite/setSkillFavorite）。
- UI：智能体卡片名字行右侧 ☆/★（ml-auto）；技能条目按钮组前置 ☆/★；/ 菜单收藏项名字带 ★ 前缀（顺序由服务端保证）。前端 toggleAgentFavorite/toggleSkillFavorite → API → refreshStatic。
- 实测：收藏末位智能体→置顶带实心星→还原；收藏 /翻译 → 技能区第一位 → 还原。

## v0.31.1 归档 → 彻底删除

- 用户反馈归档功能没用还有"已归档"tab 碍事——去掉 tab，卡片按钮改红色「删除」。
- store.deleteAgentHard：主智能体拒绝；dm 成员关系 → 整段会话删除（复用 deleteConversation）；群成员 → 仅移除成员行；cli_sessions 清理；删 agents 行。API DELETE /api/agents/:id 从 archiveAgent 改指向 deleteAgentHard（archiveAgent 保留给管理员工具）。
- 前端确认文案写明后果（单聊含消息、群身份一并移除，不可恢复）。
- 实测：建测试智能体+单聊 → DELETE → 智能体与会话均不存在。

## v0.31.2 设置页 Tab 化 + DSH 模型选择器解锁

- SettingsPage 顶部加四个 tab（models/cli/skills/usage），六个区块按主题归组条件渲染：模型=全局默认模型+提供商；工作区=CLI默认权限+工具审批；技能=SkillsSection；用量=UsageCard。删除"M1–M5"脚注。
- 遗留修复：智能体表单的模型下拉此前条件 `cliKind !== 'dsh'`（DSH 不支持网关时代的限制），v0.19 起 dsh 也能走 Agent Hub 供应商——条件放开为所有 CLI 后端统一显示（跟随全局/指定供应商/self）。
- 实测：四个 tab 各自只显示归组区块；新建 CLI 智能体（含 DSH）能看到模型下拉。

## v0.32.0 后台任务：通知卡片化 + 谁提交谁自动跟进

- 通知消息：pushSystemMessage 带 meta={event:true, bg:{id,st,label,secs,exit,by,tail}}；文本正文保持人读格式（群上下文/旧客户端兼容）。MessageItem 检测 meta.bg 渲染 BgNoticeCard：状态图标+标签+耗时+提交人一行，"详情▼"展开输出尾部（pre，max-h-56）。
- 自动跟进：runBg 完成处调 hub.followUpBackground(convId, agentId, label, head)；Hub.startBgFollow 若会话空闲→直接 runAgentTurn 提交者（inputOverride=通知原文+处理指令；忙则跳过，通知已入历史 event:true 会进模型上下文）。
- runAgentTurn 新增 inputOverride（非用户消息驱动的回合）；runBgTool ctx 增 agentId：runner 传真实 agent.id，api bg-run 解析 body.agentId>会话应答者。
- 关键坑：CLI（dsh headless）会话历史里**没有** Agent Hub 的系统通知——inputOverride 必须携带通知全文（含输出尾部），否则智能体"看不到结果"只会说"通知未附带输出"。第一版漏了，已修。
- 实测（DSH 全链路）：提交→即时回执→卡片(done)→主智能体自动核对并汇报"输出：标记ABC123，与预期一致"；浏览器验证卡片渲染/展开尾部 ✓。

## v0.32.1 灯箱交互简化：点图即关、去 Esc

- 痛点复现：图片铺满视口时"点击空白处"根本点不到，Esc 手机上没有——等于关不掉。
- 改法：Lightbox 只保留"点击任意位置（含图片本身）关闭"；移除 Esc 监听与底部提示条（"查看原图"链接也去掉——灯箱加载的一直就是原图文件，只是按视口缩放显示）。
- 侧边栏预览/聊天气泡/打赏二维码走同一 openLightbox(url)=原图，行为统一：看大图→再点一下=关。
- 实测：开灯箱✓ 提示已移除✓ 点击图片即关闭✓。

## v0.32.2 修复：file:// 链接被二次替换导致图片无法预览

- 现象：智能体输出 `[xxx.png](file:///workspaces/…/xxx.png)`，预览抽屉标题带尾随 `)`、提示"此类预览不支持内嵌预览"。
- 根因两层：①linkifyFiles 的裸路径正则把 `file:///workspaces/…` 里的路径段又匹配一次，替换后产生嵌套坏 markdown，`)` 被卷进文件名 → 扩展名识别失败；②SmartAnchor 对 `file://` 只 slice(5)，留下 `//workspaces` 双斜杠，URL 映射失效。
- 修复：RAW_RE 两个分支加 `(?<![\w/:])` 前视（路径前是单词字符/斜杠/冒号即处于 URL 内，跳过）；SmartAnchor 去协议后 `replace(/^\/+/,'/')` 归一为单斜杠绝对路径。
- 实测（原始事故消息）：无尾括号、抽屉标题正确、图片真实渲染（naturalWidth>0）。

## v0.33.0 输入框粘贴图片

- textarea onPaste：clipboardData.files 里的 image/* → 走既有 onPickFile（上传→附件条缩略图→随消息发送，模型侧 toMultimodal 看图）。
- 无名/默认名（image.png 等）自动改名为 粘贴图片_HHMMSS[_n].png；支持一次多张；纯文本粘贴不受影响（无 image 文件时不 preventDefault）。
- 手机端长按粘贴同样生效（走同一 paste 事件）。
- 实测：合成 ClipboardEvent（canvas 生成 PNG）→ 附件条出现缩略图、命名规则正确。

## v0.33.1 DSH 工作区模式支持看图（模型能力声明）

- 现象：主智能体（dsh）收到图片路径后回答"模型不声明图像输入"。排查：strata 网关 /health images:true，且直接用 OpenAI 协议带 image_url 问同一模型——能正确描述图片。**能力在，声明缺**：dsh 的内置模型目录没有自托管模型，缺省按 text-only（node_modules/@deepseek-ai/dsh-llm-deepseek 类型：DeepSeekCatalogModel.inputModalities）。
- 尝试：llm-deepseek.modelOverrides.<id>.inputModalities —— patch 应用但运行时不生效（modelOverrides 只叠加目录内已知模型）；models: 显式声明整条模型 —— 生效，能准确描述图片。
- 实现：resolveCliModel 返回 provider.vision 与按模型配置的 contextWindow；dsh 适配器写 patch 时追加 `- id: llm-deepseek config.models[-id/name/contextWindow?/inputModalities:[text,image]|text]`。
- E2E：DSH 会话发含 /uploads 图片的消息 → 主智能体准确描述图中内容（猫耳 Coser）✓。

## v0.33.2 智能体列表列数随页面宽度自适应

- 原固定 grid-cols-2 + 外层 max-w-3xl(768px)：宽屏上卡片巨大、右侧全空。
- 改：列表 grid → repeat(auto-fill,minmax(290px,1fr))；页面容器 max-w-3xl → max-w-[1440px]（两处要一起改，只改 grid 会被外层宽度卡死——实测教训）。
- 实测：1279px 视口 3 列、620px 容器 2 列、手机 1 列、2053px 宽屏 4 列。编辑弹窗内的两列小表单不受影响。

## v0.34.0 技能句中调用

- 客户端：slashQuery 从"整条消息以 / 开头"改为**基于光标位置**——光标前形如 `(空白或行首)/词` 即出菜单；选中后就地替换该 /词 片段并把光标放回其后；textarea 挂 onSelect/onKeyUp/onClick 跟踪光标。
- 服务端 parseSkill：`(?:^|\s)\/name(?=\s|$)` 任意位置匹配（`[^\s/]+` 避免吃掉路径），命中标记从正文移除、其余保留。
- 实测：输入"帮我把这段改正式一点 /翻译…"→菜单弹出；消息落库 skill=翻译、正文去掉标记、内容完整。

## v0.34.1 文件链接可预览性修复（Codex 会话暴露）

- 症状：Codex 输出 `[xxx.png](/workspaces/…)` 是普通链接，点击 404；用户以为"图片样式变了看不了"。
- SmartAnchor：站内绝对路径（/workspaces /uploads /tmp /app/server/data/uploads）→ 渲染 FileChip；fileUrl 对**裸文件名**按当前会话 cliWorkspace 解析；新增 GET /ws-tmp/*（jail=/tmp）。
- Codex 沙箱"全权限却说 rm 被拒"：codex exec resume 沿用线程创建时的沙箱，切档不生效。cli_sessions 加 perm 列；Codex 后端取会话时权限不匹配（含旧记录无标记）→ 删映射重开线程；dsh 的 --permission-mode 支持 resume 时改档，不受影响。
- 实测：原事故消息里的 00120 图变卡片、点开原图 2208px 正常加载。

## v0.35.0 基本技能：媒体处理（ffmpeg）

- Dockerfile apt 层加 ffmpeg（5.1.9，bookworm）；seedBasicSkills 增加「媒体处理 🎬」：先 ffprobe 探测、能 -c copy 不重编码、重编码默认 H.264+AAC+faststart、不覆盖原文件、绝对路径卡片交付、>1min 转码走后台任务、抽帧/提音轨一行命令示例。
- 技能名幂等播种，老库自动补种。实测：容器内 ffmpeg -version 正常；技能列表出现 🎬 媒体处理（is_basic=1，全部对话自动注入）。

## v0.35.1 聊天内容宽度默认加倍

- ChatView 消息列表与 Composer（附件条/输入行/快捷键提示）的 max-w-3xl(768px) → max-w-[1536px]；窄屏自然回落全宽，手机不受影响。
- 实测 1279px 视口内容 999px（侧栏外全部占满）、输入区同宽对齐；1991px 屏可达 1536px。

## v0.35.2 基本技能：当前时间、网页交付

- 🕐 当前时间：凡涉及日期/星期/相对时间/时间戳，先执行 date 命令（容器 Asia/Shanghai），以输出为准，不凭训练记忆回答。
- 🌐 网页交付：适合网页呈现的产出做成**自包含单文件 HTML**（内联 CSS/JS，CDN 需注明），存工作区语义化子目录，回复用绝对路径 markdown 链接 → 用户点击进预览抽屉直接运行、可拉宽；迭代改同一文件再给链接。
- 均走 seedBasicSkills 名称幂等播种，老库自动补种。实测 /api/skills 基本技能共 9 条。

## v0.35.3 技能菜单键盘选择自动滚动

- 问题：↑/↓ 选择到高亮项超出可视区时容器不滚动，"到底了进度条却没到底"。
- 修复：菜单容器加 ref，useEffect 监听 idx——高亮项 scrollIntoView({block:'nearest'})。
- 实测：8 项菜单按 7 次 ↓ 后 scrollTop=156 恰好到底、末项完整可见。

## v0.35.4 Claude CLI 在 root 容器下的全权限修复

- 症状：「生成失败：CLI 进程退出（code 1）：--dangerously-skip-permissions cannot be used with root/sudo privileges」。Claude Code 拒绝以 root 使用免审批旗标。
- 修复：claude 适配器子进程 env 注入 IS_SANDBOX=1（官方声明"已在沙箱内"的后门；本应用工作区本就跑在容器里，属实）。
- 实测：与 Claude 新建 full-access 工作区会话，写 /tmp/hello.txt 并读回 ✓。

## v0.35.5 句中技能不再吞字

- 症状：发"用 /comfyui-pro 生成两种图片试试"，气泡里变成"用  生成两种图片试试"——v0.34 的 parseSkill 把标记从**存储正文**里也剥掉了。
- 修复：hub 落库改用用户原文（含 /技能 标记，meta.skill 照常记录）；剥离后的文本仅作为本轮队列触发。模型上下文本就带技能系统注记，正文保留标记无害且更忠实。
- 实测：发"用 /翻译 hello world 这句话"→ 存储 content 原文完整、skill=翻译 ✓。

## v0.36.0 卡片式输入器（Composer 重排）

- 参照 DSH 面板样式：整体一张圆角卡片（focus 时边框点亮），输入区无边框透明；底部工具条：＋新会话 / 📎上传 / 快捷键提示 / 右侧圆形 ↑ 发送。
- 附件缩略图条移入卡片内部顶端；技能/提及浮层挂在输入区上方，行为不变（句中 `/`、@ 补全、方向键滚动、粘贴图片均验证）。
- 顺带修了旧布局的 5px 基线错位（textarea inline 元素撑出容器基线空隙——改 block 后按钮与输入框对齐，本次重排天然消除）。
- README 主截图同步更新为新版界面。

## v0.36.1 预览抽屉一键复制完整路径

- 需求：文件预览侧栏标题栏加按钮，一键复制文件完整路径（便于粘贴给智能体或外部使用）。
- 实现：store.viewer 增加可选 path 字段，FileChip 打开抽屉时把原始容器路径（/workspaces/…、/tmp/…）一并传入；标题栏「📋 路径」按钮复制该路径并 toast 提示。无 path 时按 URL 反解兜底（/ws-view→原路径、/ws-tmp→/tmp、/uploads→/app/server/data/uploads）。
- copyText 从 MessageItem 移到 FileViewer 导出共用（避免循环依赖：MessageItem 本就依赖 FileViewer）。
- 实测：点灯塔图卡片→抽屉→复制捕获到 `/workspaces/工作区/comfyui_out/20261202_175936/写实风景-黄昏灯塔/minimax_h3_image_t2i_00121_.png`，toast「已复制完整路径」✓（http 非安全上下文走 execCommand 兜底路径）。

## v0.36.2 工作群自动建群名子目录

- 需求：建工作群聊时，实际工作区 = 所选路径 + "/" + 群名称（如选 /workspaces/工作区、群名"点子群"→ /workspaces/工作区/点子群），各群文件互不干扰。
- 实现：NewGroupDialog 计算 finalWs（群名中的 / 与非法字符替换为 -；路径已以群名结尾则不重复拼接），setCliMode 用 finalWs；表单实时预览"保存后实际使用的工作区"。目录无需预建（cliRunner 启动时 mkdirSync recursive）。
- 实测：对话框建"点子群"→预览与落库均为 /workspaces/工作区/点子群 ✓（测试群已删）。

## v0.37.0 工作区目录常驻侧栏

- 需求：删掉聊天记录后，工作区目录应从侧栏消失但用户希望**保留**——方便在该目录再开新会话继续干活。
- 实现：新表 known_workspaces(path,last_used)。注册点：setConversationCli（会话设工作区）、createAgent/updateAgent（CLI 智能体配工作区）；启动时从 conversations/agents/workspace_meta 回填历史目录（INSERT OR IGNORE）。GET /api/workspaces/meta 附带 known；POST /api/workspaces/known/remove 移除记录（磁盘不动）。
- 侧栏：会话分组 ∪ known 目录；空分组渲染「＋ 在此工作区新建对话」（store.newDmInWorkspace：建主智能体 DM + cli-mode dsh + 该路径）；空分组 ⋯ 菜单为「➖ 从侧栏移除」，非空仍是「删除该工作区的会话」。新建群/智能体表单的"已有"芯片也纳入 known。
- 实测：启动回填 6 个历史目录 ✓；点新建→DM 落库 ws=/workspaces/save-test2 ✓；删会话目录仍在 ✓；空目录菜单➖移除后 API 与侧栏同步消失 ✓。

## v0.38.0 白天/黑夜主题

- 全局改造：所有组件颜色从硬编码（hex 深色面、slate 文本、white/黑 alpha）重映射为 CSS 变量令牌（脚本机械替换 530+ 处，正则覆盖 text-slate-*、text-{indigo,emerald,amber,red}-{100-400}、border-white/*、bg-white/*、bg-black/*、bg-[#…] 七类）。
- 令牌：index.css 定义 :root/[data-theme=dark]（原配色，默认）与 [data-theme=light]（浅灰面+白卡+深色文本+加深强调字色）；color-scheme 同步（原生控件/滚动条/键盘）；prose-invert 在浅色下整体翻回深色系。实色按钮（indigo-600 等）两主题通用保留。
- 切换：src/theme.ts（auto/dark/light，localStorage ah.theme，auto 监听 prefers-color-scheme）；index.html 首帧前内联脚本落 data-theme（防闪屏）+ meta theme-color 跟随（手机状态栏变色）；侧栏底部三档分段控件（🌗跟随/☀️白天/🌙黑夜）。
- 实测：跟随系统自动进入浅色（截图核对）；切黑夜+刷新持久化 ✓；设置页/侧栏/输入器浅色渲染正常 ✓。

## v0.38.1 主智能体进入智能体列表

- 需求：主智能体在智能体页显示出来，可编辑、不可删除。
- 实现：AgentsPage 去掉 `!a.isParent` 两处过滤（列表+计数），服务端本就 is_parent 置顶排序；主卡片加「主」徽标（说明：跟随全局默认、不可删除），隐藏收藏星（恒置顶无意义）；删除按钮/服务端 deleteAgentHard 守卫沿用。编辑弹窗早已有 isParentEdit 形态（模型区锁定+提示，名称/头像/简介/系统设定可改），本次直接复用。
- 顺带：主题重映射漏网的 `bg-white/[0.03]` 括号小数形式补映射为 var(--hover)（5 处）。
- 实测：主卡片置顶展示（聊天/编辑两键）；编辑弹窗标题"编辑「主智能体」"、模型区锁定提示、保存成功；DELETE /api/agents/agent-parent → "主智能体不能删除" ✓。

## v0.38.2 浅色主题修复：拆分字段/内嵌/卡片语义色

- 反馈：白天模式下设置页、新建群聊弹窗输入框变灰块、整体发灰（附截图）。
- 根因：v0.38.0 机械映射把 bg-black/40 统一归入 --overlay、把 bg-white/[0.03] 卡片归入 --hover——暗色下它们是"输入框底/代码底/抬升卡片"，浅色下变成半透明灰蒙层。
- 修复：新增语义令牌 --field（输入框/选择框/下拉面板：暗=黑40%，浅=纯白）、--inset（代码块/参数条/日志尾：浅=#f1f5f9）、--raise（卡片/系统消息条：浅=纯白）；按用途把 12 处 bg-[var(--overlay)] 与 4 处 bg-[var(--hover)] 静态面重定向；模态遮罩保留 --overlay 并把浅色加深到 .45。
- 实测（浅色）：设置页白卡+白输入+清晰边框 ✓；新建群聊弹窗（含成员列表、工作区路径输入）✓。

## v0.39.0 主智能体可设置默认后端

- 需求：主智能体编辑页没有后端选项——希望像其他智能体一样能设 CLI 后端。
- 语义（重要）：主智能体的后端 = **新建单聊的默认运行方式**。设为什么，之后点「新建对话」就自动带上该 CLI+工作区（建会话时物化到会话行）；每个会话内仍可用运行模式芯片随时改；已有会话、普通群聊不受影响（群仍按会话级模式）。
- 实现：runner 两处——父分支不再因 backend=cli 跳过（只认会话级模式），通用 CLI 分支排除父（防止会话级设置被智能体级覆盖）；store.createDmConversation 继承父的 cli 配置；AgentsPage 编辑器对父显示后端切换+CLI 卡片（模型区仍锁定为全局默认），保存载荷对父也提交 backend/cli 字段；卡片模型行显示"新单聊默认：…"。
- 实测：PATCH 父=dsh+/workspaces/工作区 → 新建 DM 自动继承 ✓；在该会话发消息真实走 DSH CLI，pwd 返回 /workspaces/工作区 ✓；编辑弹窗展示后端区与说明 ✓。当前主智能体默认后端已设为 DSH·/workspaces/工作区（不需要可在编辑页切回模型 API）。

## v0.39.1 主智能体编辑页隐藏"类型"

- 反馈：主智能体不该被当作工具，编辑弹窗里的「类型（角色/工具）」选择应隐藏（后端区才是该给的）。
- 实现：AgentsPage 编辑器类型区加 `!isParentEdit` 守卫；顺带清理 v0.39.0 遗留的后端区块多余 `{( … )}` 包裹（改为直接渲染）。服务端本就把父 kind 恒置 role，无行为变化。
- 实测：主智能体弹窗无"类型"、有"后端"；普通智能体（DSH）仍显示"类型" ✓。

## v0.39.2 CLI 后端提示文案纠错

- 反馈：Codex/Claude 卡片提示"需已登录或 OPENAI_API_KEY/ANTHROPIC_API_KEY"——实际本部署通过 Agent Hub 配置的模型网关运行（codex 注入临时 model_provider、claude 注入 ANTHROPIC_BASE_URL/AUTH_TOKEN），无需登录。
- 修复：两处 hint 改为"自动接入 Agent Hub 配置的模型，无需登录"。GET /api/cli-backends 实测返回新文案 ✓。

## v0.39.3 智能体编辑弹窗：保存键常驻可见

- 反馈：编辑弹窗太长，手机上要滑到底才能点保存——要求不滑动即可点到。
- 实现：弹窗改三段式布局（flex column，max-h 92dvh）：标题固定顶部，表单区 min-h-0 flex-1 overflow-y-auto 独立滚动，底部操作栏（保存/取消/校验提示）border-t 常驻不滚动。系统设定 textarea min-h 176→96。
- 实测：CDP 模拟 390×844 手机视口，打开主智能体编辑——保存按钮 top 807 < 视口 889（直接可点），中间区可滚动 ✓。

## v0.39.4 技能列表自适应多列

- 需求：设置→技能列表改多列、自适应宽度。
- 实现：技能页签内容容器放宽 max-w-3xl→1152px（其他页签不变）；技能卡片改 CSS Grid `repeat(auto-fill,minmax(320px,1fr))`；卡片重排为纵向（头部图标+/名+收藏星 → 简介/内容预览 → 底部分隔线+编辑/删除），窄屏 1 列、宽屏自动 2-3 列。
- 实测：500px 视口 1 列 ✓；容器计算宽 1152px ✓；编辑/取消流程正常 ✓。

## v0.39.5 工作区目录菜单收纳新建入口

- 反馈：空目录下的「＋ 在此工作区新建对话」占一整行太吵——收进 ⋯ 菜单；没会话就在原位置显示"无"。
- 实现：Sidebar 空目录行改为灰色提示"无会话 · 点 ⋯ 可在此新建"；⋯ 菜单顶部加「＋ 在此工作区新建对话」（对所有目录可用，含非空的）；顺带清掉 v0.38.0 重映射漏网的 var(--undefined) 死样式。
- 实测：6 个空目录均显示提示、旧行消失 ✓；菜单三项齐（新建/重命名/移除）✓；点新建生成 ws=/workspaces/demo 的会话 ✓（已清理）。

## v0.39.6 主题切换移入设置页

- 反馈：侧栏底部的 🌗跟随/☀️白天/🌙黑夜 分段控件占地方——挪到设置里。
- 实现：设置页新增「🎨 外观」页签（tab 状态类型同步扩展），AppearanceSection 用大卡片三选（跟随系统/白天/黑夜，当前项 ✓ 标记+说明文案）；侧栏底部控件删除。store.themePref/setThemePref 复用不动。
- 实测：侧栏无主题行 ✓；设置→外观三档即时切换（dark 立即生效、auto 解析为系统浅色、localStorage 持久化）✓。

## v0.39.7 主智能体系统设定重写（功能地图版）

- 需求：让主智能体知道整个软件有哪些功能，用户问"能不能/怎么做"时能答准。
- 实现：prompts.ts PARENT_SYSTEM_PROMPT 重写为四段：角色 →【功能地图】（对话与智能体/工作区与文件/技能/模型与平台，覆盖到 v0.39 全部特性：默认后端继承、侧栏常驻目录、工作群子目录、预览抽屉+复制路径、粘贴图片、9 条基本技能、run_bg 后台跟进、网页交付、主题、用量、手机可用）→【管理工具】（与 tools/ 实际注册名逐一对齐：create_agent/update_agent/archive_agent/list_agents/create_group/invite_to_group/run_bg/bg_status/ws_*）→【要求】（含"不臆造功能、先查再答、失败如实说"）。
- 生效：新装由 seed 写入；线上库已 PATCH。API 与 CLI 两路都注入（CLI 首轮 [角色设定] 头部）。
- 实测：新建默认后端会话问"这个软件都能做什么"→ 8 行能力速览全部准确（多智能体/管理/工作区/技能/后台/模型/网页/多端主题）✓（测试会话已删）。

## v0.40.0 主智能体建群/建号后：侧栏自动刷新 + 去聊天跳转

- 反馈：让主智能体创建群后侧栏不刷新，也没有入口直接进新会话。
- 实现：
  - 新 WS 事件 roster.changed（全局广播）：管理工具成功执行（runner）与 HTTP 变更端点（POST/DELETE conversations、POST/PATCH/DELETE agents）都会发；前端收到调 refreshRoster()（只拉会话+智能体列表，不动当前消息）。
  - 管理工具路径：runAdminTool 加 onCreated 回调 → toolCalls 元数据带 created{kind,id,name} → ToolCallsCard 行内渲染「💬 去聊天「X」→」（群=openConv，智能体=newDm），随消息持久化。
  - CLI 路径（技能→HTTP）：POST /api/conversations 与 /api/agents 接受 fromConv → 向发起会话推送带 meta.jump 的系统卡片「🎉 已创建…+去聊天按钮」；MessageItem 系统消息分支渲染跳转按钮。
  - 基本技能「智能体广场」升级为建群/建号操作手册（curl 示例 + fromConv=$AH_CONV_ID + 不要说没权限），seed 与线上库均已更新。
- 实测：WS 收到 roster.changed(create_group) ✓；发起会话出现跳转卡片 ✓；点按钮直接进入新群 ✓；（用户并行自测的 CLI 建群也已实时出现在侧栏）。

## v0.40.1 默认群技能（新建群自动带上）

- 反馈：主智能体新建的群里"群技能丢了"——群技能本来就是每群在群设置里单独勾选、新群默认空，用户预期是延续配置。
- 实现：SettingsDto 新增 defaultGroupSkillIds（settings 表 JSON）。设置→技能页顶部加「📌 默认群技能」多选区（胶囊勾选，即时保存）。store.createGroupConversation 支持可选 skillIds，未显式指定时套用默认（过滤已删除/基本技能后写入 group_settings）——手动建群、管理工具、HTTP/技能建群全部生效。
- 顺带修：PUT /api/settings 白名单此前漏转发 requireToolApproval 与 defaultGroupSkillIds（工具审批开关改了不持久，一并修复）。
- 实测：设默认=头脑风暴会→持久化✓→API 新建群自动带 skillIds✓（测试群已删）；设置页胶囊正确显示勾选态 ✓。当前默认已设为「头脑风暴会」（与用户点子王群一致），可在设置里自行调整。

## v0.40.2 主智能体建的群自动入群并配好群工作区

- 反馈：主智能体经工具/接口建的群它自己不在群里——群工作区依赖主智能体（工作群机制），于是群没有工作区，带落盘的技能（如头脑风暴写 idea-pool.md）无处可写。
- 实现：store.joinParentAndSetupWorkspace(convId)：主智能体不在群则入群；若其配置了默认 CLI 后端，则按 v0.36.2 规则给群配工作区（默认工作区/群名子目录，权限继承）。调用点：管理工具 create_group、HTTP POST /api/conversations（带 fromConv 即视为智能体代建）。HTTP 返回改为入群配置后的最新 DTO。create_group 工具返回文案同步说明"我也已入群，群工作区在…"；智能体广场技能文档更新。
- 实测：建群后成员=我,算盘,主智能体 ✓；群 cli=dsh ws=/workspaces/工作区/×× ✓；发起会话跳转卡片 ✓；HTTP 响应含最新成员与工作区 ✓（测试群已清理）。

## v0.40.3 已移除的工作区目录不再"复活"

- 反馈：菜菜工作区删除后，每次部署又出现在侧栏。
- 根因：v0.37.0 的回填在**每次服务启动**都执行，把 agents/conversations/workspace_meta 里仍被引用的目录重新写回 known_workspaces——部署=重启=复活。
- 修复：回填仅在全新安装（known_workspaces 为空表）时执行一次；此后目录的增减只由"使用即登记 / 手动移除"驱动，移除后不会复活（再次被智能体/会话使用时自然回归）。
- 实测：移除菜菜与两个测试目录 → docker restart → known 不再包含 ✓。

## v0.40.4 通用镜像去个人化：LOCAL_TOOLS 构建开关 + 个人技能导出技能包

- 反馈：项目会被别人克隆部署，Dockerfile 里不该硬编码"我"的 godot/comfyui 配套；用户决定自建技能不随仓库走，改为技能包按需安装。
- 实现：
  - Dockerfile：基础层只留 curl/ffmpeg（🎬 媒体处理基本技能需要）；openssh-client/python3 与 godot 三命令改由 `ARG LOCAL_TOOLS=0` 控制（compose build.args 开启），tools/ 目录注明可整体删除。godot 密钥仍走挂载不进镜像。
  - 技能包：导出线上 5 个自建技能（godot/game-dev/comfyui-pro/connect-my-pc/头脑风暴会）为 my-skills-pack（skills/*.json 含 favorite + install.mjs 幂等安装器：同名 PATCH、缺失 POST、fav 恢复 + README 前置条件表）。
  - 线上删除这 5 个技能，实例回到"9 基本 + 4 内置示例"干净态；技能包放到 /workspaces/工作区/（tgz 与解包目录各一份）。
- 实测：全新临时实例（空 AH_DATA_DIR）= 干净 13 技能；容器内跑 install.mjs → 5 个全部"新建"成功 ✓。compose 已加 LOCAL_TOOLS=1 并重建，godot 三命令/python3/ssh 在位 ✓。

## v0.40.6 部署提速：镜像层重排 + 基础层通用工具

- 反馈：每次部署等半天；希望镜像里带 git/python3 等必备环境。
- 根因：`npm i -g`（Codex/Claude/DSH 三个大 CLI）原写在"拷贝源码"之后——任何代码改动都击穿缓存，每次部署重装数百 MB。apt 层本身有缓存，不是瓶颈。
- 实现：Dockerfile 层序重排为 稳定→易变（基础 apt → npm ci → 全局 CLI → 源码 → 构建）；基础层加装 git/python3/openssh-client（智能体通用工具箱，别人也用得上）；个人 godot 工具移到服务器仓库外覆盖层 agent-hub-local/（compose：agent-hub-base 仅 profiles:["build"] 构建，agent-hub 运行 agent-hub-local 镜像）。
- 实测：重排后首次构建 3m24s（一次性重装）；此后**改代码部署全程 6.2s**（容器内文件核对为新码）；godot/dsh/codex/claude/git/python3 全部在位 ✓。

## v0.40.7 菜菜复活的真因：僵尸引用 + "清空≠全新安装"

- 反馈：v0.40.3 后菜菜目录又回来了。
- 真因（两条叠加）：①回填数据源含 agents 表全部行——存在**已归档**测试智能体（菜菜、demo、save-test 等，多为历次测试遗留），workspace 字段就是那些目录；②v0.40.3 的守卫用"表为空"判断全新安装——用户把目录全删光后，下次部署恰好触发回填，把归档智能体牵着的目录全部复活。
- 修复：回填改为 settings 标记 knownBackfillDone（跑过一次永不重跑）；回填源加 `archived = 0`（归档智能体是僵尸引用，不算数）。
- 实测：部署 v0.40.7 → 再 docker restart → known 始终 =[/workspaces/工作区]，菜菜不再复活 ✓。
- 备注：归档的测试智能体（菜菜/小码/×勿动/测试A-C 等十余个）仍占档案，用户可在智能体页删除；删除与否已不影响目录。

## v0.40.8 生成可停止：Composer 停止按钮 + 删除会话即中止

- 反馈：发出消息后界面没有任何停止入口；删除正在生成的会话（点 ✕）也不中止生成。
- 根因：服务端停止链路本就完整（chat.stop → abort → CLI SIGKILL），但前端从未渲染停止按钮；删除会话 API 不碰运行中的生成。
- 实现：① Composer：generating 时发送键左侧出现红色 ⏹（停止生成），点击调既有 stop()（清空排队+中止）；② hub 抽出 abortConversation()，DELETE /api/conversations/:id 先中止该会话生成（含 CLI 子进程）再删；③ 停止/删除都会广播 chat.stopped，各端同步复位。
- 实测：WS 发送长任务→chat.stop→stopped:true+idle ✓；UI 生成中停止按钮出现 ✓（用户同期手动点击成功，消息标"已停止"）；生成中删除会话→触发 chat.stopped+删除 200 ✓（测试会话已清理）。

## v0.40.9 文件直接拖进输入框

- 反馈：希望文件可以拖拽发送。
- 实现：Composer 卡片接 drop——文本类（<512KB）读内容内联为代码块、图片成附件缩略图、其余上传后插入引用链接，全部复用 📎 既有管线；拖入时高亮描边+"松手即可添加文件"提示；window 级 dragover/drop 兜底 preventDefault，拖到框外不会再跳走页面。
- 实测：合成 DataTransfer 拖 .txt → 内容内联 ✓；拖 .png → 附件卡片 ✓；测试残留已刷新清理。

## v0.40.10 非图片文件改为附件卡片（不再往输入框塞裸链接）

- 反馈：拖入 zip 后输入框出现 `📎 附件：[name](/uploads/…)` 裸文本，丑且污染编辑。
- 实现：attachments 状态带 isImage 标记；非图片文件与图片同样进附件条——📄 图标 + 文件名的卡片（可移除），输入框保持干净；发送时图片走 `![]()`、文件走 `[]()`，消息端 SmartAnchor 本就渲染为可点击文件卡片（点开出抽屉）。文本类文件仍保持"读内容内联"（对模型最有用）。
- 实测：拖 .zip → 输入框无裸文本、📄 卡片出现 ✓；发送 → 消息内文件卡片可点 ✓；测试消息已从会话清除。

## v0.40.11 用户气泡里的文件链接渲染为文件卡片

- 反馈：发送带附件的消息后，自己的紫色气泡里显示裸 `[name](/uploads/…)` 文本。
- 根因：UserContent 只把图片语法转缩略图、裸路径走 splitWithChips，markdown 文件链接没有处理（agent 气泡经 ReactMarkdown+SmartAnchor 早已是卡片）。
- 实现：UserContent 新增 renderRest——`[名](/uploads/…)` 渲染为 FileChip（FileChip 加可选 name 参数，显示干净文件名而非上传存储名）；其余文本仍走原逻辑。历史消息同样生效。
- 实测：用户 22:15 那条真实消息刷新后裸文本消失、显示 📦 skill-connect-my-pc.zip「预览 ›」卡片 ✓。

## v0.40.12 紫色气泡内的文件卡片改反色配色

- 反馈：自己消息里的文件卡片"看不清"——indigo 低透明底+主题色文字叠在 indigo-600 气泡上对比度不足。
- 实现：FileChip 加 onBubble 变体（白/20 底、白字、白/40 边），仅 UserContent 的气泡内链接使用；对方消息保持原配色。
- 实测：气泡内卡片计算样式 color=rgb(255,255,255)、bg=white/20 ✓。

## v0.40.13 /opt/ah-tools 持久化挂载约定（技能工具跨重建不丢）

- 反馈：用户要把个人工具也从自己机器清掉、从干净实例经技能包重装——发现"装进 /opt 的工具重建镜像就没了"。
- 实现：compose 把 ./agent-hub/opt-tools 挂到 /opt/ah-tools（卷，跨重建持久）；Dockerfile ENV PATH 前置 /opt/ah-tools/bin 作为通用扩展点（放进去的可执行文件直接可用）。README 更新"个人环境"一节；五个技能包 README 重写工具安装指引（godot→/opt/ah-tools/bin，comfyui-pro→/opt/ah-tools/comfyui-pro，注明持久与所需"完全访问"模式）。
- 用户侧变更：个人覆盖层镜像已下线（备份在 mypc:/root/agent-hub-local.bak），compose 直接跑仓库镜像 pro-agent-hub。
- 实测：写入 /opt/ah-tools 标记 → 重建镜像+重建容器 → 标记仍在 ✓；/opt/ah-tools/bin/demo-tool 直接按名调用 ✓（测试文件已清）。

## v0.40.14 主智能体内置"技能工具约定"

- 反馈：如果技能包没写目标目录，主智能体知道吗？——此前只靠包内 README，属于"写了才知道"。
- 实现：父提示词功能地图·技能节新增一条：技能包工具放 /opt/ah-tools/（持久挂载、bin 在 PATH）、按 README 安装、写工作区外需完全访问。prompts.ts（新装）+ 线上库 PATCH（即时）双落地。
- 生效说明：CLI 模式角色在**新会话**首轮注入——已开的会话继续用旧角色，新开对话即知约定。

## v0.40.15 CLI 会话续接失败自愈 + 会话目录持久化

- 反馈：容器重建后 Codex 会话报 `thread/resume failed: no rollout found`，重试也失败。
- 根因：Codex/Claude 的会话存档在容器内 ~/.codex / ~/.claude——此前只挂载了 DSH 的 /root/.dsh，重建容器后其存档清空，库里记录的 thread id 续接不上。
- 实现：①compose 增挂 ./agent-hub/home/.codex:/root/.codex 与 .claude（治以后）；②cliRunner 自愈：续接场景下进程以非 0 退出且本轮零产出（无文本/思考/工具）→ 清除会话指针、删除空壳消息（广播 message.deleted）、自动开新会话重跑一次（__resumeRetried 防死循环），用户无感；③store 增 clearCliSession/deleteMessageRow。
- 实测：向植入了死亡 thread id 的 Codex/DSH 会话发消息——Codex 与 DSH 均直接回复成功（对彻底未知 id 静默开新线程），错误不再出现；曾存在过的存档丢失场景由 ②兜底。测试 DM 已清理。

## v0.41.0 侧边栏「🎮 游戏」：Web 构建即点即玩

- 反馈：godot-serve 讨论延伸——"能不能把项目映射进来、直接在 Agent Hub 侧边栏运行？"可以：工程本就在共享 /workspaces；把 godot-export 的 Web 产物由服务端自己供出来即可（同源、端口在自己手里，不用宿主机起服务）。
- 实现：①/api/games 扫 /workspaces（深度≤4、跳过 node_modules 等），命中"project.godot + web/index.html"即登记（名/路径/mtime/wasm 大小），50 条封顶；②/games/* 静态路由：限 /workspaces 内且路径含 /web/，MIME 复用 VIEW_MIME（wasm→application/wasm），带 COOP:same-origin + COEP:credentialless；③前端 GamesModal：列表（时间/体积）→ 整屏 iframe 播放（← 列表/↻ 重载/↗ 新标签），加载提示与键盘焦点提示；侧栏底部入口「🎮 游戏」。
- 关键坑：URL 必须保留路径斜杠（客户端用 encodeURI，别把 /workspaces/... 编成单段 %2F——相对资源 index.js 会解析错位）。
- Secure Context 放宽：Godot 模板对**非线程构建**也硬性拦截 "Secure Context"，而局域网 http 访问是常态——/games 供 index.html 时注入一行 shim，仅过滤该项（WebGL2、跨源隔离等其余检查不动）。真实浏览器（有 WebGL2）即可直接运行。
- 实测：/api/games 正确列出 godot-smoke（37.7MB wasm）；响应头/MIME/403 守卫全过；侧栏→列表→播放页 iframe 加载到 Godot 引擎特性检查，本测试浏览器仅缺 WebGL2（无头环境限制），错误框按预期显示且不再提 Secure Context。待用户真机浏览器验证画面。

- v0.41.0 追加修复（真机反馈 addModule 崩溃）：
  ①AudioWorklet 同为 secure-context API——http 下 ctx.audioWorklet=undefined，引擎音频初始化即崩（Cannot read 'addModule'）。修复：非安全上下文给 Engine 构造参数注入 --audio-driver Dummy（游戏静音运行；https/localhost 不受影响）。
  ②大坑：godot.js 的 Engine 以**全局词法绑定**导出（SafeEngine，官方防原型污染包装），`window.Engine = 子类`会被词法绑定遮蔽而完全无效——只有改对象方法（getMissingFeatures）生效。修复：服务端直接改写 index.html 内联脚本的 `new Engine(GODOT_CONFIG)` 调用（带 window.isSecureContext 运行时三元）。
  ③排查教训：无头测试浏览器无 WebGL2 且无 serviceWorker API，音频/渲染终测必须借用户真机；"改了没生效"先验证注入是否到达执行路径（本例用 evaluate 读 engine.config.args 实证）。

## v0.42.0 游戏卡片：消息里的 /games/ 链接 → 🎮 点开即玩

- 反馈：游戏入口埋得太深，"让做好游戏后显示游戏卡片，点击后进入游戏"。
- 实现：①约定——智能体交付时发消息附 `[游戏名](/games/<工程绝对路径>/web/index.html)`；②前端 SmartAnchor（assistant markdown）与 UserContent.renderRest（用户气泡）识别 /games/ 链接 → GameCard 卡片（绿渐变+▶开始游戏），点击 → store.openGame；③播放器抽为全局 GamePlayer（App 挂载，store.game 驱动），GamesModal 列表点击同走 openGame，侧栏入口保留（玩旧游戏的兜底）；④godot/game-dev 技能正文与交付文档模板写入卡片约定，两个 zip 已重打。
- 实测：临时会话发含链接消息 → 卡片渲染 → 点击 → iframe src 正确 → 关闭正常；测试会话已删。

## v0.42.1 移除侧栏「🎮 游戏」入口

- 反馈：卡片成为唯一入口，侧栏那个太深也没必要。
- 实现：Sidebar 去按钮；GamesModal 列表组件删除，播放器独立成 GamePlayer.tsx（store.game 驱动，行为不变）。/api/games 保留（无害，将来可复用）。
- 实测：侧栏只剩 智能体/设置/打赏；消息卡片渲染与点击播放不受影响。

## v0.42.2 游戏卡片约定升级为平台级（主提示词）

- 反馈：dodge-blocks 交付没有卡片——技能正文写了约定但智能体跑的是旧版技能（zip 更新≠DB 技能行更新），且老会话首轮已注入旧角色。
- 实现：卡片约定加入 prompts.ts 功能地图·技能节（新部署自带）；线上 agent-parent.system_prompt 即时 PATCH（同 v0.40.14 做法）。CLI 角色在**新会话首轮**注入——已开会话让智能体按格式补发一条消息即可。

## v0.42.3 游戏卡片三修（真机反馈）

- ①点卡片进去黑屏玩不了：智能体写的链接是 /games/workspaces/…（无工程路径前导斜杠），SmartAnchor 分支未归一化 → iframe src 拼成 /gamesworkspaces%2F…（404）。修复：GameCard 统一补前导斜杠（两个入口共用）。实测 iframe 正确加载 dodge-blocks（本测试浏览器仅剩 WebGL2 缺失属环境限制）。
- ②卡片颜色不跟主题：写死 text-emerald-300/200 在浅色主题近乎不可见。修复：标题/按钮改 var(--ok-tx)（浅色=深绿 rgb(4,120,87)，深色=浅绿），底色半透明渐变两主题通用。
- ③「任务执行」卡一会开一会关：<details open={!allDone}> 是受控属性，流式更新中 React 反复覆写用户手动开合。修复：onToggle 记录 manual 状态，用户操作后不再受控（进行中自动展开、完成自动收起的初始行为保留）。

## v0.43.0 HTTPS 支持（双协议同进程）

- 反馈：让 Agent Hub 支持 https（顺带解锁游戏音频/剪贴板等 secure-context 能力）。
- 方案：保持 8787 http 不变（内部调用/书签/技能包全兼容），新增 **8789 https**：index.ts 在 app.ready() 后把同一组 request 监听器挂到 https.createServer（Fastify v5 的 routing(router,opts) 不能直接当 handler），Hub 新增 attachServer() 让第二个 server 也接受 /ws 升级——两协议共享全部状态与连接。
- 配置：AH_HTTPS_PORT（compose=8789）+ 证书 /etc/agent-hub/tls/{cert,key}.pem（缺文件自动跳过并告警，不影响 http）。宿主机自签证书 SAN=IP:192.168.3.3,DNS:localhost，十年期，./agent-hub/secrets/tls:ro 挂载；ufw 放行 8789。
- 前端零改动：ws.ts 早已按 location.protocol 自动选 ws/wss；游戏卡片相对路径自动跟随协议。
- 实测：https /api/health 200；wss 连接建立 ✓；https 下游戏页正常、音频 shim 不生效（isSecureContext 为真走原逻辑）✓。浏览器首次访问需信任自签证书一次。

## v0.43.1 播放页「🔊 用 HTTPS 打开」桥接

- 反馈：加了 https 后游戏仍无声——用户聊天页还开在 8787 http，卡片相对链接继承页面协议 → 游戏还是 http 打开（必静音）。游戏本身有音效（coin/hit/over），智能体已重导出。
- 实现：/api/health 增 httpsPort；GamePlayer 在 http 页且平台开了 https 时，顶栏显示「🔊 用 HTTPS 打开（有声）」按钮（同路径换协议+端口新标签打开），底栏提示同步说明原因。

## v0.43.2 站内有声：http 聊天页内嵌 https 游戏

- 反馈：新标签有声音了，但 Agent Hub 里面能不能也有声？——能：iframe 的安全上下文由自身 URL 决定，与父页面无关；http 页面引 https 资源不违反混合内容规则。
- 实现：GamePlayer 在 http 页且 httpsPort 已知时，iframe src 直接拼 `https://<host>:<port>/games/…`。前提：浏览器已信任自签证书（点过一次即可，异常时顶栏按钮即逃生通道，底栏有指引）。
- 实测：http 聊天页点卡片 → iframe src = https://192.168.3.3:8789/games/…（本测试浏览器未信任证书会空白属预期，用户浏览器已信任）。

## v0.43.3-4 站内有声的最终答案：整站 HTTPS 迁移
- 诊断链：v0.43.2 后站内仍无声，但独立 https 标签页有声且带喇叭图标 → 根因不是安全上下文/自动播放点击，而是 **http:8787 顶层页 + https:8789 iframe 属跨站嵌入**，Chrome 对跨站 iframe 音频拦截更严（allow=autoplay+点击都不解锁）。
- 实现：①播放页顶栏「🌐 整站切换到 HTTPS（推荐）」（置 ah.preferHttps=1 并跳转）+「🔊 独立窗口打开」兜底；底栏说明真实原因。②App 启动：http 页且已置 preferHttps → 查 health.httpsPort 自动 location.replace 到 https 版——点过一次，永久迁移。
- 结论口径：站内玩游戏的正确入口 = 整个应用开在 https://<host>:8789（同源 iframe，音频策略与独立标签页一致）。8787 保留作内部调用/兼容。

## v0.44.0 一条消息多个技能

- 反馈：消息里同时写 /comfyui-pro /godot /game-dev，只生效/只显示第一个——parseSkill 用 .exec 单匹配，meta.skill/注入/徽标全链路单值设计。
- 实现：store.parseSkills（matchAll，命中标记全部剥离，未命中的 /词 原样保留）；meta.skills=[names]（meta.skill=首个，兼容旧消息与旧读取方）；lastTriggerWithSkill 返回 skills[]；cliRunner buildPrompt 依次注入多技能；context.ts 历史注入同样支持多（兼容读旧 meta.skill）；用户气泡渲染全部技能徽标。
- 实测：三技能消息 → meta.skills=['comfyui-pro','godot','game-dev']，前端三个 ⚡ 徽标全部显示；旧单技能消息显示不受影响。

## v0.44.1 群内答题卡片自动 @提问者

- 反馈：群里智能体出题（❓+选项卡片），用户点选项回复后**智能体不接话**——群是 @ 触发模式，点卡片发出的纯选项文本没有 @ 提问者。
- 实现：AskGroup 传入 asker（消息的 agentName）；当前会话为群时，点选项/合成多题的答案自动前缀 `@提问者 `，单聊不变。

## v0.44.2 已知工作区列表过滤已不存在的目录

- 反馈：主智能体建团队后侧栏出现两个"游戏工坊"工作区。根因：用户两次提需求换了父工作区（/workspaces/工作区 → /workspaces/项目），第一次的群工作区路径 /workspaces/工作区/游戏工坊 已随旧群删除/不存在，但 known_workspaces 表残留该记录，侧栏按目录名渲染分组 → 同名"游戏工坊"出现两次（其一为空壳）。
- 处置：①即时删除僵尸记录（POST /api/workspaces/known/remove）；②listKnownWorkspaces 读取时过滤磁盘不存在的目录（记录保留在库，目录恢复自动重现）——与"菜菜复活"同类的僵尸态防御。

## v0.45.0 定时任务 + 基本技能「定时任务」
- 需求：给 Agent Hub 加平台级定时任务，并做成基本技能让所有智能体会用。
- 架构：schedules 表（db.ts SCHEMA 直接加，含 idx_schedules_due）→ store.ts CRUD（createSchedule 校验会话存在/内容≤4000字/每会话启用≤20；computeFirstRun 统一算首触发；markScheduleFired 记班次：cron 续排、once 停用）→ server/src/cron.ts 自研 5 段 cron（* , - /，周 0/7=周日，日与周双受限时按标准 OR 语义；按天跳步避免逐分钟空扫）→ server/src/scheduler.ts 每 15s tick + 启动 2s 后补扫（停机错过的 cron 补触一次再续排；once 允许过期≤2分钟补发）。
- 注入管线：hub.ts 把 chat.send 落库+入队抽为 ingestUserMessage(conversationId, content, extraMeta)，WS 与定时任务共用——到点以**用户消息**注入（meta.scheduled={spec,by}），/技能 解析、@成员路由、群模式全部天然可用。注入失败（会话已删）自动停用该任务。
- API：GET/POST /api/schedules（?conv= 或 body.conversationId；cron 与 at 二选一；agentName 缺省回退会话首个应答者）、PATCH /:id {enabled}（重新启用重算下次触发，once 过期则拒绝）、DELETE /:id。无鉴权，与 bg-run 同风格。
- 基本技能：seedBasicSkills 幂等播种 schedule「定时任务」⏰——教 CLI 智能体用 $AH_API/api/schedules + $AH_CONV_ID 增删查停，强调 content 必须自含完整指令、群里 @成员、创建后向用户复述时间。
- 前端：MessageItem 用户气泡上方渲染 ⏰ 定时任务徽标（title 显示规则与创建者），与技能徽标并列。管理入口走对话（"有哪些定时任务"→ 技能 curl 列表），未加独立面板，保持界面简洁。
- 验证：cron 解析单测 9 例全过（含 7=周日、双受限 OR、越界/4 段拒绝）；部署后 once 任务 35s 准点注入 → 主智能体回复"定时任务链路 OK" → 任务自动停用 run_count=1；cron "0 9 * * 1-5" nextRun=今日（周四）09:00 正确；createdBy 回退解析为主智能体正确；测试数据已清理。
- 已知边界：once 触发后保留行（enabled=0）作历史；调度精度=15s tick（对"提醒"场景足够）；provider 后端智能体无 shell 不能直接 curl（主用户场景是 CLI 后端，后续可加 run_tool 型 schedule_add）。

## v0.45.1 Codex 受限沙箱放行网络（定时任务实际使用中发现）
- 现象：用户在 Codex CLI 会话里说"20分钟后提醒我喝水"，主智能体按技能 curl $AH_API/api/schedules 得到 000（127.0.0.1/localhost/站点地址全部连不上），降级成本回合 sleep 20 才提示。根因：Codex CLI 的 workspace-write / read-only 沙箱**默认禁用网络**，而 $AH_API 是本容器的 8787 回环端口——定时任务、后台任务等所有平台能力都从这道墙过不去。
- 修复：cliAgents/codex.ts 的 args 固定追加 `-c sandbox_workspace_write.network_access=true -c sandbox_read_only.network_access=true`（danger-full-access 本就有网）。安全边界不变：文件/写权限仍由沙箱管制，仅网络可达性放开；容器内可达的对外服务本就有限。
- 验证：经真实管线（WS chat.send → cliRunner 注入模型网关）让主智能体在默认权限下 curl /api/health，确认返回 200。
- 附注：手工在容器里裸跑 codex exec 验证会卡住——没带 AH provider 配置时它去连 api.openai.com（无外网），验证必须走应用管线或自带 -c 模型参数。

## v0.46.0 CLI 平台调用审批闸门（设置「工具审批」对 CLI 生效）
- 背景：用户开启「工具审批」后发现主智能体建定时任务没出审批卡——原审批只覆盖模型后端 tool_calls；CLI 经 HTTP 调平台能力（创建定时任务/提交后台任务）不经过审批，设置描述与实际不符。用户拍板：加闸门。
- hub.ts：pushSystemMessage 改为返回消息 id；新增 gatePlatformCall(conversationId, agentName, action, detail)——先落一条「🛡️ XX 请求执行…」系统消息，用其 id 挂 🔐 审批卡（前端卡片按 messageId 定位），await requestApproval（5 分钟超时自动拒绝）；always 在本进程记忆（Map: 会话::动作），重启恢复询问（安全默认）。
- api.ts：POST /api/schedules 与 POST /api/bg-run 在 settings.requireToolApproval 开启时过闸门——先做参数校验（无效任务不打扰用户）、再审批、通过才落库/提交；批准执行后补一条「✅ 已按批准创建…」系统消息（防止发起方的 CLI 命令早已超时收不到响应，用户在会话里能看到结果）。拒绝/超时返回 403 DENIED。查看/删除/停用不需要审批。
- index.ts：Fastify requestTimeout 放宽到 6 分钟（默认 300s 与审批 5 分钟上限冲突）。
- 文案：设置页「工具审批」描述改为如实说明 CLI 创建类调用同样过闸；schedule 基本技能种子追加「返回 403/DENIED 时如实转告、不要重试轰炸」，线上已存在的技能行经 API PATCH 同步（种子按名幂等，不会自动更新旧行）。
- 验证：WS 模拟审批——allow：出卡→允许→HTTP 201 创建+✅留痕；deny：出卡→拒绝→HTTP 403 未创建。测试任务已删除。

## v0.47.0 侧栏「定时任务」管理页
- 需求：入口放在侧栏「智能体」上方（⏰ 定时任务），点击查看进行中与已完成的任务。
- 前端：store view 联合类型加 'schedules'（setView 签名同步）；App.tsx 路由；SchedulesPage.tsx——两个 Tab（进行中 / 已完成·已停用，带计数），卡片含内容预览、规则（cron 原文+北京时间标注 / 一次性时间）、下次触发（今天 09:00 式相对表述+完整时间）、已执行次数、所属会话（可跳转）、创建者、创建时间；操作：暂停/恢复（已执行的一次性任务恢复禁用并给 title 说明）、去会话、删除（confirm）。顶部刷新按钮；空态文案引导"在会话里说一句话即可创建"。
- api.ts 客户端加 schedules.list/setEnabled/del。复用 GET /api/schedules（无 conv 参数=全部）与既有 PATCH/DELETE，无服务端逻辑改动。
- 状态语义：enabled=进行中；enabled=0 且 once 且 runCount>0=已完成；其余停用=已停用。
- 验证：浏览器实测——入口在智能体上方、页面渲染演示任务（cron 卡片字段齐全）、暂停→进行中清空+历史 Tab 出现该任务（状态"已停用"）、演示任务已删除；用户真机的"喝水提醒"一次性任务正确显示在历史页。

## v0.48.0 会话右上角定时任务入口（同后台任务模式）
- 需求：像后台任务那样，在会话右上角显示正在进行的定时任务，点开查看详情。
- 前端：SchedulesPanel.tsx——照 BgTasksPanel 交互：本会话无任何定时任务时不显示按钮；有进行中任务时「⏰ 定时 N」绿色高亮+计数；点开悬浮面板列出本会话任务（进行中置顶、按下次触发排序），详情含内容、规则（cron+北京时间/一次性时间）、下次触发（今天 10:30 式）、最后触发、执行次数、创建者；行内暂停/恢复（已执行完的 once 禁用并 title 说明）、删除；面板头「全部管理 →」跳全局 SchedulesPage。数据本地 api.schedules.list() 过滤 conversationId，挂载拉一次、每次展开重拉（保证触发后状态新鲜）、操作后重拉。ChatView 头部 BgTasksPanel 之后挂载。
- 无服务端改动。
- 验证：浏览器实测——cron 任务存在时按钮显示「⏰ 定时 1」（once 已完成不计入）；面板两条任务分别标"进行中/已完成"，字段齐全；once 触发后自动转"已完成"、恢复按钮禁用；测试任务已删除。

## v0.49.0 执行步骤默认收起 + 回复按句分行
- 需求（用户在游戏工坊看到 31 步长列表+文字墙后提出）：①执行步骤卡片默认收起；②输出消息默认一句一行。
- ToolCallsCard：open 默认值从 `!allDone`（流式自动展开）改为 `false`——收起状态下 summary 仍有「🔧 任务执行 · N 步（进行中…）」可感知进度；用户手动开合逻辑不变（manual 优先）。
- 渲染层：新建 web/src/components/md.tsx 的 MdP 段落组件——把段内单个 `\n` 渲染为 `<br/>`（react-markdown 默认折叠段内换行导致"分行提示"无效）。仅挂到聊天气泡的 ReactMarkdown（MessageItem 一处）；FileViewer 的 .md 文件预览保持标准 Markdown 语义不动。零新依赖。
- 提示词层：新增基本技能 msg-format「消息换行」📐——要点分行、列表组织、短回复不强求结构；功能地图基本技能计数 9→10。注意：CLI 会话仅首轮注入角色+基本技能，已存在的 CLI 进程会话要等重开会话才吃到新规则（平台既有机制，与其他技能一致）。
- 验证：浏览器实测——历史消息两个步骤卡片（31 步/1 步）默认均收起；发「三行文字」测试消息后 DOM 为 `甲<br>乙<br>丙`，分行真实呈现。

## v0.50.0 智能体正文 @成员 → 隐式指派（群里分派真正触发到人）
- 现象：游戏工坊群里主智能体回复"@阿澄 @何雨 负责…"后成员无反应。根因：成员"保证回应"仅两条路——用户消息 @ 或 handoff 接力工具；**智能体正文里的 @ 平台不解析**，等于"嘴上派活、没交棒"。
- 实现（hub.ts runChain）：每个智能体回合结束后解析其正文中的 `@成员名`（显式名匹配，不展开"@所有人"防总结误触发），命中的未发言成员按 handoff 同机制入队，note=【@指派】完成属于你的部分、无关则简短说明不展开。防雪崩三重：visited 同轮去重、与 handoff 共用 MAX_HANDOFF_HOPS=2、单条消息最多指派 4 人；受群 allow_handoff 开关约束。
- 认知同步：功能地图加一条"分派工作直接 @成员名，平台会触发回应"（prompts.ts 新种子 + 线上主智能体 system_prompt 经 API 同步）。
- 排查记录：第一轮测试失败是因为用户旧群（成员含阿澄）已删、新群成员是阿工/彩音/阿查——@ 了不在群的名字自然无触发；且测试消息本身带 @ 会先走"用户显式 @"路径把成员消费掉（visited），第二轮改成用户消息不带 @成员、由主智能体正文带 @，专测新路径。
- 验证：线上实测——主智能体回复「测试指派 @阿查 请回复一个词确认收到」，阿查 1 秒后接单「收到」。

## v0.51.0 任务群（普通群/任务群）
- 需求：建群时区分普通群与任务群；任务群默认 @提及驱动、必须形成流程闭环。
- 设计：任务群是**与 普通/工作群 正交的能力开关**（游戏工坊=工作群+任务群），故做成 group_settings.task_mode 布尔 + UI 勾选，而不是第三种群类型。
- 服务端：migration 加 task_mode 列；createGroupConversation(task)；updateConversation(taskMode)——开启时强制 mode=mention（闭环依赖显式 @ 交接），关闭恢复自由配置，开/关都有系统消息留痕；injectedSkillText 对任务群置顶注入 TASK_FLOW_NOTE（prompts.ts 内置文本：@才触发/三选一结尾/一口气做完再交棒/主智能体兜底调度/文档为准）——模型后端每轮重建 system 天然持续生效，CLI 首轮注入。API：POST /api/conversations 收 task、PATCH 收 taskMode；create_group 管理工具加 task 参数。
- 前端：建群对话框加「📋 任务群」勾选（说明与闲聊互斥语义）；群设置抽屉加任务群开关（开着时驱动模式单选禁用并标注"已锁定"）；聊天头部任务群徽标。
- 迁移：游戏工坊群已转任务群；此前手动创建的"流程闭环"群技能已删除（内置覆盖，避免双份注入）。
- 验证：tsc/build 通过；线上 API 断言 taskMode=true+mode=mention+skillIds=[]；浏览器断言头部徽标、抽屉开关勾选态、单选禁用；@阿查 实测回复呈现状态机式汇报（完成/挂起/待人工+等待点），闭环纪律生效。

## v0.51.1 主智能体建群知晓任务群（文案同步）
- 问题：用户问"主智能体建群时知道任务群吗"——模型后端路径知道（create_group 工具 schema 已带 task 参数说明），但 CLI 后端（主智能体实际形态）靠「智能体广场」基本技能的 curl 文案建群，那里没提 task。
- 修复三处：①agent-plaza 技能种子拉群行加 task:true 语义与"交付群开、闲聊群不开"的指引；②线上 agent-plaza 技能行经 API PATCH 同步（种子按名幂等不更新旧行）；③功能地图群聊区加一行任务群说明 + 线上主智能体 system_prompt 同步。

## v0.52.0 godot-play：智能体"亲自玩"游戏（浏览器试玩质检）
- 需求：让智能体能玩自己开发的游戏，质检员可判断玩法合理性与 UI。此前阿查明确说"headless 验不了：浏览器刷新存档、375×667 触屏布局，需人工"。
- 方案：godot-play 工具（CJS + Playwright headless Chromium）——打开游戏 Web 构建（经本容器 /games/ 回环路由），执行动作脚本（wait/tap/swipe/key/type/move/reload/resize/screenshot/eval），连续截图存 <工程>/playtest/*.png + 收集页面 JS 错误；退出码 0/2/1。WebGL 走 swiftshader（--use-angle=swiftshader --enable-unsafe-swiftshader），headless 静音属正常。
- 镜像：Dockerfile 在 CLI 层后加 `npm i --no-save playwright && PLAYWRIGHT_DOWNLOAD_HOST=npmmirror npx playwright install chromium --with-deps`（大层缓存，极少变）。脚本走 /opt/ah-tools/godot/ 持久卷 + symlink（与 godot 系列一致）。
- 技能同步：godot 技能加 godot-play 用法与"质检最小脚本"；game-dev 加"质检必须亲自玩（L4）：引擎侧测试不能替代试玩"。线上技能行已 PATCH，两个 zip 重建并归档 mypc skill-packs。
- 验证：对《百炼》实跑 12 步脚本——8 张截图（标题/主循环/reload 后/375×667 竖屏）、无 JS 错误；桌面与手机视口截图内容真实（UI、炉温面板、缩放黑边清晰可见），阿查此前"需人工"的两项现在工具可覆盖。

## v0.53.0 浏览器操控升级为通用基本技能（godot-play → ah-browse）
- 需求（用户）：浏览器控制做成基本技能、控制能力更丰富；Godot 试玩方法只在质检员系统设定里专门教。
- 工具：ah-browse（通用化 + 扩展动作）——click 支持 selector/text/坐标（tap 为别名）、type、key、hover、scroll{dy|to:bottom}、drag、waitfor{selector|text}、reload、resize、text{selector}（提取页面文本）、eval、screenshot；打开 http(s)/本地文件（/workspaces/ 自动走 /games/ 路由，其余 file://）。godot-play 保留为兼容 symlink（历史脚本可继续跑）。工具在 /opt/ah-tools/browser/ 持久卷。
- 分层：基本技能「浏览器操控」🖥️（browser-control）只讲通用浏览器能力与验收场景；godot 技能删掉工具详节改为指向基本技能+质检角色；game-dev 的 L4 试玩义务保留但工具名更新；阿查（质检员）system_prompt 追加【试玩口径】：/games/ URL、canvas 坐标点击、最小试玩脚本（首屏→开始→主循环→reload 验存档→375x667 验布局）、读图判断点（黑边/热区≥44px/文字可读/风格一致）、"无头断言不能替代试玩"。功能地图 10→11 条 + 浏览器能力行。
- 线上同步：两个技能行 PATCH、阿查设定 PATCH、技能包 zip 重建归档（包内不再带 godot-play）。
- 验证：三种用法实测通过——file:// 本地页 JS 执行+文本提取（"JS OK"）、/games/ 游戏加载+坐标点击+截图无 JS 错误、外网 example.com 文本提取。

## v0.53.x 调整：godot-play 改为可勾选的群技能（用户拍板的分层）
- 用户指示：保留 godot-play 名字，但定位为"用 ah-browse 玩 Godot 的方法技能"——归类普通技能（其他技能），在游戏工坊群勾选，群成员自动会玩。
- 落地：创建普通技能 godot-play 🕹️（内容=何时玩/怎么打开（/games/ + canvas 坐标）/最小试玩脚本/读图判断点/注意事项）；游戏工坊群 skillIds 已勾选（现共 5 项）；阿查系统设定里的【试玩口径】移除（内容归入群技能，单一来源）；godot/game-dev 技能相应行改为指向「godot-play」群技能。staging content.md/json 与两个 zip 重建归档。
- 分层最终形态：工具 ah-browse（镜像内置）→ 基本技能「浏览器操控」（通用用法，人人自动生效）→ 群技能「godot-play」（Godot 玩法，按群勾选）→ 任务群内置闭环（流程纪律）。
- 排障备注：python urllib 的 Request(data=..., method='GET'显式) 不会自动转 POST——脚本 req() 助手要么 method=None 让其推断，要么显式传对。

## v0.54.0 完全访问 = 预先授权（审批豁免）
- 需求（用户）：会话运行权限选了「完全访问」时，所有操作不再弹审批，直接通过。
- 逻辑：审批闸门条件从 `requireToolApproval` 收紧为 `requireToolApproval && effectiveCliPermission(会话, 智能体) !== 'full-access'`。effectiveCliPermission 与运行器同序：会话 chip > 智能体设定 > 全局默认（缺省 workspace-write=受限）。模型后端成员无 CLI 权限概念，落到默认=受限，仍走审批（符合"完全访问才免"的语义）。
- 设置页说明同步补一句。
- 验证：主会话（完全访问）POST /api/schedules 0.0s 返回 201 无审批卡；测试任务已删。受限路径逻辑不变（v0.46 已实测出卡/拒绝）。

## v0.54.1 上传体积 20MB→200MB + 413 中文化
- 现象：用户拖 zip 进聊天报英文 "Request body is too large"——文件超了旧 20MB 限制，Fastify 解析器先抛 413。
- 修复：octet-stream/图片解析器与 /api/upload 校验统一放宽到 200MB（局域网传游戏素材/技能包场景）；setErrorHandler 特判 FST_ERR_CTP_BODY_TOO_LARGE → 中文提示并引导"更大文件放工作区告诉我路径"。
- 验证：30MB 上传 201；210MB 返回中文 BODY_TOO_LARGE。测试文件已清理。

## v0.55.0 返工回环打通（每人每轮可说两次）+ CLI 续接轮格式提醒
- 现象（万物生群）：阿查审查报告末尾 @阿工 派返工，阿工毫无反应。排查：不是无视——阿工在该轮（同一条用户消息触发的连锁）已经发过言，平台"每轮每人只触发一次"的防刷屏去重把第二次 @ 静默跳过，任务根本没进他的队列。质检→开发→质检的返工回环被拦死。
- 修复（hub.ts runChain）：visited 布尔改为 speaks 计数，MAX_SPEAKS_PER_MEMBER=2（接原始任务 + 接收一次返工/反馈），第三次起才拦；MAX_HANDOFF_HOPS 2→8 作安全网（每人两次上限保证必然终止）。handoff 候选、@指派过滤、handoffMembers 同步用 canTake。
- 附带缺口：startBgFollow（后台任务完成→提交者跟进）此前不解析跟进汇报里的 @指派——现补上：汇报后解析 @成员 并入 runChain 继续连锁。
- 换行衰减：「消息换行」基本技能只注入 CLI 会话首轮，长会话续接（resume 无系统通道）会忘。cliRunner buildPrompt 的 resume 分支给每轮用户文本追加一行〔平台提醒〕分行组织，勿文字墙。
- 验证：游戏工坊实测回环——阿查「咚」→@阿工→「收到」→@阿查→阿查第二次发言确认闭环→阿工第二次规范收尾（"本环节完成，无需交接"）；两条第二次发言都正常触发，第三次会被拦。

## v0.56.0 移除防刷屏 + 侧栏"对话中"指示灯
- 需求（用户）：去掉防刷屏（含自动接话模式）；侧栏工作区列表的会话上显示"正在对话中"。
- 防刷屏移除（hub.ts）：删除 MAX_SPEAKS_PER_MEMBER 每轮每人两次限制——成员在一条用户消息引发的连锁里可反复接话（接力/返工/讨论不设个人上限）；仅保留 MAX_TURNS_PER_CHAIN=20 总轮数硬安全网（防两人互相 @ 无限循环，触顶发系统提示"再说一声继续"）。自
由模式同步：selfTalkLoop 不再排除本轮已被显式 @ 的成员（skipFirst 停用），每轮全员重新判定、想接就接；工具成员仍每链至多被 @ 出场一次（toolFired，防工具循环）。
- 对话中指示：hub 导出 isGenerating(convId)（runs Map）；GET /api/conversations 每条附 running；ConversationDto.running。前端 store 加 generatingConvs（三通道维护：agent 的 message.new 置真、chat.idle/chat.stopped 置假、清单加载/刷新时按 running 合并——刷新页面也能恢复状态）；Sidebar 会话行标题右侧红色脉冲点+"对话中"。
- 验证：主会话 sleep 20 慢任务——生成中 running=true（含 sleep 期间），完成后自动 false；主智能体回复呈现规范分行（v0.55 格式提醒生效）。

## v0.56.1 去掉 20 轮接力上限；分行要求升级为平台级（所有后端）
- 用户观点：两人小组工作时就是互相 @，任何次数上限都会掐断真实工作流。MAX_TURNS_PER_CHAIN 与安全网提示全部移除——收敛靠任务群闭环纪律（交接/求决策/明确收尾）与「停止」按钮，用户完全掌控。
- 分行覆盖：之前模型后端只靠每轮注入的「消息换行」基本技能（可被删），现把要求并入 composeSystemPrompt 平台段【输出格式】（超两三行必须分行/列表，不可移除），与 CLI 侧每轮 footer 对齐——所有智能体、所有会话、每轮生效。
- 验证：万物生群阿查（模型后端）回复四层验收标准，逐条独立成行、结构清晰。另注：游戏工坊群已被用户删除（历史消息随群清理）。

## v0.57.0 协作四条 + 预览两处（用户反馈批量）
- 出图单轨（comfyui-pro 纪律第2条改写）：提交者等待期**不开任何新工作线**（哪怕与批次无关）——"与出图并行"被明确禁止，被点名只简短回应；本批交付评审后再开下一条线。线上技能已 PATCH。
- 一条消息至多 @ 一个人：runChain 的 @指派按**文本出现顺序只触发第一个**被 @ 成员，需要多人由带话链式传递（B 说完 @C）；群聊环境规则同步写入提示（用户消息不受限，仍可 @ 多人）。实测：阿查一条消息 @ 塔斯琪/彩音，只有彩音（唯一在群成员）被触发。
- .raw 音频可播：ComfyUI TTS 的 .raw 是无头 PCM（s16le/24000/mono，ffprobe 确认）——新端点 GET /ws-wav/*（同 /ws-view 路径安全）包 44 字节 WAV 头返回 audio/wav；FileViewer 把 raw 归为音频并走该端点。实测 200 audio/wav。
- 切回会话不再丢流式内容：openConv 原来用 DB 快照整体覆盖缓存——正在生成的消息 DB 里是旧片段，切回来"前面说的话消失"。改为按 id 合并、同消息保留内容更长的本地版本。

## v0.58.0 上下文用量环 + 手动压缩（输入框上方）
- GET /api/conversations/:id/context：取最近一轮 agent 消息 meta.usage.promptTokens 作为"已用"；窗口优先 provider.model_ctx（主智能体解析模型），CLI 会话无配置时按后端近似（dsh 524K/codex 272K/其他 200K，UI 标注"近似值"）。
- POST /api/conversations/:id/compact：memory.maybeCompress(id, force=true)——手动把可压缩历史全部收进滚动摘要，下一轮起生效（模型后端会话适用；CLI 会话按钮位显示"由 CLI 自管，可新建会话重置"）。
- CtxRing 组件：环形进度（<60% 绿 / <85% 黄 / 高红）+ 百分比；点开=明细（已用/窗口/来源模型/进度条）+ 🗜️压缩按钮。挂在 Composer 原运行模式 chip 行（所有会话可见；无用量数据时不渲染）。每轮生成结束自动刷新（订阅 generatingConvs）。
- 实测万物生群：17.4M/524K → 100% 红环——真实信号：累计上下文已爆表，CLI 在靠自动压缩硬撑，建议开新会话。

## v0.59.0 任务线：主智能体单聊的派活通道（不拉群，专属线程）
- 需求（用户）：单聊里主智能体可随时调用/创建成员干活——不是群，成员进"任务协作列表"；完成任务通知主智能体；用户点列表项可查看主智能体与成员的具体任务对话；可勾选技能让主智能体提前挂好；主智能体也能自建技能。
- 模型：lane = kind='lane' 的隐藏会话（members=[主智能体, 成员]，group_settings 复用群技能注入；conversations.parent_conversation_id 迁移列）。listConversations 排除 lane；GET /api/conversations/:id/lanes 供面板。
- 派活：POST /api/lanes {conversationId(父=主DM), agent(名), task, skills?[名]}——同成员复用同一 lane（技能可随再派活更新）；审批闸门同规则（完全访问免审）；lane 忙 409。
- 执行（hub.startLaneTask）：任务消息以 noQueue 方式落 lane（ingestUserMessage 新增 opts.noQueue：只展示不触发普通链——修复首测中主智能体抢答的问题）→ runAgentTurn(成员) → 成员有产出则自动唤醒主智能体复核（inputOverride：合格简短确认/不合格指出差距请对方继续/值得让用户知道的回主会话汇报）。
- 前端：LanePanel（主智能体 DM 右上角 🤝 任务 N，进行中红点，行=成员+最后回复预览+挂的技能，点击 openConv 进入 lane 全程普通聊天视图）。
- 提示词：功能地图 + 主智能体线上 systemPrompt 追加【任务线】用法段（curl $AH_API/api/lanes 模板）。修一处闸门 bug：lanes 审批通过后曾提前 return 不执行派活（schedules/bg-run 无此问题）。
- 验证：两次派活全链路通——首次建 lane+阿查执行；二次 reused=true 复用，阿查 1s 回复，主智能体自动复核"任务线复用正常"。

## v0.59.1 上下文用量修正：单次输入 ≠ 累计计费
- 现象（用户截图）：显示 17430K/524K=100%——17.4M 是把一轮里几十次 API 调用的输入**累加**了（每次调用都带全上下文，计费口径），不是上下文规模。
- 修正：llm.ts/cliRunner 在累计之外记录 maxPromptTokens（单次请求的最大输入=当前上下文规模，协议 usage 字段同步）；/api/conversations/:id/context 优先取 maxPromptTokens（旧消息无此字段时退回 promptTokens，会随新轮自动变准）。
- 窗口值 524K 来自 provider 配置的 strata 窗口，正确。

## v0.59.2 自动接话模式：喊名字即可，不再要求 @
- 需求（用户）：自动接话模式里成员不需要主动 @，直接称呼对方名字。
- 实现：composeSystemPrompt 的 group 上下文带 mode（getGroupSettings），群聊规则按模式区分——auto：「说话不需要 @，直接称呼名字（对方每轮都在判断要不要接）」；mention：保留"@ 至多一人、依次带话"。TASK_FLOW_NOTE 改为模式感知表述（派活方式看群模式；结尾三选一去掉了硬 @ 前缀）。触发层无需改动：auto 模式 selfTalkLoop 本就全员每轮判定，被点名者自然在判定范围内；@ 仍兼容（有人用 @ 也照常触发）。
- 模型后端每轮重建系统提示 → 立即生效；CLI 成员自其下一个新会话/首轮起生效。

## v0.60.0 CLI 会话支持主动压缩（摘要接力）
- 需求（用户）："不能主动执行自动压缩吗？"——CLI 会话此前面板只能看不能压。
- 实现：CLI 的"压缩"= **摘要接力**：memory.compressAndRotateCli(conversationId) = maybeCompress(force=true) 全量收摘要（除最近 1 条）→ DELETE cli_sessions（下轮全新 CLI 会话）→ cliRunner.buildPrompt 首轮注入【前情提要】（conv.summary 前 6000 字）。平台消息历史完全不动；失败保护：摘要没写成就不清会话。
- /api/conversations/:id/compact 按会话类型分流（CLI→轮转；模型后端→强制滚动摘要，原有）；/context 端点 compressible 恒真 + cli 标记；前端按钮 CLI 文案「压缩（摘要接力新会话）」带悬浮解释。
- 修 maybeCompress force 分支两处卡点：toFold 必须非空才继续；force 不受 MIN_FOLD/字数阈值约束。之前小消息量会话直接静默 return。
- 端到端实测：主会话压缩 → {"ok":true,"rotated":true}、summary 360 字、cli_sessions 清空；随后提问，主智能体在新 CLI 会话里准确复述压缩前的全部关键事实（点子王群成员/模式/流程）——接力成功。

## v0.60.1 @提及模式派活必须 @：闭环文案按模式生成强约束
- 现象（用户截图）：万物生群（@提及模式）主智能体写「下一步：主智能体 汇总…」只提名字不 @——平台不会触发任何人，流程停死。根因：v0.59.2 模式感知改造把 mention 模式的显式 @ 写弱了；且主智能体是 CLI 老会话，首轮注入的还是旧文案。
- 修复：TASK_FLOW_NOTE 改为 taskFlowNote(mode) 函数——mention 版开头即「本群是@提及模式：平台只认 @名字，交接/求决策必须写 @对方名字，只写名字等于没派出去，流程会停死」；auto 版明确「直接喊名字，不要写 @」。injectedSkillText 按群当前 mode 注入（模型后端每轮生效）。
- CLI 老会话补救：cliRunner 续接 footer 追加——任务群且 mention 模式时，每轮提醒「派活/交接必须写 @对方名字」。

## v0.61.0 侧栏可收起（手机刚需）
- store.sidebarOpen（localStorage ah.sidebar 记忆）+ toggleSidebar；App 条件渲染。
- 侧栏头部 ⟨ 收起按钮；收起后左上角浮动 ☰ 展开。
- 移动端体验：<768px 点击会话后自动收起侧栏，把屏幕还给聊天。

## v0.61.1 修复：模型后端工具审批不认「完全访问」
- 现象（用户截图）：会话已切完全访问，点子精修（模型后端）读工作区文件仍弹审批卡。
- 根因：v0.54.0 的"完全访问=预先授权"只覆盖了 CLI 路径（bg-run/schedules/lanes）；runner.ts 里模型后端工具闸门（APPROVAL_GATED：联网/ws_* 读文件、管理类、跨区）只看 requireToolApproval，不看权限。
- 修复：effectiveCliPermission 挪入 store.ts 统一实现（会话覆盖>智能体设定>全局默认）；api.ts 引用同一实现；runner.ts 工具闸门加 preAuthorized 豁免（完全访问 = 全部工具直通，含跨区）。
