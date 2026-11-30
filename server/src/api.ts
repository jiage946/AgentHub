import type { FastifyInstance } from 'fastify'
import * as store from './store.ts'
import { mapLlmError, testChat } from './llm.ts'
import { toolInfoList } from './tools/registry.ts'
import { APP_VERSION } from './config.ts'
import { AppError, badRequest } from './utils.ts'

export function registerApi(app: FastifyInstance) {
  app.setErrorHandler((err: any, req, reply) => {
    const isApp = err instanceof AppError
    const status = isApp ? err.status : 500
    if (!isApp) req.log.error({ err }, 'unhandled api error')
    reply.status(status).send({ error: { code: isApp ? err.code : 'INTERNAL', message: err?.message ?? '内部错误' } })
  })

  app.get('/api/health', () => ({ ok: true, name: 'agent-hub', version: APP_VERSION }))

  // ---------- 设置 ----------
  app.get('/api/settings', () => store.getSettings())
  app.put('/api/settings', (req) => {
    const body = (req.body ?? {}) as Record<string, unknown>
    const patch: { defaultProviderId?: string | null; defaultModelId?: string | null } = {}
    if ('defaultProviderId' in body) patch.defaultProviderId = (body.defaultProviderId as string) || null
    if ('defaultModelId' in body) patch.defaultModelId = (body.defaultModelId as string) || null
    if (patch.defaultProviderId && patch.defaultModelId) {
      const models = store.getProviderRaw(patch.defaultProviderId).models
      if (models.length && !models.includes(patch.defaultModelId)) {
        throw badRequest('所选模型不在该提供商的模型列表中')
      }
    }
    return store.setSettings(patch)
  })

  // ---------- 提供商 ----------
  app.get('/api/providers', () => store.listProviders())
  app.post('/api/providers', (req, reply) => {
    const p = store.createProvider(req.body as any)
    reply.code(201)
    return p
  })
  app.patch('/api/providers/:id', (req) => store.updateProvider((req.params as any).id, (req.body ?? {}) as any))
  app.delete('/api/providers/:id', (req) => {
    store.deleteProvider((req.params as any).id)
    return { ok: true }
  })
  app.post('/api/providers/:id/test', async (req) => {
    const body = (req.body ?? {}) as Record<string, unknown>
    const provider = store.getProviderRaw((req.params as any).id)
    const model = String(body.model ?? '') || provider.models[0]
    if (!model) throw badRequest('该提供商还没有配置模型名')
    if (!provider.apiKey) return { ok: false, error: '尚未填写 API Key' }
    try {
      const r = await testChat(provider, model)
      return { ok: true, latencyMs: r.latencyMs, reply: r.reply }
    } catch (e) {
      return { ok: false, error: mapLlmError(e) }
    }
  })

  // ---------- 智能体 ----------
  app.get('/api/agents', () => store.listAgents())
  app.get('/api/tools', () => toolInfoList())
  app.post('/api/agents', (req, reply) => {
    const a = store.createAgent((req.body ?? {}) as any)
    reply.code(201)
    return a
  })
  app.patch('/api/agents/:id', (req) => store.updateAgent((req.params as any).id, (req.body ?? {}) as any))
  app.delete('/api/agents/:id', (req) => {
    store.archiveAgent((req.params as any).id)
    return { ok: true }
  })

  // ---------- 会话 ----------
  app.get('/api/conversations', () => store.listConversations())
  app.post('/api/conversations', (req, reply) => {
    const body = (req.body ?? {}) as Record<string, unknown>
    const kind = String(body.kind ?? 'dm')
    if (kind === 'dm') {
      const conv = store.createDmConversation((body.agentId as string) ?? null)
      reply.code(201)
      return conv
    }
    if (kind === 'group') {
      const agentIds = Array.isArray(body.agentIds) ? body.agentIds.map(String) : []
      const conv = store.createGroupConversation((body.title as string) ?? null, agentIds)
      reply.code(201)
      return conv
    }
    throw badRequest('kind 仅支持 dm / group')
  })
  app.get('/api/conversations/:id/messages', (req) => {
    const q = req.query as Record<string, string | undefined>
    return store.listMessages((req.params as any).id, {
      limit: q.limit ? Number(q.limit) : undefined,
      before: q.before ? Number(q.before) : undefined,
    })
  })
  app.patch('/api/conversations/:id', (req) => {
    const body = (req.body ?? {}) as Record<string, unknown>
    const patch: { title?: string; mode?: 'mention' | 'auto'; maxRounds?: number } = {}
    if (body.title !== undefined) patch.title = String(body.title)
    if (body.mode !== undefined) patch.mode = body.mode as 'mention' | 'auto'
    if (body.maxRounds !== undefined) patch.maxRounds = Number(body.maxRounds)
    return store.updateConversation((req.params as any).id, patch)
  })
  app.delete('/api/conversations/:id', (req) => {
    store.deleteConversation((req.params as any).id)
    return { ok: true }
  })
  app.post('/api/conversations/:id/members', (req) =>
    store.addMemberToGroup((req.params as any).id, String((req.body as any)?.agentId ?? '')),
  )
  app.delete('/api/conversations/:id/members/:agentId', (req) =>
    store.removeMemberFromGroup((req.params as any).id, (req.params as any).agentId),
  )
  app.get('/api/conversations/:id/export', (req, reply) => {
    const id = (req.params as any).id as string
    const md = store.exportConversationMarkdown(id)
    const title = store.getConversationRaw(id).title ?? 'conversation'
    const ascii = String(title).replace(/[^\x20-\x7e]/g, '_').slice(0, 40) || 'conversation'
    reply
      .header('content-type', 'text/markdown; charset=utf-8')
      .header('content-disposition', `attachment; filename="agent-hub-${ascii}.md"`)
      .send(md)
  })

  // ---------- 用量 ----------
  app.get('/api/usage', () => store.usageSummary())
}
