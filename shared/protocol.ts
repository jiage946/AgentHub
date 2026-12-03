// 前后端共享的消息协议（仅类型，编译期擦除，无运行时依赖）

// ---------- 基础 DTO ----------
export interface ProviderDto {
  id: string
  name: string
  baseUrl: string
  models: string[]
  hasKey: boolean
  /** 自动压缩触发阈值（百分比 1~100，0=关闭）。达到 模型上下文×百分比 时折叠旧消息 */
  ctxPercent?: number
  /** 各模型最大上下文（token），由"获取模型"探测或手动填写；未知则不压缩 */
  modelCtx?: Record<string, number>
  createdAt: number
  vision: boolean
}

export interface SettingsDto {
  defaultProviderId: string | null
  defaultModelId: string | null
  /** CLI 智能体 / 主智能体 CLI 模式的默认工作区权限（未单独设置时继承） */
  defaultCliPermission?: CliPermission
  /** 工具调用前需要用户审批（联网/工作区/管理类），默认开启 */
  requireToolApproval?: boolean
  /** 默认群技能：新建群（含主智能体经工具/接口建的群）自动带上这些技能 */
  defaultGroupSkillIds?: string[]
}

/** CLI 编程智能体后端类型 */
export type CliBackendKind = 'dsh' | 'codex' | 'claude'

/** CLI 在工作区的权限档位（映射到各 CLI 的沙箱/权限模式） */
export type CliPermission = 'read-only' | 'workspace-write' | 'full-access'

/** 权限档位的展示文案（前端多处复用） */
export const CLI_PERMISSION_OPTIONS: { v: CliPermission; label: string; desc: string }[] = [
  { v: 'read-only', label: '只读', desc: '只能查看文件，不能修改' },
  { v: 'workspace-write', label: '工作区可写', desc: '在工作区内读写、执行命令（推荐）' },
  { v: 'full-access', label: '完全访问', desc: '可越出工作区读写，谨慎' },
]

export interface AgentDto {
  id: string
  name: string
  avatar: string
  tagline: string
  systemPrompt: string
  /** role=角色（自动接话可自由参与）| tool=工具（仅被 @ 时回应） */
  kind: 'role' | 'tool'
  modelMode: 'inherit' | 'custom'
  providerId: string | null
  modelId: string | null
  tools: string[]
  isParent: boolean
  archived: boolean
  /** 收藏：列表置顶 */
  favorite: boolean
  createdAt: number
  /** provider=模型 API（默认）| cli=本机 CLI 编程智能体（带工作区） */
  backend: 'provider' | 'cli'
  cliKind: CliBackendKind | null
  /** CLI 后端的绝对工作区路径（进程 cwd） */
  workspace: string | null
  /** 工作区权限；null=继承设置页的默认值 */
  cliPermission: CliPermission | null
  /** CLI 模型来源："providerId::modelId" = 用 Agent Hub 里配置的模型；null = CLI 自身账号 */
  cliModel: string | null
}

export interface MemberDto {
  agentId: string // USER_MEMBER 哨兵表示用户本人
  name: string
  avatar: string
}

export interface ConversationDto {
  id: string
  kind: 'dm' | 'group'
  title: string | null
  members: MemberDto[]
  createdAt: number
  lastMessageAt: number | null
  lastMessagePreview: string | null
  group?: GroupSettingsDto | null // kind === 'group' 时存在
  /** 滚动摘要（前情提要）与其覆盖到的消息水位 */
  summary?: string | null
  summaryUpto?: number | null
  /** 该会话此刻是否有进行中的生成（侧栏「正在对话」指示） */
  running?: boolean
  /** 主智能体 DM 的运行模式覆盖：设置后该会话主智能体经本机 CLI + 工作区回答 */
  cliKind?: CliBackendKind | null
  cliWorkspace?: string | null
  /** 本会话 CLI 权限；null=继承设置页默认 */
  cliPermission?: CliPermission | null
  cliModel?: string | null
}

export interface GroupSettingsDto {
  mode: 'mention' | 'auto'
  maxRounds: number
  allowHandoff: boolean
  /** 群技能：勾选的普通技能 id，群成员在本群免 / 自动带上 */
  skillIds?: string[]
  /** 任务群：锁定 @提及驱动 + 内置流程闭环纪律（每轮注入所有成员） */
  taskMode?: boolean
}

/** 消息附带的图片（上传后引用 /uploads/ 路径） */
export interface ChatAttachment {
  name: string
  url: string
  mime: string
  size?: number
}

export interface MessageMeta {
  /** 后台任务完成卡片（系统消息）：客户端渲染为可展开详情的卡片 */
  bg?: {
    id: string
    st: 'done' | 'fail' | 'timeout'
    label: string
    secs: number
    exit: number | null
    by: string
    tail: string
  }
  model?: string
  provider?: string
  /** 系统消息附带的跳转目标（如"群聊已创建"→ 去聊天按钮） */
  jump?: { kind: 'conversation' | 'agent'; id: string; name: string }
  usage?: { promptTokens?: number; completionTokens?: number; maxPromptTokens?: number }
  error?: string
  stopped?: boolean
  /** 用户消息使用的技能名（/技能 触发） */
  skill?: string
  skills?: string[]
  /** 由定时任务到点注入的用户消息（spec 为触发规则原文，by 为创建者） */
  scheduled?: { spec: string; by?: string }
  /** 任务线派活消息（by=派活者；queued=当时线忙先排队） */
  laneTask?: { by: string; queued?: boolean }
  toolCalls?: { tool: string; argsBrief?: string; ms?: number; state?: 'running' | 'done' | 'error'; created?: { kind: 'conversation' | 'agent'; id: string; name: string } }[]
  /** CLI 工作区模式下模型输出的推理/思考过程（累积文本） */
  thinking?: string
  handoff?: { from: string; to: string; instruction?: string }
  dispatch?: { speakers: string[]; reason?: string }
  /** 自动模式判定透明化：每个成员"要不要接话"的判定结果 */
  judgments?: { name: string; v: 'yes' | 'ignore' | 'error'; ms?: number; reason?: string }[]
  /** 全员沉默时兜底发言的成员名 */
  fallback?: string
  /** 系统行子类型：event=群事件（可见、进上下文），缺省为仅展示用的调试行 */
  event?: boolean
  [k: string]: unknown
  /** 用户消息附带的图片 */
  attachments?: ChatAttachment[]
}

export interface MessageDto {
  id: string
  conversationId: string
  kind: 'text' | 'task' | 'system'
  senderType: 'user' | 'agent' | 'system'
  senderAgentId: string | null
  content: string
  meta: MessageMeta | null
  createdAt: number
  // 渲染辅助（服务端 join 出来）
  agentName?: string | null
  agentAvatar?: string | null
}

// ---------- WS 协议 ----------
export type WsClientEvent =
  | { type: 'chat.send'; conversationId: string; content: string; attachments?: ChatAttachment[] }
  | { type: 'chat.retry'; conversationId: string }
  | { type: 'chat.stop'; conversationId: string }
  | { type: 'approval.respond'; approvalId: string; decision: 'allow' | 'always' | 'deny' }

export type WsServerEvent =
  | { type: 'message.new'; message: MessageDto } // 已落库的完整消息（用户/系统）
  | { type: 'message.deleted'; messageId: string; conversationId: string }
  | { type: 'message.started'; messageId: string; conversationId: string; senderAgentId: string; senderName: string; senderAvatar: string }
  | { type: 'message.delta'; messageId: string; text: string }
  | { type: 'message.completed'; messageId: string; content: string; meta: MessageMeta }
  | { type: 'message.error'; messageId: string; error: string }
  | { type: 'task.progress'; messageId: string; step: number; tool: string; state: 'running' | 'done' | 'error'; brief?: string }
  | { type: 'bg.update'; task: BgTaskDto }
  | { type: 'approval.request'; approvalId: string; conversationId: string; messageId: string; agentName: string; tool: string; argsBrief: string }
  | { type: 'approval.resolved'; approvalId: string; decision: 'allow' | 'always' | 'deny'; timedOut?: boolean }
  | { type: 'message.thinking'; messageId: string; text: string }
  | { type: 'chat.stopped'; conversationId: string }
  | { type: 'chat.idle'; conversationId: string } // 本轮不会再有回复（含无人接话/调度失败），前端据此复位
  | { type: 'roster.changed'; what: string } // 智能体/会话清单有变化（管理工具或 API 创建、删除等），前端刷新侧栏
  | { type: 'error'; code: string; message: string }

export const USER_MEMBER = '__user__'

// ---------- REST 辅助 ----------
export interface ProviderInput {
  name: string
  baseUrl: string
  apiKey?: string
  models: string[]
  ctxPercent?: number
  modelCtx?: Record<string, number>
  /** 该提供商的模型是否支持图片输入（看图）。默认开启 */
  vision?: boolean
}

export interface AgentInput {
  name?: string
  avatar?: string
  tagline?: string
  kind?: 'role' | 'tool'
  systemPrompt?: string
  modelMode?: 'inherit' | 'custom'
  providerId?: string | null
  modelId?: string | null
  params?: { temperature?: number }
  tools?: string[]
  backend?: 'provider' | 'cli'
  cliKind?: CliBackendKind | null
  workspace?: string | null
  cliModel?: string | null
  cliPermission?: CliPermission | null
}

/** 本机 CLI 后端的探测结果（供前端编辑器展示可用性） */
export interface CliBackendInfo {
  kind: CliBackendKind
  label: string
  bin: string
  available: boolean
  version?: string
  hint?: string
}

// ---------- 技能（输入框 / 唤起） ----------
/** 后台任务快照（内存态，服务重启清空） */
export interface BgTaskDto {
  id: string
  conversationId: string
  label: string
  command: string
  state: 'running' | 'done' | 'failed' | 'killed'
  startedAt: number
  endedAt?: number
  exitCode?: number | null
  tail: string
}

export interface SkillDto {
  id: string
  name: string
  emoji: string
  description: string
  content: string
  builtin: boolean
  /** 基本技能：每个会话自动注入、随时生效（区别于 / 调用的普通技能） */
  isBasic: boolean
  /** 收藏：/ 菜单与列表置顶 */
  favorite: boolean
  createdAt: number
}

export interface SkillInput {
  name?: string
  emoji?: string
  description?: string
  content?: string
}

/** 定时任务：到点后由平台以用户消息注入目标会话（走正常应答管线） */
export interface ScheduleDto {
  id: string
  conversationId: string
  /** 到点注入的消息正文（可含 @成员 与 /技能） */
  content: string
  specType: 'cron' | 'once'
  /** cron：5 段表达式；once：ISO 本地时间 */
  spec: string
  enabled: boolean
  createdBy: string | null
  createdAt: number
  lastRun: number | null
  nextRun: number | null
  runCount: number
}

export interface TestResult {
  ok: boolean
  latencyMs?: number
  reply?: string
  error?: string
}

export interface ToolInfoDto {
  id: string
  name: string
  description: string
}

export interface UsageSummary {
  totals: { calls: number; promptTokens: number; completionTokens: number }
  byModel: { provider: string; model: string; calls: number; promptTokens: number; completionTokens: number }[]
  byDay: { day: string; calls: number; tokens: number }[]
}
