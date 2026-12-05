import fs from 'node:fs'
import { db, type Row } from './db.ts'
import { encryptSecret, decryptSecret } from './secrets.ts'
import { PARENT_AGENT_ID, taskFlowNote } from './prompts.ts'
import { AppError, badRequest, jsonParse, newId, notFound, now, USER_MEMBER } from './utils.ts'
import type {
  AgentDto,
  AgentInput,
  CliBackendKind,
  CliPermission,
  ConversationDto,
  MemberDto,
  MessageDto,
  MessageMeta,
  ProviderDto,
  ProviderInput,
  ScheduleDto,
  SettingsDto,
  SkillDto,
  SkillInput,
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
  ctxPercent: number
  modelCtx: Record<string, number>
  vision: boolean
  createdAt: number
}

/** 压缩阈值百分比：0（关闭）或 1~100，默认 90 */
export function normCtxPercent(v: unknown): number {
  const n = Math.round(Number(v))
  if (!Number.isFinite(n) || n < 0) return 90
  return Math.min(Math.max(n, 0), 100)
}

function normModelCtx(v: unknown): Record<string, number> {
  const out: Record<string, number> = {}
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      const n = Math.round(Number(val))
      if (k && Number.isFinite(n) && n >= 64) out[k] = Math.min(n, 4_000_000)
    }
  }
  return out
}

function rowToProviderRaw(r: Row): ProviderRaw {
  return {
    id: String(r.id),
    name: String(r.name),
    baseUrl: String(r.base_url),
    apiKey: decryptSecret(String(r.api_key_enc ?? '')),
    models: jsonParse<string[]>(r.models, []),
    ctxPercent: Number(r.ctx_percent ?? 90),
    modelCtx: jsonParse<Record<string, number>>(r.model_ctx, {}),
    vision: b(r.vision),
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
    vision: p.vision,
    ctxPercent: p.ctxPercent,
    modelCtx: p.modelCtx,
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
    'INSERT INTO providers (id, name, base_url, api_key_enc, models, ctx_percent, model_ctx, vision, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(
    id,
    name,
    baseUrl,
    encryptSecret(String(input?.apiKey ?? '')),
    JSON.stringify(models),
    normCtxPercent(input?.ctxPercent ?? 90),
    JSON.stringify(normModelCtx(input?.modelCtx)),
    now(),
  )
  autoSetDefaultIfUnset() // 还没有任何默认模型时，新添加的提供商自动顶上
  return providerToDto(getProviderRaw(id))
}

/**
 * 便捷默认：未设置全局默认模型时，选第一个"有模型"的提供商 + 其第一个模型。
 * 仅在当前完全未配置默认时生效，绝不覆盖用户手动选过的值。
 */
export function autoSetDefaultIfUnset(): boolean {
  const st = getSettings()
  if (st.defaultProviderId && st.defaultModelId) return false
  const provs = (db.prepare('SELECT * FROM providers ORDER BY created_at').all() as Row[]).map(rowToProviderRaw)
  const first = provs.find((p) => p.models.length > 0)
  if (!first) return false
  setSetting('defaultProviderId', first.id)
  setSetting('defaultModelId', first.models[0])
  return true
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
  const ctxPercent = patch.ctxPercent !== undefined ? normCtxPercent(patch.ctxPercent) : p.ctxPercent
  const modelCtx = patch.modelCtx !== undefined ? normModelCtx(patch.modelCtx) : p.modelCtx
  db.prepare(
    'UPDATE providers SET name = ?, base_url = ?, api_key_enc = ?, models = ?, ctx_percent = ?, model_ctx = ?, vision = ? WHERE id = ?',
  ).run(
    name,
    baseUrl,
    encryptSecret(apiKey),
    JSON.stringify(models),
    ctxPercent,
    JSON.stringify(modelCtx),
    patch.vision !== undefined ? (patch.vision ? 1 : 0) : p.vision ? 1 : 0,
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

/** 会话有效运行权限（会话覆盖 > 智能体设定 > 全局默认）。"完全访问 = 预先授权"的审批豁免统一走这里 */
export function effectiveCliPermission(conversationId: string, agentId?: string | null): string {
  try {
    const conv = getConversationRaw(conversationId) as unknown as Record<string, unknown>
    if (conv.cli_permission === 'read-only' || conv.cli_permission === 'workspace-write' || conv.cli_permission === 'full-access') return String(conv.cli_permission)
  } catch { /* ignore */ }
  if (agentId) {
    try {
      const a = getAgentRaw(agentId)
      if (a.cliPermission) return a.cliPermission
    } catch { /* ignore */ }
  }
  return getSettings().defaultCliPermission ?? 'workspace-write'
}

export function getSettings(): SettingsDto {
  const perm = getSetting('cliPermDefault')
  let defaultGroupSkillIds: string[] = []
  try {
    const parsed = JSON.parse(getSetting('defaultGroupSkillIds') ?? '[]')
    if (Array.isArray(parsed)) defaultGroupSkillIds = parsed.map(String)
  } catch {
    /* 忽略坏值 */
  }
  return {
    defaultProviderId: getSetting('defaultProviderId'),
    defaultModelId: getSetting('defaultModelId'),
    defaultCliPermission:
      perm === 'read-only' || perm === 'workspace-write' || perm === 'full-access' ? perm : 'full-access',
    requireToolApproval: getSetting('requireToolApproval') !== '0',
    defaultGroupSkillIds,
  }
}

export function setSettings(patch: Partial<SettingsDto>): SettingsDto {
  if (patch.defaultProviderId !== undefined) {
    if (patch.defaultProviderId) getProviderRaw(patch.defaultProviderId)
    setSetting('defaultProviderId', patch.defaultProviderId)
  }
  if (patch.defaultModelId !== undefined) setSetting('defaultModelId', patch.defaultModelId)
  if (patch.requireToolApproval !== undefined) setSetting('requireToolApproval', patch.requireToolApproval ? '1' : '0')
  if (patch.defaultCliPermission !== undefined) {
    const p = patch.defaultCliPermission
    if (p !== 'read-only' && p !== 'workspace-write' && p !== 'full-access') throw badRequest('未知的工作区权限')
    setSetting('cliPermDefault', p)
  }
  if (patch.defaultGroupSkillIds !== undefined) {
    setSetting('defaultGroupSkillIds', JSON.stringify(patch.defaultGroupSkillIds.map(String)))
  }
  return getSettings()
}

// ---------------- Agents ----------------
export interface AgentRaw {
  id: string
  name: string
  avatar: string
  tagline: string
  kind: 'role' | 'tool'
  systemPrompt: string
  modelMode: 'inherit' | 'custom'
  providerId: string | null
  modelId: string | null
  params: { temperature?: number }
  tools: string[]
  isParent: boolean
  archived: boolean
  favorite: boolean
  createdAt: number
  backend: 'provider' | 'cli'
  cliKind: CliBackendKind | null
  workspace: string | null
  cliPermission: CliPermission | null
  cliModel: string | null
}

const parseCliPerm = (v: unknown): CliPermission | null =>
  v === 'read-only' || v === 'workspace-write' || v === 'full-access' ? (v as CliPermission) : null

/** 解析并校验 CLI 模型引用 "providerId::modelId"（dsh 使用自身配置，忽略该字段） */
function parseCliModel(v: unknown, _cliKind?: CliBackendKind | null): string | null {
  if (v === null || v === undefined || v === '') return null
  const ref = String(v)
  if (ref === 'self') return 'self'
  const i = ref.indexOf('::')
  if (i <= 0 || i === ref.length - 2) throw badRequest('CLI 模型引用格式应为 providerId::modelId')
  const pid = ref.slice(0, i)
  const model = ref.slice(i + 2)
  const p = db.prepare('SELECT models FROM providers WHERE id = ?').get(pid) as Row | undefined
  if (!p) throw badRequest('CLI 模型引用的供应商不存在')
  const models = jsonParse<string[]>(p.models, [])
  if (!models.includes(model)) throw badRequest('CLI 模型不在该供应商的模型列表里')
  return ref
}

/** 把 "providerId::modelId" 解成 CLI 可用的连接参数；引用失效时返回 null（回退 CLI 自身账号） */
export function resolveCliModel(ref: string | null): { baseUrl: string; apiKey: string; model: string; providerName: string; vision: boolean; contextWindow: number | null } | null {
  if (!ref) return null
  const i = ref.indexOf('::')
  if (i <= 0) return null
  const p = db.prepare('SELECT * FROM providers WHERE id = ?').get(ref.slice(0, i)) as Row | undefined
  if (!p) return null
  const model = ref.slice(i + 2)
  const ctxMap = jsonParse<Record<string, number>>((p as Row).model_ctx, {})
  return {
    baseUrl: String(p.base_url ?? ''),
    apiKey: decryptSecret(String(p.api_key_enc ?? '')),
    model,
    providerName: String(p.name ?? ''),
    vision: b((p as Row).vision),
    contextWindow: Number(ctxMap?.[model]) > 0 ? Number(ctxMap[model]) : null,
  }
}

function rowToAgent(r: Row): AgentRaw {
  return {
    id: String(r.id),
    name: String(r.name),
    avatar: String(r.avatar ?? '🤖'),
    tagline: String(r.tagline ?? ''),
    kind: (r.kind === 'tool' ? 'tool' : 'role') as 'role' | 'tool',
    systemPrompt: String(r.system_prompt ?? ''),
    modelMode: (r.model_mode === 'custom' ? 'custom' : 'inherit') as AgentRaw['modelMode'],
    providerId: s(r.provider_id),
    modelId: s(r.model_id),
    params: jsonParse(r.params, {}),
    tools: jsonParse<string[]>(r.tools, []),
    isParent: b(r.is_parent),
    archived: b(r.archived),
    favorite: b(r.favorite),
    createdAt: Number(r.created_at),
    backend: (r.backend === 'cli' ? 'cli' : 'provider') as 'provider' | 'cli',
    cliKind: (r.cli_kind === 'dsh' || r.cli_kind === 'codex' || r.cli_kind === 'claude' ? r.cli_kind : null) as CliBackendKind | null,
    workspace: s(r.workspace),
    cliPermission: parseCliPerm(r.cli_permission),
    cliModel: r.cli_model == null ? null : String(r.cli_model),
  }
}

export function agentToDto(a: AgentRaw): AgentDto {
  return {
    id: a.id,
    name: a.name,
    avatar: a.avatar,
    tagline: a.tagline,
    kind: a.kind,
    systemPrompt: a.systemPrompt,
    modelMode: a.modelMode,
    providerId: a.providerId,
    modelId: a.modelId,
    tools: a.tools,
    isParent: a.isParent,
    archived: a.archived,
    favorite: a.favorite,
    createdAt: a.createdAt,
    backend: a.backend,
    cliKind: a.cliKind,
    workspace: a.workspace,
    cliPermission: a.cliPermission,
    cliModel: a.cliModel,
  }
}

/** 收藏开关（智能体/技能） */
export function setAgentFavorite(id: string, on: boolean): AgentDto {
  const r = db.prepare('SELECT id FROM agents WHERE id = ?').get(id)
  if (!r) throw notFound('智能体')
  db.prepare('UPDATE agents SET favorite = ? WHERE id = ?').run(on ? 1 : 0, id)
  return agentToDto(getAgentRaw(id))
}

export function setSkillFavorite(id: string, on: boolean): SkillDto {
  const r = db.prepare('SELECT id FROM skills WHERE id = ?').get(id)
  if (!r) throw notFound('技能')
  db.prepare('UPDATE skills SET favorite = ? WHERE id = ?').run(on ? 1 : 0, id)
  return rowToSkill(db.prepare('SELECT * FROM skills WHERE id = ?').get(id) as Row)
}

export function getAgentRaw(id: string): AgentRaw {
  const r = db.prepare('SELECT * FROM agents WHERE id = ?').get(id)
  if (!r) throw notFound('智能体')
  return rowToAgent(r as Row)
}

export function getParentAgent(): AgentRaw {
  const r = db.prepare('SELECT * FROM agents WHERE is_parent = 1 LIMIT 1').get()
  if (!r) throw new AppError('INTERNAL', '主智能体缺失（数据异常）', 500)
  return rowToAgent(r as Row)
}

export function listAgents(): AgentDto[] {
  const rows = db.prepare('SELECT * FROM agents WHERE archived = 0 ORDER BY is_parent DESC, favorite DESC, created_at').all() as Row[]
  return rows.map((r) => agentToDto(rowToAgent(r)))
}

// ---------------- Agent 写操作（M2） ----------------
function clampTemperature(v: unknown): number | undefined {
  if (typeof v !== 'number' || !Number.isFinite(v)) return undefined
  return Math.min(Math.max(v, 0), 2)
}

function validateCustomModel(modelMode: 'inherit' | 'custom', providerId: string | null, modelId: string | null) {
  if (modelMode !== 'custom') return
  if (!providerId || !modelId) throw badRequest('自定义模型需要同时选择提供商与模型')
  const p = getProviderRaw(providerId)
  if (p.models.length && !p.models.includes(modelId)) throw badRequest('所选模型不在该提供商的模型列表中')
}

export function createAgent(input: AgentInput): AgentDto {
  const name = String(input?.name ?? '').trim()
  if (!name) throw badRequest('智能体名称不能为空')
  const systemPrompt = String(input?.systemPrompt ?? '').trim()
  const backend = input?.backend === 'cli' ? 'cli' : 'provider'
  if (backend === 'provider' && !systemPrompt) throw badRequest('系统设定不能为空')
  let cliKind: CliBackendKind | null = null
  let workspace: string | null = null
  if (backend === 'cli') {
    cliKind = input?.cliKind ?? null
    if (cliKind !== 'dsh' && cliKind !== 'codex' && cliKind !== 'claude') {
      throw badRequest('CLI 智能体需要选择具体的 CLI（dsh / codex / claude）')
    }
    workspace = String(input?.workspace ?? '').trim() || null
    if (!workspace) throw badRequest('CLI 智能体需要填写工作区路径（绝对路径）')
    if (!workspace.startsWith('/')) throw badRequest('工作区必须是绝对路径')
  }
  const cliPermission = parseCliPerm(input?.cliPermission ?? null)
  const cliModel = backend === 'cli' ? parseCliModel(input?.cliModel ?? null, cliKind) : null
  const modelMode = input?.modelMode === 'custom' ? 'custom' : 'inherit'
  const providerId = modelMode === 'custom' ? String(input?.providerId ?? '') || null : null
  const modelId = modelMode === 'custom' ? String(input?.modelId ?? '') || null : null
  validateCustomModel(modelMode, providerId, modelId)
  const temperature = clampTemperature(input?.params?.temperature)
  const params = temperature === undefined ? {} : { temperature }
  const tools = Array.isArray(input?.tools) ? [...new Set(input.tools.map(String).filter(Boolean))] : []
  const kind = input?.kind === 'tool' ? 'tool' : 'role'
  const id = newId('agent-')
  db.prepare(
    `INSERT INTO agents (id, name, avatar, tagline, system_prompt, model_mode, provider_id, model_id, params, tools, kind, backend, cli_kind, workspace, cli_permission, cli_model, is_parent, archived, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?)`,
  ).run(
    id,
    name,
    String(input?.avatar ?? '').trim() || '🤖',
    String(input?.tagline ?? '').slice(0, 60),
    systemPrompt,
    modelMode,
    providerId,
    modelId,
    JSON.stringify(params),
    JSON.stringify(tools),
    kind,
    backend,
    cliKind,
    workspace,
    cliPermission,
    cliModel,
    now(),
  )
  if (workspace) registerKnownWorkspace(workspace)
  return agentToDto(getAgentRaw(id))
}

export function updateAgent(id: string, patch: AgentInput): AgentDto {
  const a = getAgentRaw(id)
  const name = patch.name !== undefined ? String(patch.name).trim() || a.name : a.name
  const avatar = patch.avatar !== undefined ? String(patch.avatar).trim() || a.avatar : a.avatar
  const tagline = patch.tagline !== undefined ? String(patch.tagline).slice(0, 60) : a.tagline
  const systemPrompt =
    patch.systemPrompt !== undefined ? String(patch.systemPrompt).trim() || a.systemPrompt : a.systemPrompt

  let modelMode = a.modelMode
  let providerId = a.providerId
  let modelId = a.modelId
  if (!a.isParent) {
    // 父智能体模型 = 全局默认，不开放改
    if (patch.modelMode !== undefined) modelMode = patch.modelMode === 'custom' ? 'custom' : 'inherit'
    if (modelMode === 'custom') {
      providerId = patch.providerId !== undefined ? (String(patch.providerId) || providerId) : providerId
      modelId = patch.modelId !== undefined ? (String(patch.modelId) || modelId) : modelId
      validateCustomModel('custom', providerId, modelId)
    } else {
      providerId = null
      modelId = null
    }
  }

  let paramsJson = JSON.stringify(a.params)
  if (patch.params !== undefined) {
    const t = clampTemperature((patch.params as { temperature?: unknown })?.temperature)
    paramsJson = JSON.stringify(t === undefined ? {} : { temperature: t })
  }
  let toolsJson = JSON.stringify(a.tools)
  if (patch.tools !== undefined) {
    const tools = Array.isArray(patch.tools) ? [...new Set(patch.tools.map(String).filter(Boolean))] : []
    toolsJson = JSON.stringify(tools)
  }
  const kind = patch.kind === 'tool' ? 'tool' : patch.kind === 'role' ? 'role' : a.kind

  let backend = a.backend
  let cliKind = a.cliKind
  let workspace = a.workspace
  let cliPermission = a.cliPermission
  let cliModel = a.cliModel
  if (patch.backend !== undefined) backend = patch.backend === 'cli' ? 'cli' : 'provider'
  if (patch.cliKind !== undefined) cliKind = patch.cliKind
  if (patch.workspace !== undefined) workspace = String(patch.workspace).trim() || null
  if (patch.cliPermission !== undefined) cliPermission = patch.cliPermission === null ? null : parseCliPerm(patch.cliPermission)
  if (patch.cliModel !== undefined) cliModel = patch.cliModel === null ? null : parseCliModel(patch.cliModel, undefined)
  if (backend === 'cli') {
    if (cliKind !== 'dsh' && cliKind !== 'codex' && cliKind !== 'claude') throw badRequest('CLI 智能体需要选择具体的 CLI（dsh / codex / claude）')
    if (!workspace) throw badRequest('CLI 智能体需要填写工作区路径（绝对路径）')
    if (!workspace.startsWith('/')) throw badRequest('工作区必须是绝对路径')
  } else {
    cliKind = null
    workspace = null
    cliPermission = null
    cliModel = null
  }
  if (cliKind) {
    // 校验最终组合的模型引用（patch 只带 cliKind 变化时也要保证指向真实供应商）
    if (cliModel) parseCliModel(cliModel, cliKind)
  }
  // CLI 配置变化会让既有 CLI 会话上下文失效：清掉，下条消息从头开新会话
  const cliCfgChanged = backend !== a.backend || cliKind !== a.cliKind || workspace !== a.workspace
  if (cliCfgChanged) db.prepare('DELETE FROM cli_sessions WHERE agent_id = ?').run(id)

  db.prepare(
    'UPDATE agents SET name = ?, avatar = ?, tagline = ?, system_prompt = ?, model_mode = ?, provider_id = ?, model_id = ?, params = ?, tools = ?, kind = ?, backend = ?, cli_kind = ?, workspace = ?, cli_permission = ?, cli_model = ? WHERE id = ?',
  ).run(name, avatar, tagline, systemPrompt, modelMode, providerId, modelId, paramsJson, toolsJson, a.isParent ? 'role' : kind, backend, cliKind, workspace, cliPermission, cliModel, id)
  if (workspace) registerKnownWorkspace(workspace)
  return agentToDto(getAgentRaw(id))
}

/** 归档（软删除）。历史消息保留；引用该智能体的会话不再由其应答。 */
/** 彻底删除智能体：单聊整段删除、群聊移出成员、CLI 会话映射清除 */
export function deleteAgentHard(id: string) {
  const a = getAgentRaw(id)
  if (a.isParent) throw badRequest('主智能体不能删除')
  const convIds = (db.prepare('SELECT conversation_id FROM group_members WHERE agent_id = ?').all(id) as Row[]).map((r) => String(r.conversation_id))
  for (const cid of convIds) {
    const conv = db.prepare('SELECT kind FROM conversations WHERE id = ?').get(cid) as Row | undefined
    if (!conv) continue
    if (String(conv.kind) === 'dm') deleteConversation(cid)
    else db.prepare('DELETE FROM group_members WHERE conversation_id = ? AND agent_id = ?').run(cid, id)
  }
  db.prepare('DELETE FROM cli_sessions WHERE agent_id = ?').run(id)
  db.prepare('DELETE FROM agents WHERE id = ?').run(id)
}

export function archiveAgent(id: string) {
  const a = getAgentRaw(id)
  if (a.isParent) throw badRequest('主智能体不能归档')
  db.prepare('UPDATE agents SET archived = 1 WHERE id = ?').run(id)
}

// ---------------- CLI 会话映射 ----------------
export function getCliSession(conversationId: string, agentId: string, perm?: string | null): string | null {
  const r = db.prepare('SELECT session_id, perm FROM cli_sessions WHERE conversation_id = ? AND agent_id = ?').get(conversationId, agentId) as Row | undefined
  const v = r ? String(r.session_id) : ''
  if (!v) return null // 简报水位可能先建行占位，空串视为无会话
  // 权限档位变了必须重开：resume 会沿用会话创建时的沙箱策略（Codex 实测如此）
  if (perm && String(r!.perm ?? '') !== perm) {
    db.prepare('DELETE FROM cli_sessions WHERE conversation_id = ? AND agent_id = ?').run(conversationId, agentId)
    return null
  }
  return v
}

export function saveCliSession(conversationId: string, agentId: string, sessionId: string, perm?: string | null) {
  db.prepare(
    `INSERT INTO cli_sessions (conversation_id, agent_id, session_id, perm, updated_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(conversation_id, agent_id) DO UPDATE SET session_id = excluded.session_id, perm = COALESCE(excluded.perm, cli_sessions.perm), updated_at = excluded.updated_at`,
  ).run(conversationId, agentId, sessionId, perm ?? null, now())
}

/** 丢弃记录的 CLI 会话指针（续接失败自愈用；下一条消息自然开新会话） */
export function clearCliSession(conversationId: string, agentId: string) {
  db.prepare('DELETE FROM cli_sessions WHERE conversation_id = ? AND agent_id = ?').run(conversationId, agentId)
}

/** 删除单条消息（续接失败自动重试时清理空壳回复） */
export function deleteMessageRow(id: string) {
  db.prepare('DELETE FROM messages WHERE id = ?').run(id)
}

/** 本轮触发文本：最近一条非本智能体发出的可见消息（用户消息或接力/@ 它的智能体消息） */
export function lastTriggerText(conversationId: string, excludeAgentId: string): string | null {
  const r = db
    .prepare(
      `SELECT content FROM messages
       WHERE conversation_id = ? AND kind = 'text' AND sender_type != 'system'
         AND (sender_agent_id IS NULL OR sender_agent_id != ?)
       ORDER BY created_at DESC, id DESC LIMIT 1`,
    )
    .get(conversationId, excludeAgentId) as Row | undefined
  return r ? String(r.content ?? '') : null
}

/** 群聊 → CLI 的增量上下文：把该智能体上次"进场"之后群里发生的话打包成简报。
 *  水位记录在 cli_sessions.context_upto；无行时先建行。返回 null 表示没有新内容。 */
export function groupBriefingForCli(conversationId: string, agentId: string, maxChars = 4000): string | null {
  const existing = db.prepare('SELECT context_upto FROM cli_sessions WHERE conversation_id = ? AND agent_id = ?').get(conversationId, agentId) as Row | undefined
  const wm = existing ? Number(existing.context_upto ?? 0) : 0
  const rows = db
    .prepare(
      `SELECT content, sender_type, sender_agent_id, created_at FROM messages
       WHERE conversation_id = ? AND kind = 'text' AND created_at > ? ORDER BY created_at, id`,
    )
    .all(conversationId, wm) as Row[]
  if (!rows.length) return null
  const maxTs = Number(rows[rows.length - 1]!.created_at)
  // 先推进水位（本轮执行期间新到的消息留给下次简报）
  if (existing) db.prepare('UPDATE cli_sessions SET context_upto = ? WHERE conversation_id = ? AND agent_id = ?').run(maxTs, conversationId, agentId)
  else db.prepare('INSERT INTO cli_sessions (conversation_id, agent_id, session_id, context_upto, updated_at) VALUES (?, ?, ?, ?, ?)').run(conversationId, agentId, '', maxTs, now())

  const lines: string[] = []
  for (const r of rows) {
    const st = String(r.sender_type)
    if (st === 'system') continue
    if (st === 'agent' && String(r.sender_agent_id ?? '') === agentId) continue // 自己说的不用复述
    let who = '用户（真人）'
    if (st === 'agent') {
      try {
        who = `成员「${getAgentRaw(String(r.sender_agent_id)).name}」`
      } catch {
        who = '成员'
      }
    }
    lines.push(`${who}：${String(r.content ?? '').slice(0, 500)}`)
  }
  if (!lines.length) return null
  // 从后往前保留至 maxChars
  let text = lines.join('\n')
  if (text.length > maxChars) text = '…（更早内容略）\n' + text.slice(-maxChars)
  return `【群聊近况 · 自你上次发言后】\n${text}`
}

/** 同 lastTriggerText，但附带该消息的技能（供 CLI 路径注入） */
export function lastTriggerWithSkill(conversationId: string, excludeAgentId: string): { text: string; skills: SkillDto[]; attachments: Array<{ name: string; url: string; mime: string }> } {
  const r = db
    .prepare(
      `SELECT content, meta FROM messages
       WHERE conversation_id = ? AND kind = 'text' AND sender_type != 'system'
         AND (sender_agent_id IS NULL OR sender_agent_id != ?)
       ORDER BY created_at DESC, id DESC LIMIT 1`,
    )
    .get(conversationId, excludeAgentId) as Row | undefined
  if (!r) return { text: '', skills: [], attachments: [] }
  const meta = jsonParse<{ skill?: string; skills?: string[]; attachments?: Array<{ name: string; url: string; mime: string }> } | null>(r.meta, null)
  const names = Array.isArray(meta?.skills) && meta!.skills.length ? meta!.skills : meta?.skill ? [meta.skill] : []
  const skills = names.map((n) => getSkillByName(n)).filter((s): s is SkillDto => !!s)
  return { text: String(r.content ?? ''), skills, attachments: Array.isArray(meta?.attachments) ? meta!.attachments! : [] }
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
  // 任务线（lane）不进会话列表——它挂在主智能体单聊的「任务协作」面板里
  const rows = db.prepare("SELECT * FROM conversations WHERE kind != 'lane' ORDER BY created_at").all() as ConvRow[]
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
    group: String(r.kind) === 'group' ? getGroupSettings(String(r.id)) : null,
    summary: r.summary == null ? null : String(r.summary),
    summaryUpto: r.summary_upto == null ? null : Number(r.summary_upto),
    cliKind: r.cli_kind === 'dsh' || r.cli_kind === 'codex' || r.cli_kind === 'claude' ? r.cli_kind : null,
    cliWorkspace: r.cli_workspace == null ? null : String(r.cli_workspace),
    cliPermission: parseCliPerm(r.cli_permission),
    cliModel: r.cli_model == null ? null : String(r.cli_model),
  }
}

/** 主智能体 DM 的运行模式：CLI 后端 + 工作区（null=回到模型 API）。改工作区会重置该会话的 CLI 续接。 */
export function setConversationCli(
  id: string,
  cliKind: 'dsh' | 'codex' | 'claude' | null,
  workspace: string | null,
  permission: CliPermission | null = null,
  cliModel: string | null = null,
) {
  const conv = getConversationRaw(id)
  // 工作区模式适用于「主智能体所在的会话」：与它的单聊，或它作为成员的群聊（工作群）
  {
    const memberRows = db.prepare('SELECT agent_id FROM group_members WHERE conversation_id = ?').all(id) as Row[]
    const hasParent = memberRows.some((r) => String(r.agent_id) === PARENT_AGENT_ID)
    if (!hasParent) throw badRequest('只有包含主智能体的会话才能设置工作区运行模式')
  }
  // 校验权限取值（无论是否已开始都先验证）
  const perm = permission === undefined ? null : permission
  if (perm !== null && perm !== 'read-only' && perm !== 'workspace-write' && perm !== 'full-access') throw badRequest('未知的工作区权限')

  const curKind = conv.cli_kind == null ? null : String(conv.cli_kind)
  const curWs = conv.cli_workspace == null ? null : String(conv.cli_workspace)
  const curModel = conv.cli_model == null ? null : String(conv.cli_model)
  const modelRef = cliKind ? (cliModel ? String(cliModel) : null) : null
  if (modelRef) parseCliModel(modelRef, cliKind)
  const modeUnchanged = cliKind === curKind && String(workspace ?? '') === (curWs ?? '') && modelRef === curModel

  // 模式（后端 + 工作区）在对话开始后锁定：想改请新建对话（避免半程换执行器导致上下文割裂）。
  // 但权限是运行时属性，允许随时调整——只要本次请求没有改动模式。
  const started = db.prepare("SELECT 1 FROM messages WHERE conversation_id = ? AND sender_type != 'system' LIMIT 1").get(id)
  if (started && !modeUnchanged) {
    throw badRequest('该对话已经开始，运行模式与工作区已锁定；如需更换请新建对话（权限仍可随时调整）')
  }
  if (started) {
    // 仅更新权限
    db.prepare('UPDATE conversations SET cli_permission = ? WHERE id = ?').run(perm, id)
    return
  }

  if (cliKind === null) {
    db.prepare('UPDATE conversations SET cli_kind = NULL, cli_workspace = NULL, cli_permission = NULL, cli_model = NULL WHERE id = ?').run(id)
    db.prepare('DELETE FROM cli_sessions WHERE conversation_id = ?').run(id)
    return
  }
  if (cliKind !== 'dsh' && cliKind !== 'codex' && cliKind !== 'claude') throw badRequest('未知的 CLI 后端')
  const ws = String(workspace ?? '').trim()
  if (!ws) throw badRequest('请填写工作区绝对路径')
  if (!ws.startsWith('/')) throw badRequest('工作区必须是绝对路径')
  db.prepare('UPDATE conversations SET cli_kind = ?, cli_workspace = ?, cli_permission = ?, cli_model = ? WHERE id = ?').run(cliKind, ws, perm, modelRef, id)
  if (curWs !== ws) db.prepare('DELETE FROM cli_sessions WHERE conversation_id = ?').run(id)
  registerKnownWorkspace(ws)
}

/** 写入/更新会话滚动摘要（memory 模块使用） */
export function setConversationSummary(conversationId: string, summary: string, upto: number) {
  db.prepare('UPDATE conversations SET summary = ?, summary_upto = ? WHERE id = ?').run(summary, upto, conversationId)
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
  // 主智能体配置了默认 CLI 后端时，新单聊直接继承（会话内仍可再改；不配置则维持模型 API）
  if (agent.isParent && agent.backend === 'cli' && (agent.cliKind === 'dsh' || agent.cliKind === 'codex' || agent.cliKind === 'claude') && String(agent.workspace ?? '').startsWith('/')) {
    db.prepare('UPDATE conversations SET cli_kind = ?, cli_workspace = ?, cli_permission = ?, cli_model = ? WHERE id = ?').run(
      agent.cliKind,
      String(agent.workspace),
      agent.cliPermission,
      agent.cliModel,
      id,
    )
  }
  return conversationToDto(getConversationRaw(id))
}

/**
 * 主智能体自己建的群：自动把它拉进群，并按其默认后端给群配好工作区子目录
 * （群有了"手"，带落盘动作的技能才有地方写文件；主智能体没配 CLI 默认后端则只入群）。
 */
/** 任务线：主智能体与单个成员之间的私有任务会话（kind='lane'，不在会话列表出现，经父会话的「任务协作」面板进入） */
export function createLaneConversation(parentConversationId: string, memberId: string, title: string, skillIds: string[] = []): ConversationDto {
  const member = getAgentRaw(memberId)
  if (member.archived) throw badRequest(`智能体「${member.name}」已归档`)
  const id = newId('lane-')
  db.prepare('INSERT INTO conversations (id, kind, title, created_at, parent_conversation_id) VALUES (?, ?, ?, ?, ?)').run(id, 'lane', String(title).slice(0, 80), now(), parentConversationId)
  const parent = getAgentRaw(getParentAgent().id)
  const stmt = db.prepare('INSERT INTO group_members (conversation_id, agent_id, position) VALUES (?, ?, ?)')
  stmt.run(id, USER_MEMBER, 0)
  stmt.run(id, parent.id, 1)
  stmt.run(id, member.id, 2)
  db.prepare('INSERT INTO group_settings (conversation_id, mode, max_rounds, allow_handoff) VALUES (?, ?, ?, ?)').run(id, 'mention', 2, 0)
  const valid = new Set(listSkills().map((s) => s.id))
  const skills = skillIds.filter((s) => valid.has(s))
  if (skills.length) db.prepare('UPDATE group_settings SET skill_ids = ? WHERE conversation_id = ?').run(JSON.stringify(skills), id)
  return conversationToDto(getConversationRaw(id))
}

export function findLane(parentConversationId: string, memberId: string): ConversationDto | null {
  const r = db.prepare("SELECT * FROM conversations WHERE kind = 'lane' AND parent_conversation_id = ? AND id IN (SELECT conversation_id FROM group_members WHERE agent_id = ? AND conversation_id LIKE 'lane-%')").get(parentConversationId, memberId) as ConvRow | undefined
  return r ? conversationToDto(r) : null
}

export function listLanes(parentConversationId: string): { id: string; title: string | null; agentId: string; agentName: string; avatar: string; lastAt: number; lastPreview: string; skillIds: string[] }[] {
  const rows = db
    .prepare("SELECT c.*, gm.agent_id AS mid FROM conversations c JOIN group_members gm ON gm.conversation_id = c.id AND gm.position = 2 WHERE c.kind = 'lane' AND c.parent_conversation_id = ? ORDER BY c.created_at DESC")
    .all(parentConversationId) as (ConvRow & { mid: string })[]
  const out: { id: string; title: string | null; agentId: string; agentName: string; avatar: string; lastAt: number; lastPreview: string; skillIds: string[] }[] = []
  for (const r of rows) {
    let name = '?'
    let avatar = '🤖'
    try {
      const a = getAgentRaw(String(r.mid))
      name = a.name
      avatar = a.avatar
    } catch { /* 成员已删 */ }
    const last = db.prepare('SELECT content, created_at FROM messages WHERE conversation_id = ? AND sender_type != ? ORDER BY created_at DESC LIMIT 1').get(String(r.id), 'user') as { content: string; created_at: number } | undefined
    const gs = getGroupSettings(String(r.id))
    out.push({ id: String(r.id), title: (r.title as string) ?? null, agentId: String(r.mid), agentName: name, avatar, lastAt: Number(last?.created_at ?? r.created_at), lastPreview: String(last?.content ?? '（无回复）').slice(0, 80), skillIds: [...(gs.skillIds ?? [])] })
  }
  return out
}

export function joinParentAndSetupWorkspace(convId: string) {
  const parent = getParentAgent()
  const exists = db.prepare('SELECT 1 FROM group_members WHERE conversation_id = ? AND agent_id = ?').get(convId, PARENT_AGENT_ID)
  if (!exists) {
    try {
      addMemberToGroup(convId, PARENT_AGENT_ID)
    } catch {
      /* 满员等极端情况：不阻塞建群 */
    }
  }
  if (parent.backend === 'cli' && parent.cliKind && String(parent.workspace ?? '').startsWith('/')) {
    const conv = getConversationRaw(convId)
    const name = String(conv.title ?? '').trim().replace(/[\\/\u0000-\u001f]/g, '-').replace(/^\.+$/, '')
    const base = String(parent.workspace).replace(/\/+$/, '')
    const ws = name ? base + '/' + name : base
    try {
      setConversationCli(convId, parent.cliKind, ws, parent.cliPermission, parent.cliModel)
    } catch {
      /* 群已有消息等场景锁定模式：保持普通群即可 */
    }
  }
}

export function createGroupConversation(title: string | null | undefined, agentIds: string[], skillIds?: string[], task = false): ConversationDto {
  const seen = new Set(agentIds ?? [])
  const members: AgentRaw[] = []
  for (const id of seen) {
    const a = getAgentRaw(id)
    if (a.archived) throw badRequest(`智能体「${a.name}」已归档`)
    members.push(a)
  }
  if (members.length === 0) throw badRequest('群聊至少需要一个智能体成员')
  if (members.length > 10) throw badRequest('群聊智能体上限 10 个')
  const id = newId('conv-')
  const t = String(title ?? '').trim().slice(0, 60) || '未命名群聊'
  db.prepare('INSERT INTO conversations (id, kind, title, created_at) VALUES (?, ?, ?, ?)').run(id, 'group', t, now())
  const stmt = db.prepare('INSERT INTO group_members (conversation_id, agent_id, position) VALUES (?, ?, ?)')
  stmt.run(id, USER_MEMBER, 0)
  members.forEach((a, i) => stmt.run(id, a.id, i + 1))
  db.prepare('INSERT INTO group_settings (conversation_id, mode, max_rounds, allow_handoff, task_mode) VALUES (?, ?, ?, ?, ?)').run(
    id,
    'mention',
    2,
    1,
    task ? 1 : 0,
  )
  // 群技能：未显式指定时套用全局"默认群技能"（设置→技能），新建群不再两手空空
  let effectiveSkills = Array.isArray(skillIds) ? skillIds.map(String) : null
  if (!effectiveSkills?.length) {
    const defs = getSettings().defaultGroupSkillIds ?? []
    const valid = new Set(listSkills().filter((s) => !s.isBasic).map((s) => s.id))
    effectiveSkills = defs.filter((d) => valid.has(d))
  }
  if (effectiveSkills.length) {
    db.prepare('UPDATE group_settings SET skill_ids = ? WHERE conversation_id = ?').run(JSON.stringify(effectiveSkills), id)
  }
  return conversationToDto(getConversationRaw(id))
}

export function getGroupSettings(conversationId: string) {
  const r = db.prepare('SELECT * FROM group_settings WHERE conversation_id = ?').get(conversationId) as Row | undefined
  let skillIds: string[] = []
  try {
    const parsed = JSON.parse(String(r?.skill_ids ?? '[]'))
    if (Array.isArray(parsed)) skillIds = parsed.map(String)
  } catch {
    /* ignore */
  }
  if (!r) return { mode: 'mention' as const, maxRounds: 2, allowHandoff: true, skillIds: [], taskMode: false }
  return {
    mode: (String(r.mode) === 'auto' ? 'auto' : 'mention') as 'mention' | 'auto',
    maxRounds: Number(r.max_rounds ?? 2),
    allowHandoff: b(r.allow_handoff),
    skillIds,
    taskMode: b(r.task_mode),
  }
}

/** 自动注入的技能文本：基本技能（所有会话）+ 本群勾选的群技能 */
export function injectedSkillText(conversationId: string): string {
  try {
    const basics = db.prepare('SELECT name, content FROM skills WHERE is_basic = 1 ORDER BY created_at').all() as Row[]
    const parts: string[] = []
    for (const bsk of basics) parts.push(`【基本技能 · ${bsk.name}】\n${bsk.content}`)
    const conv = db.prepare('SELECT kind FROM conversations WHERE id = ?').get(conversationId) as Row | undefined
    if (conv && String(conv.kind) === 'group') {
      const gs = getGroupSettings(conversationId)
      if (gs.taskMode) parts.unshift(taskFlowNote(gs.mode === 'auto' ? 'auto' : 'mention'))
      for (const sid of gs.skillIds) {
        const sk = db.prepare('SELECT name, content FROM skills WHERE id = ?').get(sid) as Row | undefined
        if (sk) parts.push(`【群技能 · ${sk.name}】\n${sk.content}`)
      }
    }
    return parts.join('\n\n')
  } catch {
    return ''
  }
}

export function updateConversation(
  id: string,
  patch: { title?: string; mode?: 'mention' | 'auto'; maxRounds?: number; skillIds?: string[]; taskMode?: boolean },
): ConversationDto {
  const r = getConversationRaw(id)
  if (patch.title !== undefined) {
    const t = String(patch.title).trim()
    if (!t) throw badRequest('标题不能为空')
    db.prepare('UPDATE conversations SET title = ? WHERE id = ?').run(t.slice(0, 60), id)
  }
  if (String(r.kind) === 'group') {
    let touched = false
    let mode = patch.mode
    let maxRounds = patch.maxRounds
    if (mode !== undefined) {
      if (!['mention', 'auto'].includes(mode)) throw badRequest('mode 仅支持 mention / auto')
      touched = true
    }
    if (maxRounds !== undefined) {
      let v = Math.round(Number(maxRounds))
      if (!Number.isFinite(v)) v = 2
      v = v <= 0 ? 0 : Math.min(v, 5) // 0 = 无限（手动可停），否则上限 5
      maxRounds = v
      touched = true
    }
    if (touched) {
      const cur = getGroupSettings(id)
      db.prepare(
        `INSERT INTO group_settings (conversation_id, mode, max_rounds, allow_handoff) VALUES (?, ?, ?, ?)
         ON CONFLICT(conversation_id) DO UPDATE SET mode = excluded.mode, max_rounds = excluded.max_rounds`,
      ).run(id, mode ?? cur.mode, maxRounds ?? cur.maxRounds, cur.allowHandoff ? 1 : 0)
    }
    if (patch.taskMode !== undefined) {
      // 任务群：开启即锁定 @提及驱动（闭环纪律依赖显式 @ 交接）；关闭恢复自由配置
      db.prepare('UPDATE group_settings SET task_mode = ? WHERE conversation_id = ?').run(patch.taskMode ? 1 : 0, id)
      if (patch.taskMode) db.prepare("UPDATE group_settings SET mode = 'mention' WHERE conversation_id = ?").run(id)
    }
    if (patch.skillIds !== undefined) {
      // 群技能：只允许挂"其他技能"（非基本）；存 id 列表
      const ids = [...new Set(patch.skillIds.map(String))].slice(0, 10)
      for (const sid of ids) {
        const sk = db.prepare('SELECT is_basic FROM skills WHERE id = ?').get(sid) as Row | undefined
        if (!sk) throw badRequest(`技能不存在：${sid}`)
        if (sk.is_basic) throw badRequest('基本技能无需勾选，所有会话自动生效')
      }
      const cur = getGroupSettings(id)
      db.prepare(
        `INSERT INTO group_settings (conversation_id, mode, max_rounds, allow_handoff, skill_ids) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(conversation_id) DO UPDATE SET skill_ids = excluded.skill_ids`,
      ).run(id, cur.mode, cur.maxRounds, cur.allowHandoff ? 1 : 0, JSON.stringify(ids))
    }
  } else if (patch.mode !== undefined || patch.maxRounds !== undefined) {
    throw badRequest('单聊没有群设置')
  }
  return conversationToDto(getConversationRaw(id))
}

/** 群成员 id+名字（按位置序） */
export function groupMemberNames(conversationId: string): Array<{ agentId: string; name: string }> {
  const rows = db
    .prepare(
      `SELECT gm.agent_id, a.name FROM group_members gm JOIN agents a ON a.id = gm.agent_id
       WHERE gm.conversation_id = ? ORDER BY gm.position`,
    )
    .all(conversationId) as Row[]
  return rows.map((r) => ({ agentId: String(r.agent_id), name: String(r.name) }))
}

export function addMemberToGroup(convId: string, agentId: string): ConversationDto {
  const conv = getConversationRaw(convId)
  if (String(conv.kind) !== 'group') throw badRequest('只能向群聊邀请成员')
  const a = getAgentRaw(agentId)
  if (a.archived) throw badRequest(`智能体「${a.name}」已归档`)
  const exists = db.prepare('SELECT 1 FROM group_members WHERE conversation_id = ? AND agent_id = ?').get(convId, agentId)
  if (exists) throw badRequest('该成员已在群里')
  const max = db.prepare('SELECT COALESCE(MAX(position), 0) m FROM group_members WHERE conversation_id = ?').get(convId) as Row
  db.prepare('INSERT INTO group_members (conversation_id, agent_id, position) VALUES (?, ?, ?)').run(
    convId,
    agentId,
    Number(max.m) + 1,
  )
  return conversationToDto(getConversationRaw(convId))
}

export function removeMemberFromGroup(convId: string, agentId: string): ConversationDto {
  const conv = getConversationRaw(convId)
  if (String(conv.kind) !== 'group') throw badRequest('只能从群聊移除成员')
  if (agentId === USER_MEMBER) throw badRequest('不能把用户移出群聊')
  db.prepare('DELETE FROM group_members WHERE conversation_id = ? AND agent_id = ?').run(convId, agentId)
  return conversationToDto(getConversationRaw(convId))
}

export function deleteConversation(id: string) {
  getConversationRaw(id)
  db.prepare('DELETE FROM messages WHERE conversation_id = ?').run(id)
  db.prepare('DELETE FROM group_members WHERE conversation_id = ?').run(id)
  db.prepare('DELETE FROM group_settings WHERE conversation_id = ?').run(id)
  db.prepare('DELETE FROM conversations WHERE id = ?').run(id)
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
      "SELECT * FROM (SELECT * FROM messages WHERE conversation_id = ? AND (kind = 'text' OR (kind = 'system' AND meta LIKE '%\"event\":true%')) ORDER BY created_at DESC, id DESC LIMIT ?) ORDER BY created_at ASC, id ASC",
    )
    .all(conversationId, maxCount) as MsgRow[]
  return rows
}

/** 记忆压缩用：全会话消息按时间升序（含事件系统行，过滤在调用方） */
export function allMessagesForMemory(conversationId: string) {
  return db
    .prepare('SELECT * FROM messages WHERE conversation_id = ? ORDER BY created_at ASC, id ASC')
    .all(conversationId) as MsgRow[]
}

// ---------------- Usage ----------------
export function usageSummary() {
  const t = db
    .prepare('SELECT COUNT(*) calls, COALESCE(SUM(prompt_tokens),0) p, COALESCE(SUM(completion_tokens),0) c FROM usage_log')
    .get() as Row
  const byModel = (
    db
      .prepare(
        'SELECT provider, model, COUNT(*) calls, COALESCE(SUM(prompt_tokens),0) p, COALESCE(SUM(completion_tokens),0) c FROM usage_log GROUP BY provider, model ORDER BY (p+c) DESC LIMIT 20',
      )
      .all() as Row[]
  ).map((r) => ({
    provider: String(r.provider ?? '?'),
    model: String(r.model ?? '?'),
    calls: Number(r.calls),
    promptTokens: Number(r.p),
    completionTokens: Number(r.c),
  }))
  const byDay = (
    db
      .prepare(
        "SELECT strftime('%Y-%m-%d', created_at/1000, 'unixepoch', 'localtime') day, COUNT(*) calls, COALESCE(SUM(prompt_tokens),0)+COALESCE(SUM(completion_tokens),0) tokens FROM usage_log GROUP BY day ORDER BY day DESC LIMIT 14",
      )
      .all() as Row[]
  )
    .reverse()
    .map((r) => ({ day: String(r.day), calls: Number(r.calls), tokens: Number(r.tokens) }))
  return {
    totals: { calls: Number(t.calls), promptTokens: Number(t.p), completionTokens: Number(t.c) },
    byModel,
    byDay,
  }
}

// ---------------- 会话导出 ----------------
export function exportConversationMarkdown(id: string): string {
  const r = getConversationRaw(id)
  const dto = conversationToDto(r)
  const all = (
    db.prepare("SELECT * FROM messages WHERE conversation_id = ? AND kind IN ('text','system','task') ORDER BY created_at ASC, id ASC").all(id) as MsgRow[]
  ).map(rowToMessageDto)
  const fmt = (ts: number) => new Date(ts).toLocaleString('zh-CN')
  const lines: string[] = [
    `# ${dto.title ?? '会话导出'}`,
    '',
    `- 导出时间：${fmt(Date.now())}`,
    `- 类型：${dto.kind === 'group' ? '群聊' : '单聊'}`,
    `- 成员：${dto.members.map((m) => `${m.avatar}${m.name}`).join('、')}`,
    '',
    '---',
    '',
  ]
  for (const m of all) {
    if (m.senderType === 'system') {
      lines.push(`> ⚙️ ${m.content.replace(/\n/g, ' ')}`, '')
      continue
    }
    const who = m.senderType === 'user' ? '🙋 用户' : `${m.agentAvatar ?? '🤖'} ${m.agentName ?? '智能体'}`
    const modelTag = m.meta?.model ? ` \`${m.meta.model}\`` : ''
    lines.push(`### ${who} · ${fmt(m.createdAt)}${modelTag}`, '', m.content || '（空）', '')
  }
  return lines.join('\n')
}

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

// ---------------- 技能（输入框 / 唤起） ----------------
function rowToSkill(r: Row): SkillDto {
  return {
    id: String(r.id),
    name: String(r.name),
    emoji: String(r.emoji ?? '⚡'),
    description: String(r.description ?? ''),
    content: String(r.content ?? ''),
    builtin: b(r.builtin),
    isBasic: b(r.is_basic),
    favorite: b(r.favorite),
    createdAt: Number(r.created_at),
  }
}

export function listSkills(): SkillDto[] {
  const rows = db.prepare('SELECT * FROM skills ORDER BY is_basic DESC, favorite DESC, created_at').all() as Row[]
  return rows.map(rowToSkill)
}

export function getSkillByName(name: string): SkillDto | null {
  const r = db.prepare('SELECT * FROM skills WHERE name = ?').get(name)
  return r ? rowToSkill(r as Row) : null
}

const SKILL_NAME_RE = /^[一-龥A-Za-z0-9_-]{1,24}$/

function validateSkillName(name: string, excludeId?: string) {
  if (!SKILL_NAME_RE.test(name)) throw badRequest('技能名仅允许中英文、数字、下划线、连字符，且不超过 24 字')
  const dup = db.prepare('SELECT id FROM skills WHERE name = ? AND id != ?').get(name, excludeId ?? '')
  if (dup) throw badRequest(`技能「${name}」已存在`)
}

export function createSkill(input: SkillInput): SkillDto {
  const name = String(input?.name ?? '').trim()
  if (!name) throw badRequest('技能名不能为空')
  validateSkillName(name)
  const content = String(input?.content ?? '').trim()
  if (!content) throw badRequest('技能指令内容不能为空')
  const id = newId('skill-')
  db.prepare('INSERT INTO skills (id, name, emoji, description, content, builtin, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)').run(
    id,
    name,
    String(input?.emoji ?? '').trim() || '⚡',
    String(input?.description ?? '').slice(0, 80),
    content,
    now(),
  )
  return rowToSkill(db.prepare('SELECT * FROM skills WHERE id = ?').get(id) as Row)
}

export function updateSkill(id: string, patch: SkillInput): SkillDto {
  const r = db.prepare('SELECT * FROM skills WHERE id = ?').get(id)
  if (!r) throw notFound('技能')
  const cur = rowToSkill(r as Row)
  const name = patch.name !== undefined ? String(patch.name).trim() || cur.name : cur.name
  if (name !== cur.name) validateSkillName(name, id)
  const content = patch.content !== undefined ? String(patch.content).trim() || cur.content : cur.content
  if (!content) throw badRequest('技能指令内容不能为空')
  const emoji = patch.emoji !== undefined ? String(patch.emoji).trim() || cur.emoji : cur.emoji
  const description = patch.description !== undefined ? String(patch.description).slice(0, 80) : cur.description
  db.prepare('UPDATE skills SET name = ?, emoji = ?, description = ?, content = ? WHERE id = ?').run(name, emoji, description, content, id)
  return rowToSkill(db.prepare('SELECT * FROM skills WHERE id = ?').get(id) as Row)
}

export function deleteSkill(id: string) {
  const guard = db.prepare('SELECT is_basic FROM skills WHERE id = ?').get(id) as Row | undefined
  if (guard?.is_basic) throw badRequest('基本技能不可删除（可编辑其内容）；它会在每个会话自动生效')
  const r = db.prepare('SELECT builtin FROM skills WHERE id = ?').get(id) as Row | undefined
  if (!r) throw notFound('技能')
  db.prepare('DELETE FROM skills WHERE id = ?').run(id)
}

/** 解析 /技能名 调用——支持一条消息多个（每个前须为空白或行首），命中的标记从正文中移除 */
export function parseSkills(text: string): { skills: SkillDto[]; rest: string } {
  const skills: SkillDto[] = []
  const kept: string[] = []
  let last = 0
  for (const m of text.matchAll(/(?:^|\s)\/([^\s/]+)(?=\s|$)/g)) {
    const sk = getSkillByName(m[1])
    if (!sk) continue
    skills.push(sk)
    kept.push(text.slice(last, m.index!))
    last = m.index! + m[0].length
  }
  if (!skills.length) return { skills: [], rest: text }
  const rest = (kept.join('') + ' ' + text.slice(last)).trim()
  return { skills, rest }
}

// ---------------- 工作区元数据（别名） ----------------
export interface WorkspaceMetaDto {
  path: string
  alias: string
}

export function listWorkspaceMeta(): Record<string, string> {
  const rows = db.prepare('SELECT path, alias FROM workspace_meta').all() as Row[]
  const map: Record<string, string> = {}
  for (const r of rows) if (String(r.alias)) map[String(r.path)] = String(r.alias)
  return map
}

export function setWorkspaceAlias(path: string, alias: string): WorkspaceMetaDto {
  const p = String(path ?? '').trim()
  if (!p.startsWith('/')) throw badRequest('工作区路径无效')
  const a = String(alias ?? '').trim().slice(0, 24)
  if (!a) db.prepare('DELETE FROM workspace_meta WHERE path = ?').run(p)
  else
    db.prepare(
      `INSERT INTO workspace_meta (path, alias, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(path) DO UPDATE SET alias = excluded.alias, updated_at = excluded.updated_at`,
    ).run(p, a, now())
  return { path: p, alias: a }
}

/** 常驻工作区目录：会话删除后目录仍留在侧栏，方便在该目录再开新会话。仅存路径，不存文件。 */
export function registerKnownWorkspace(p: string) {
  const path = String(p ?? '').trim()
  if (!path.startsWith('/')) return
  db.prepare(
    'INSERT INTO known_workspaces(path, last_used) VALUES (?, ?) ON CONFLICT(path) DO UPDATE SET last_used = excluded.last_used',
  ).run(path, Date.now())
}
export function listKnownWorkspaces(): string[] {
  // 过滤磁盘上已不存在的目录：避免删除/迁移后侧栏出现僵尸分组（记录仍在库，目录回来自动重现）
  return (db.prepare('SELECT path FROM known_workspaces ORDER BY last_used DESC, path').all() as Row[])
    .map((r) => String(r.path))
    .filter((p) => {
      try {
        return fs.statSync(p).isDirectory()
      } catch {
        return false
      }
    })
}
export function removeKnownWorkspace(p: string) {
  db.prepare('DELETE FROM known_workspaces WHERE path = ?').run(String(p ?? '').trim())
}

// ---------------- 定时任务 ----------------
import { nextCronMs, parseCron } from './cron.ts'

const MAX_SCHEDULE_CONTENT = 4000
const MAX_ACTIVE_PER_CONV = 20

export function rowToScheduleDto(r: Row): ScheduleDto {
  return {
    id: String(r.id),
    conversationId: String(r.conversation_id),
    content: String(r.content ?? ''),
    specType: String(r.spec_type) === 'once' ? 'once' : 'cron',
    spec: String(r.spec ?? ''),
    enabled: b(r.enabled),
    createdBy: s(r.created_by),
    createdAt: Number(r.created_at ?? 0),
    lastRun: n(r.last_run),
    nextRun: n(r.next_run),
    runCount: Number(r.run_count ?? 0),
  }
}

/** 校验 spec 并计算首次触发时刻（cron 取下一班；once 取该时刻本身，允许稍已过 → 立即补发） */
export function computeFirstRun(specType: 'cron' | 'once', spec: string): number {
  if (specType === 'cron') {
    return nextCronMs(parseCron(spec))
  }
  const t = Date.parse(spec)
  if (!Number.isFinite(t)) throw badRequest('一次性任务时间无法解析，请用 ISO 本地时间，如 2026-01-05T14:30')
  if (t < Date.now() - 2 * 60_000) throw badRequest('一次性任务时间已经过去太久（超过 2 分钟），请给未来的时间')
  return t
}

export function createSchedule(input: {
  conversationId: string
  content: string
  specType: 'cron' | 'once'
  spec: string
  createdBy?: string | null
}): ScheduleDto {
  const conversationId = String(input.conversationId ?? '').trim()
  const content = String(input.content ?? '').trim()
  const spec = String(input.spec ?? '').trim()
  if (!conversationId) throw badRequest('需要 conversationId（或 ?conv=）')
  if (!content) throw badRequest('任务内容不能为空')
  if (content.length > MAX_SCHEDULE_CONTENT) throw badRequest(`任务内容过长（上限 ${MAX_SCHEDULE_CONTENT} 字）`)
  if (input.specType !== 'cron' && input.specType !== 'once') throw badRequest('specType 仅支持 cron / once')
  getConversationRaw(conversationId) // 不存在则抛错
  const active = (db.prepare('SELECT COUNT(*) AS c FROM schedules WHERE conversation_id = ? AND enabled = 1').get(conversationId) as Row).c
  if (Number(active) >= MAX_ACTIVE_PER_CONV) throw badRequest(`本会话定时任务已达上限（${MAX_ACTIVE_PER_CONV} 个），请先删除不用的`)
  const id = newId('sch-')
  const nextRun = computeFirstRun(input.specType, spec)
  db.prepare(
    'INSERT INTO schedules (id, conversation_id, content, spec_type, spec, enabled, created_by, created_at, next_run) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?)',
  ).run(id, conversationId, content, input.specType, spec, input.createdBy ? String(input.createdBy).slice(0, 60) : null, now(), nextRun)
  return rowToScheduleDto(getScheduleRaw(id))
}

export function getScheduleRaw(id: string): Row {
  const r = db.prepare('SELECT * FROM schedules WHERE id = ?').get(String(id)) as Row | undefined
  if (!r) throw notFound('定时任务')
  return r
}

export function listSchedules(conversationId?: string): ScheduleDto[] {
  const rows = (
    conversationId
      ? db.prepare('SELECT * FROM schedules WHERE conversation_id = ? ORDER BY enabled DESC, next_run IS NULL, next_run, created_at DESC').all(String(conversationId))
      : db.prepare('SELECT * FROM schedules ORDER BY enabled DESC, created_at DESC').all()
  ) as Row[]
  return rows.map(rowToScheduleDto)
}

export function setScheduleEnabled(id: string, enabled: boolean): ScheduleDto {
  const r = getScheduleRaw(id)
  if (enabled && Number(r.enabled) === 0) {
    // 重新启用：重算下次触发（once 若已过期则拒绝，避免立刻补发一条旧任务）
    const t = computeFirstRun(String(r.spec_type) === 'once' ? 'once' : 'cron', String(r.spec))
    db.prepare('UPDATE schedules SET enabled = 1, next_run = ? WHERE id = ?').run(t, String(r.id))
  } else {
    db.prepare('UPDATE schedules SET enabled = ? WHERE id = ?').run(enabled ? 1 : 0, String(r.id))
  }
  return rowToScheduleDto(getScheduleRaw(id))
}

export function deleteSchedule(id: string): void {
  const r = getScheduleRaw(id)
  db.prepare('DELETE FROM schedules WHERE id = ?').run(String(r.id))
}

/** 到点待触发的任务（调度循环用） */
export function schedulesDue(nowMs: number): Row[] {
  return db
    .prepare('SELECT * FROM schedules WHERE enabled = 1 AND next_run IS NOT NULL AND next_run <= ? ORDER BY next_run LIMIT 20')
    .all(nowMs) as Row[]
}

/** 记一次触发：cron 续排下一班；once（next=null）自动停用 */
export function markScheduleFired(id: string, nextRun: number | null, firedAt: number): void {
  if (nextRun == null) {
    db.prepare('UPDATE schedules SET enabled = 0, last_run = ?, run_count = run_count + 1 WHERE id = ?').run(firedAt, String(id))
  } else {
    db.prepare('UPDATE schedules SET last_run = ?, next_run = ?, run_count = run_count + 1 WHERE id = ?').run(firedAt, nextRun, String(id))
  }
}

/** 会话被删除等级联清理：直接停用（保留行做历史） */
export function disableSchedule(id: string): void {
  db.prepare('UPDATE schedules SET enabled = 0 WHERE id = ?').run(String(id))
}
