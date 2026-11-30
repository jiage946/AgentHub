import { db, type Row } from './db.ts'
import { encryptSecret, decryptSecret } from './secrets.ts'
import { AppError, badRequest, jsonParse, newId, notFound, now, USER_MEMBER } from './utils.ts'
import type {
  AgentDto,
  ConversationDto,
  MemberDto,
  MessageDto,
  MessageMeta,
  ProviderDto,
  ProviderInput,
  SettingsDto,
} from '../../shared/protocol.ts'

// ---------------- 工具 ----------------
const s = (v: unknown): string | null => (v == null ? null : String(v))
const n = (v: unknown): number | null => (v == null ? null : Number(v))
const b = (v: unknown): boolean => Number(v ?? 0) === 1

// ---------------- Providers ----------------
export interface ProviderRaw {
  id: string
  name: string
  baseUrl: string
  apiKey: string // 明文，仅服务端内部使用，绝不出 REST/WS
  models: string[]
  createdAt: number
}

function rowToProviderRaw(r: Row): ProviderRaw {
  return {
    id: String(r.id),
    name: String(r.name),
    baseUrl: String(r.base_url),
    apiKey: decryptSecret(String(r.api_key_enc ?? '')),
    models: jsonParse<string[]>(r.models, []),
    createdAt: Number(r.created_at),
  }
}

export function providerToDto(p: ProviderRaw): ProviderDto {
  return {
    id: p.id,
    name: p.name,
    baseUrl: p.baseUrl,
    models: p.models,
    hasKey: p.apiKey.length > 0,
    createdAt: p.createdAt,
  }
}

function normalizeModels(input: unknown): string[] {
  const list = Array.isArray(input) ? input.map(String) : []
  return [...new Set(list.map((m) => m.trim()).filter(Boolean))]
}

export function listProviders(): ProviderDto[] {
  const rows = db.prepare('SELECT * FROM providers ORDER BY created_at').all() as Row[]
  return rows.map((r) => providerToDto(rowToProviderRaw(r)))
}

export function getProviderRaw(id: string): ProviderRaw {
  const r = db.prepare('SELECT * FROM providers WHERE id = ?').get(id)
  if (!r) throw notFound('提供商')
  return rowToProviderRaw(r as Row)
}

export function createProvider(input: ProviderInput): ProviderDto {
  const name = String(input?.name ?? '').trim()
  const baseUrl = String(input?.baseUrl ?? '').trim().replace(/\/+$/, '')
  if (!name) throw badRequest('提供商名称不能为空')
  if (!/^https?:\/\//.test(baseUrl)) throw badRequest('Base URL 必须是 http(s) 开头的完整地址，例如 https://api.deepseek.com/v1')
  const models = normalizeModels(input?.models)
  const id = newId('prov-')
  db.prepare(
    'INSERT INTO providers (id, name, base_url, api_key_enc, models, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(id, name, baseUrl, encryptSecret(String(input?.apiKey ?? '')), JSON.stringify(models), now())
  return providerToDto(getProviderRaw(id))
}

export function updateProvider(id: string, patch: Partial<ProviderInput>): ProviderDto {
  const p = getProviderRaw(id)
  const name = patch.name !== undefined ? String(patch.name).trim() || p.name : p.name
  const baseUrl =
    patch.baseUrl !== undefined
      ? String(patch.baseUrl).trim().replace(/\/+$/, '') || p.baseUrl
      : p.baseUrl
  if (!/^https?:\/\//.test(baseUrl)) throw badRequest('Base URL 必须是 http(s) 开头的完整地址')
  const models = patch.models !== undefined ? normalizeModels(patch.models) : p.models
  // apiKey：undefined=保持不变；''=清除；其他=替换
  const apiKey = patch.apiKey !== undefined ? String(patch.apiKey) : p.apiKey
  db.prepare('UPDATE providers SET name = ?, base_url = ?, api_key_enc = ?, models = ? WHERE id = ?').run(
    name,
    baseUrl,
    encryptSecret(apiKey),
    JSON.stringify(models),
    id,
  )
  return providerToDto(getProviderRaw(id))
}

export function deleteProvider(id: string) {
  getProviderRaw(id) // 不存在则抛错
  db.prepare('DELETE FROM providers WHERE id = ?').run(id)
  const st = getSettings()
  if (st.defaultProviderId === id) setSettings({ defaultProviderId: null, defaultModelId: null })
}

// ---------------- Settings ----------------
function getSetting(key: string): string | null {
  const r = db.prepare('SELECT value FROM settings WHERE key = ?').get(key)
  return r ? String((r as Row).value) : null
}
function setSetting(key: string, value: string | null) {
  if (value === null) db.prepare('DELETE FROM settings WHERE key = ?').run(key)
  else db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value)
}

export function getSettings(): SettingsDto {
  return {
    defaultProviderId: getSetting('defaultProviderId'),
    defaultModelId: getSetting('defaultModelId'),
  }
}

export function setSettings(patch: Partial<SettingsDto>): SettingsDto {
  if (patch.defaultProviderId !== undefined) {
    if (patch.defaultProviderId) getProviderRaw(patch.defaultProviderId)
    setSetting('defaultProviderId', patch.defaultProviderId)
  }
  if (patch.defaultModelId !== undefined) setSetting('defaultModelId', patch.defaultModelId)
  return getSettings()
}

// ---------------- Agents ----------------
export interface AgentRaw {
  id: string
  name: string
  avatar: string
  tagline: string
  systemPrompt: string
  modelMode: 'inherit' | 'custom'
  providerId: string | null
  modelId: string | null
  params: { temperature?: number }
  tools: string[]
  isParent: boolean
  archived: boolean
  createdAt: number
}

function rowToAgent(r: Row): AgentRaw {
  return {
    id: String(r.id),
    name: String(r.name),
    avatar: String(r.avatar ?? '🤖'),
    tagline: String(r.tagline ?? ''),
    systemPrompt: String(r.system_prompt ?? ''),
    modelMode: (r.model_mode === 'custom' ? 'custom' : 'inherit') as AgentRaw['modelMode'],
    providerId: s(r.provider_id),
    modelId: s(r.model_id),
    params: jsonParse(r.params, {}),
    tools: jsonParse<string[]>(r.tools, []),
    isParent: b(r.is_parent),
    archived: b(r.archived),
    createdAt: Number(r.created_at),
  }
}

export function agentToDto(a: AgentRaw): AgentDto {
  return {
    id: a.id,
    name: a.name,
    avatar: a.avatar,
    tagline: a.tagline,
    systemPrompt: a.systemPrompt,
    modelMode: a.modelMode,
    providerId: a.providerId,
    modelId: a.modelId,
    tools: a.tools,
    isParent: a.isParent,
    archived: a.archived,
    createdAt: a.createdAt,
  }
}

export function getAgentRaw(id: string): AgentRaw {
  const r = db.prepare('SELECT * FROM agents WHERE id = ?').get(id)
  if (!r) throw notFound('智能体')
  return rowToAgent(r as Row)
}

export function getParentAgent(): AgentRaw {
  const r = db.prepare('SELECT * FROM agents WHERE is_parent = 1 LIMIT 1').get()
  if (!r) throw new AppError('INTERNAL', '父智能体缺失（数据异常）', 500)
  return rowToAgent(r as Row)
}

export function listAgents(): AgentDto[] {
  const rows = db.prepare('SELECT * FROM agents WHERE archived = 0 ORDER BY is_parent DESC, created_at').all() as Row[]
  return rows.map((r) => agentToDto(rowToAgent(r)))
}

// ---------------- 模型解析 ----------------
export interface ResolvedModel {
  provider: ProviderRaw
  model: string
}

export function resolveModelForAgent(agent: AgentRaw): ResolvedModel {
  if (agent.modelMode === 'custom' && agent.providerId && agent.modelId) {
    return { provider: getProviderRaw(agent.providerId), model: agent.modelId }
  }
  const st = getSettings()
  if (!st.defaultProviderId || !st.defaultModelId) {
    throw new AppError('MODEL_NOT_CONFIGURED', '尚未配置默认模型：请到 设置 → 提供商 添加 API，并在 全局默认模型 中选择', 400)
  }
  return { provider: getProviderRaw(st.defaultProviderId), model: st.defaultModelId }
}

// ---------------- Conversations ----------------
interface ConvRow extends Row {}

export function listConversations(): ConversationDto[] {
  const rows = db.prepare('SELECT * FROM conversations ORDER BY created_at').all() as ConvRow[]
  return rows.map((r) => conversationToDto(r))
}

export function getConversationRaw(id: string): ConvRow {
  const r = db.prepare('SELECT * FROM conversations WHERE id = ?').get(id)
  if (!r) throw notFound('会话')
  return r as ConvRow
}

export function conversationToDto(r: ConvRow): ConversationDto {
  const members = (
    db.prepare('SELECT agent_id, position FROM group_members WHERE conversation_id = ? ORDER BY position').all(r.id) as Row[]
  )
    .map((m) => {
      const agentId = String(m.agent_id)
      if (agentId === USER_MEMBER) return { agentId: USER_MEMBER, name: '我', avatar: '🙋' }
      const a = db.prepare('SELECT name, avatar FROM agents WHERE id = ?').get(agentId) as Row | undefined
      if (!a) return null
      return { agentId, name: String(a.name), avatar: String(a.avatar ?? '🤖') }
    })
    .filter(Boolean) as MemberDto[]

  const last = db
    .prepare("SELECT content, created_at FROM messages WHERE conversation_id = ? AND kind = 'text' ORDER BY created_at DESC, id DESC LIMIT 1")
    .get(r.id) as Row | undefined
  const preview = last ? String(last.content).replace(/\s+/g, ' ').slice(0, 40) : null

  return {
    id: String(r.id),
    kind: String(r.kind) as 'dm' | 'group',
    title: s(r.title),
    members,
    createdAt: Number(r.created_at),
    lastMessageAt: last ? Number(last.created_at ?? null) : null,
    lastMessagePreview: preview,
  }
}

export function createDmConversation(agentId?: string | null): ConversationDto {
  const agent = agentId ? getAgentRaw(agentId) : getParentAgent()
  if (agent.archived) throw badRequest('该智能体已归档')
  const id = newId('conv-')
  db.prepare('INSERT INTO conversations (id, kind, title, created_at) VALUES (?, ?, ?, ?)').run(
    id,
    'dm',
    `与${agent.name}`,
    now(),
  )
  const stmt = db.prepare('INSERT INTO group_members (conversation_id, agent_id, position) VALUES (?, ?, ?)')
  stmt.run(id, USER_MEMBER, 0)
  stmt.run(id, agent.id, 1)
  return conversationToDto(getConversationRaw(id))
}

export function deleteConversation(id: string) {
  getConversationRaw(id)
  db.prepare('DELETE FROM messages WHERE conversation_id = ?').run(id)
  db.prepare('DELETE FROM group_members WHERE conversation_id = ?').run(id)
  db.prepare('DELETE FROM group_settings WHERE conversation_id = ?').run(id)
  db.prepare('DELETE FROM conversations WHERE id = ?').run(id)
}

export function renameConversation(id: string, title: string) {
  getConversationRaw(id)
  const t = String(title ?? '').trim()
  if (!t) throw badRequest('标题不能为空')
  db.prepare('UPDATE conversations SET title = ? WHERE id = ?').run(t.slice(0, 60), id)
  return conversationToDto(getConversationRaw(id))
}

// 会话中应答的智能体（M1：dm 里唯一的那个 agent；群逻辑在 M3 扩展）
export function responderAgentsFor(conversationId: string): AgentRaw[] {
  const rows = db
    .prepare('SELECT agent_id FROM group_members WHERE conversation_id = ? ORDER BY position')
    .all(conversationId) as Row[]
  const out: AgentRaw[] = []
  for (const r of rows) {
    const id = String(r.agent_id)
    if (id === USER_MEMBER) continue
    try {
      const a = getAgentRaw(id)
      if (!a.archived) out.push(a)
    } catch {
      /* 成员已被删除：跳过 */
    }
  }
  return out
}

// ---------------- Messages ----------------
interface MsgRow extends Row {}

export function listMessages(conversationId: string, opts: { limit?: number; before?: number } = {}): MessageDto[] {
  getConversationRaw(conversationId)
  const limit = Math.min(Math.max(opts.limit ?? 200, 1), 500)
  const before = opts.before ?? Number.MAX_SAFE_INTEGER
  const rows = db
    .prepare(
      'SELECT * FROM messages WHERE conversation_id = ? AND created_at < ? ORDER BY created_at DESC, id DESC LIMIT ?',
    )
    .all(conversationId, before, limit) as MsgRow[]
  return rows.reverse().map(rowToMessageDto)
}

export function rowToMessageDto(r: MsgRow): MessageDto {
  let agentName: string | null = null
  let agentAvatar: string | null = null
  if (r.sender_agent_id) {
    const a = db.prepare('SELECT name, avatar FROM agents WHERE id = ?').get(String(r.sender_agent_id)) as Row | undefined
    if (a) {
      agentName = String(a.name)
      agentAvatar = String(a.avatar ?? '🤖')
    }
  }
  return {
    id: String(r.id),
    conversationId: String(r.conversation_id),
    kind: (String(r.kind) as MessageDto['kind']) || 'text',
    senderType: String(r.sender_type) as MessageDto['senderType'],
    senderAgentId: s(r.sender_agent_id),
    content: String(r.content ?? ''),
    meta: jsonParse<MessageMeta | null>(r.meta, null),
    createdAt: Number(r.created_at),
    agentName,
    agentAvatar,
  }
}

export interface InsertMessageInput {
  conversationId: string
  senderType: 'user' | 'agent' | 'system'
  senderAgentId?: string | null
  content: string
  kind?: 'text' | 'task' | 'system'
  meta?: MessageMeta | null
}

export function insertMessage(input: InsertMessageInput): string {
  const id = newId('msg-')
  db.prepare(
    'INSERT INTO messages (id, conversation_id, kind, sender_type, sender_agent_id, content, meta, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(
    id,
    input.conversationId,
    input.kind ?? 'text',
    input.senderType,
    input.senderAgentId ?? null,
    input.content,
    input.meta ? JSON.stringify(input.meta) : null,
    now(),
  )
  return id
}

export function updateMessage(id: string, content: string, meta?: MessageMeta | null) {
  if (meta !== undefined) {
    db.prepare('UPDATE messages SET content = ?, meta = ? WHERE id = ?').run(content, meta ? JSON.stringify(meta) : null, id)
  } else {
    db.prepare('UPDATE messages SET content = ? WHERE id = ?').run(content, id)
  }
}

// 用于组装上下文：返回时间正序的可用消息（跳过失败/停止的空消息与系统行）
export function historyForContext(conversationId: string, maxCount = 50) {
  const rows = db
    .prepare(
      "SELECT * FROM (SELECT * FROM messages WHERE conversation_id = ? AND kind = 'text' ORDER BY created_at DESC, id DESC LIMIT ?) ORDER BY created_at ASC, id ASC",
    )
    .all(conversationId, maxCount) as MsgRow[]
  return rows
}

// ---------------- Usage ----------------
export function recordUsage(input: {
  conversationId: string | null
  agentId: string | null
  purpose: string
  provider: string
  model: string
  promptTokens?: number
  completionTokens?: number
}) {
  db.prepare(
    'INSERT INTO usage_log (id, conversation_id, agent_id, purpose, provider, model, prompt_tokens, completion_tokens, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(
    newId('use-'),
    input.conversationId,
    input.agentId,
    input.purpose,
    input.provider,
    input.model,
    input.promptTokens ?? null,
    input.completionTokens ?? null,
    now(),
  )
}
