import type { FastifyInstance } from 'fastify'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import * as store from './store.ts'
import { mapLlmError, testChat } from './llm.ts'
import { toolInfoList } from './tools/registry.ts'
import { listBgTasks, runBgTool } from './tools/runBg.ts'
import { listCliBackends } from './cliAgents/index.ts'
import { APP_VERSION, HTTPS_PORT, UPLOADS_DIR } from './config.ts'
import { AppError, badRequest } from './utils.ts'
import { pushSystemMessage, broadcastEvent, abortConversationRuns, gatePlatformCall, isGenerating, startLaneTask as hubStartLaneTask } from './hub.ts'
import { maybeCompress as memoryForceCompress, compressAndRotateCli } from './memory.ts'

/** 会话有效 CLI 权限（与运行器同序：会话覆盖 > 智能体设定 > 全局默认）。用于"完全访问 = 预先授权"的审批豁免。 */
function effectiveCliPermission(conversationId: string, agentId?: string | null): string {
  try {
    const conv = store.getConversationRaw(conversationId) as unknown as Record<string, unknown>
    if (conv.cli_permission === 'read-only' || conv.cli_permission === 'workspace-write' || conv.cli_permission === 'full-access') return String(conv.cli_permission)
  } catch { /* ignore */ }
  if (agentId) {
    try {
      const a = store.getAgentRaw(agentId)
      if (a.cliPermission) return a.cliPermission
    } catch { /* ignore */ }
  }
  return store.getSettings().defaultCliPermission ?? 'workspace-write'
}

export function registerApi(app: FastifyInstance) {
  // 原始二进制请求体（文件上传，放宽到 200MB——游戏素材/技能包 zip 常见体积；局域网场景）
  app.addContentTypeParser(
    ['application/octet-stream', 'image/png', 'image/jpeg', 'image/gif', 'image/webp'],
    { parseAs: 'buffer', bodyLimit: 200 * 1024 * 1024 },
    (_req, body, done) => done(null, body),
  )
  app.setErrorHandler((err: any, req, reply) => {
    const isApp = err instanceof AppError
    const isBodyBig = err?.code === 'FST_ERR_CTP_BODY_TOO_LARGE' || /body too large/i.test(String(err?.message))
    const status = isApp ? err.status : isBodyBig ? 413 : 500
    if (!isApp && !isBodyBig) req.log.error({ err }, 'unhandled api error')
    const message = isBodyBig
      ? '文件太大了（上限 200MB）。更大的文件：直接放进工作区目录，然后在消息里告诉我路径即可。'
      : (err?.message ?? '内部错误')
    reply.status(status).send({ error: { code: isApp ? err.code : isBodyBig ? 'BODY_TOO_LARGE' : 'INTERNAL', message } })
  })

  app.get('/api/health', () => ({ ok: true, name: 'agent-hub', version: APP_VERSION, httpsPort: HTTPS_PORT }))

  // ---------- 设置 ----------
  app.get('/api/settings', () => store.getSettings())
  app.put('/api/settings', (req) => {
    const body = (req.body ?? {}) as Record<string, unknown>
    const patch: { defaultProviderId?: string | null; defaultModelId?: string | null; defaultCliPermission?: import('../../shared/protocol.ts').CliPermission; requireToolApproval?: boolean; defaultGroupSkillIds?: string[] } = {}
    if ('defaultProviderId' in body) patch.defaultProviderId = (body.defaultProviderId as string) || null
    if ('defaultModelId' in body) patch.defaultModelId = (body.defaultModelId as string) || null
    if ('defaultCliPermission' in body) patch.defaultCliPermission = body.defaultCliPermission as import('../../shared/protocol.ts').CliPermission
    if ('requireToolApproval' in body) patch.requireToolApproval = Boolean(body.requireToolApproval)
    if ('defaultGroupSkillIds' in body) patch.defaultGroupSkillIds = Array.isArray(body.defaultGroupSkillIds) ? body.defaultGroupSkillIds.map(String) : []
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
  // 拉取模型列表并尽力探测各模型最大上下文（OpenAI /models 的常见字段 + llama.cpp /props）
  app.post('/api/providers/fetch-models', async (req) => {
    const body = (req.body ?? {}) as Record<string, unknown>
    const baseUrl = String(body.baseUrl ?? '').trim().replace(/\/+$/, '')
    if (!/^https?:\/\//.test(baseUrl)) throw badRequest('请先填写正确的 Base URL')
    let apiKey = String(body.apiKey ?? '')
    if (!apiKey && body.providerId) {
      try {
        apiKey = store.getProviderRaw(String(body.providerId)).apiKey
      } catch {
        /* 用匿名 */
      }
    }
    const ctl = new AbortController()
    const timer = setTimeout(() => ctl.abort(), 12_000)
    try {
      const headers: Record<string, string> = {}
      if (apiKey) headers.authorization = `Bearer ${apiKey}`
      const res = await fetch(`${baseUrl}/models`, { headers, signal: ctl.signal })
      if (!res.ok) throw badRequest(`获取模型列表失败（HTTP ${res.status}）。该服务可能不支持 /models。`)
      const data: any = await res.json()
      const rawList = Array.isArray(data?.data) ? data.data : Array.isArray(data?.models) ? data.models : []
      const models = rawList
        .map((m: any) => ({
          id: String(m?.id ?? m?.name ?? ''),
          context:
            Number(m?.context_length ?? m?.max_context ?? m?.context_window ?? m?.effective_context_window ?? m?.max_model_len ?? m?.metadata?.context_length ?? 0) || 0,
        }))
        .filter((m: { id: string }) => m.id)
        .sort((a: { id: string }, b: { id: string }) => a.id.localeCompare(b.id))
      // llama.cpp / llama-server 风格：/props 暴露 n_ctx（对单卡服务通常即全部模型）
      let serverCtx = 0
      try {
        const origin = new URL(baseUrl).origin
        const pr = await fetch(`${origin}/props`, { signal: ctl.signal })
        if (pr.ok) {
          const pj: any = await pr.json()
          serverCtx = Number(pj?.modelconfig?.n_ctx ?? 0) || 0
        }
      } catch {
        /* 没有 /props 就算了 */
      }
      if (serverCtx) for (const m of models) if (!m.context) m.context = serverCtx
      return { models, serverCtx }
    } finally {
      clearTimeout(timer)
    }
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
  app.get('/api/cli-backends', () => listCliBackends())

  // ---------- 技能（输入框 / 唤起） ----------
  // 工作区 HTML 作品一览（供侧栏「网页」面板）
  const WS_HTML_SKIP = new Set(['node_modules', '.git', 'dist', 'build', '.next', '__pycache__', '.venv', 'target'])
  app.get('/api/ws-html', () => {
    const root = '/workspaces'
    const out: Array<{ path: string; name: string; dir: string; mtime: number; size: number }> = []
    let budget = 4000
    const walk = (dir: string, depth: number) => {
      if (budget-- <= 0 || depth > 4) return
      let entries: import('node:fs').Dirent[]
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true })
      } catch {
        return
      }
      for (const e of entries) {
        if (budget-- <= 0) return
        const full = dir + '/' + e.name
        if (e.isDirectory()) {
          if (e.name.startsWith('.') || WS_HTML_SKIP.has(e.name)) continue
          walk(full, depth + 1)
        } else if (/\.html?$/i.test(e.name)) {
          try {
            const st = fs.statSync(full)
            out.push({ path: full, name: e.name, dir: path.dirname(full), mtime: st.mtimeMs, size: st.size })
          } catch {
            /* ignore */
          }
        }
      }
    }
    walk(root, 0)
    out.sort((a, b) => b.mtime - a.mtime)
    return out.slice(0, 100)
  })

  // 内嵌查看工作区文件（浏览器直接渲染 HTML；相对资源按同前缀解析）
  const VIEW_MIME: Record<string, string> = {
    '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8', '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8',
    '.csv': 'text/csv; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
    '.gif': 'image/gif', '.webp': 'image/webp', '.mp3': 'audio/mpeg', '.mp4': 'video/mp4', '.wav': 'audio/wav', '.webm': 'video/webm',
    '.woff': 'font/woff', '.woff2': 'font/woff2', '.wasm': 'application/wasm', '.xml': 'text/xml; charset=utf-8',
    '.glb': 'model/gltf-binary', '.gltf': 'model/gltf+json',
  }
  // /tmp 下的临时文件也允许查看（CLI 智能体常把中间产物放这）
  app.get('/ws-tmp/*', (req, reply) => {
    const rel = decodeURIComponent(String((req.params as any)['*'] ?? ''))
    const norm = path.normalize('/tmp/' + rel)
    if (!norm.startsWith('/tmp/')) {
      reply.code(403)
      return { error: 'forbidden' }
    }
    if (!fs.existsSync(norm) || !fs.statSync(norm).isFile()) {
      reply.code(404)
      return { error: 'not found' }
    }
    const mime = VIEW_MIME[path.extname(norm).toLowerCase()]
    reply.header('content-type', mime ?? 'application/octet-stream')
    reply.header('cache-control', 'no-cache')
    return reply.send(fs.createReadStream(norm))
  })

  app.get('/ws-view/*', (req, reply) => {
    const rel = decodeURIComponent(String((req.params as any)['*'] ?? ''))
    const norm = path.normalize('/' + rel)
    if (norm !== '/workspaces' && !norm.startsWith('/workspaces/')) {
      reply.code(403)
      return { error: 'forbidden' }
    }
    if (!fs.existsSync(norm) || !fs.statSync(norm).isFile()) {
      reply.code(404)
      return { error: 'not found' }
    }
    const mime = VIEW_MIME[path.extname(norm).toLowerCase()]
    if (!mime) {
      reply.code(415)
      return { error: '不支持预览此类型' }
    }
    if (fs.statSync(norm).size > 50 * 1024 * 1024) {
      reply.code(413)
      return { error: '文件过大' }
    }
    reply.header('content-type', mime)
    reply.header('cache-control', 'no-cache')
    reply.header('x-content-type-options', 'nosniff')
    return reply.send(fs.createReadStream(norm))
  })

  // 无头 PCM（.raw，ComfyUI TTS 输出：s16le/24000Hz/单声道）→ 包 WAV 头供浏览器播放
  app.get('/ws-wav/*', (req, reply) => {
    const rel = decodeURIComponent(String((req.params as any)['*'] ?? ''))
    const norm = path.normalize('/' + rel)
    if (norm !== '/workspaces' && !norm.startsWith('/workspaces/')) {
      reply.code(403)
      return { error: 'forbidden' }
    }
    if (!fs.existsSync(norm) || !fs.statSync(norm).isFile()) {
      reply.code(404)
      return { error: 'not found' }
    }
    const data = fs.readFileSync(norm)
    const SampleRate = 24000
    const header = Buffer.alloc(44)
    header.write('RIFF', 0)
    header.writeUInt32LE(36 + data.length, 4)
    header.write('WAVEfmt ', 8)
    header.writeUInt32LE(16, 16)
    header.writeUInt16LE(1, 20) // PCM
    header.writeUInt16LE(1, 22) // mono
    header.writeUInt32LE(SampleRate, 24)
    header.writeUInt32LE(SampleRate * 2, 28)
    header.writeUInt16LE(2, 32)
    header.writeUInt16LE(16, 34)
    header.write('data', 36)
    header.writeUInt32LE(data.length, 40)
    reply.header('content-type', 'audio/wav')
    reply.header('cache-control', 'no-cache')
    return reply.send(Buffer.concat([header, data]))
  })

  // ---------- Godot Web 构建：扫描 + 侧边栏试玩 ----------
  // 「游戏」= /workspaces 下同时有 project.godot 与 web/index.html 的目录（godot-export 的产物）
  app.get('/api/games', () => {
    const root = '/workspaces'
    const out: Array<{ dir: string; name: string; mtime: number; wasm: number }> = []
    let budget = 6000
    const walk = (dir: string, depth: number) => {
      if (budget-- <= 0 || depth > 4) return
      let entries: import('node:fs').Dirent[]
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true })
      } catch {
        return
      }
      const sub: string[] = []
      for (const e of entries) {
        if (budget-- <= 0) return
        if (!e.isDirectory()) continue
        if (e.name.startsWith('.') || WS_HTML_SKIP.has(e.name)) continue
        const full = dir + '/' + e.name
        if (e.name === 'web') {
          try {
            if (fs.existsSync(dir + '/project.godot') && fs.statSync(full + '/index.html').isFile()) {
              let wasm = 0
              try { wasm = fs.statSync(full + '/index.wasm').size } catch { /* 非标准产物也没关系 */ }
              out.push({ dir, name: path.basename(dir), mtime: fs.statSync(full + '/index.html').mtimeMs, wasm })
              return // 已是一个工程，不再深入
            }
          } catch { /* 无 index.html，继续找 */ }
        }
        sub.push(full)
      }
      for (const d of sub) walk(d, depth + 1)
    }
    walk(root, 0)
    out.sort((a, b) => b.mtime - a.mtime)
    return out.slice(0, 50)
  })

  // /games/<工程绝对路径>/web/… —— 游戏构建产物的静态服务。
  // 带 Godot Web 所需的跨源隔离头；路径必须在 /workspaces 下的 web/ 目录内。
  app.get('/games/*', (req, reply) => {
    const rel = decodeURIComponent(String((req.params as any)['*'] ?? ''))
    const norm = path.normalize('/' + rel)
    if (!norm.startsWith('/workspaces/') || !norm.includes('/web/')) {
      reply.code(403)
      return { error: 'forbidden' }
    }
    if (!fs.existsSync(norm) || !fs.statSync(norm).isFile()) {
      reply.code(404)
      return { error: 'not found' }
    }
    const mime = VIEW_MIME[path.extname(norm).toLowerCase()] ?? 'application/octet-stream'
    reply.header('content-type', mime)
    reply.header('cache-control', 'no-cache')
    reply.header('cross-origin-opener-policy', 'same-origin')
    reply.header('cross-origin-embedder-policy', 'credentialless')
    // Godot 模板对非线程构建也硬性拦截 "Secure Context"；局域网 http 下其实能跑，
    // 仅放宽这一项（WebGL2 / Cross-Origin Isolation 等其余检查保持原样）。
    if (mime.startsWith('text/html')) {
      let html = fs.readFileSync(norm, 'utf8')
      // 非安全上下文（局域网 http）放宽两项，https/localhost 下都不生效：
      // ①模板对非线程构建也硬拦 "Secure Context"——仅过滤该项（WebGL2 等其余检查不动）；
      //   注意 godot.js 以全局词法绑定导出 Engine，覆盖 window.Engine 无效，
      //   getMissingFeatures 是对象方法（共享引用）所以可改。
      // ②AudioWorklet 也是 secure-context API（http 下 undefined，引擎初始化即崩 addModule），
      //   给构造参数直接加 --audio-driver Dummy：游戏静音运行。同样因词法绑定，改启动脚本本身。
      const shim = `<script>(()=>{if(window.isSecureContext)return;const g=Engine.getMissingFeatures;Engine.getMissingFeatures=(o)=>g(o).filter((m)=>!String(m).startsWith("Secure Context"));})();</script>`
      if (!html.includes('AgentHub-GameShim')) {
        if (html.includes('<script src="index.js"></script>')) {
          html = html.replace('<script src="index.js"></script>', '<script src="index.js"></script><!-- AgentHub-GameShim -->' + shim)
        }
        html = html.replace(/new Engine\((\w+)\)/g, 'new Engine(Object.assign({},$1,window.isSecureContext?{}:{args:["--audio-driver","Dummy"].concat(($1&&$1.args)||[])}))')
        if (html.includes('AgentHub-GameShim')) {
          reply.header('content-length', Buffer.byteLength(html))
          return reply.send(html)
        }
      }
    }
    return reply.send(fs.createReadStream(norm))
  })

  app.get('/api/workspaces/meta', () => ({ aliases: store.listWorkspaceMeta(), known: store.listKnownWorkspaces() }))
  app.patch('/api/workspaces/meta', (req) => {
    const body = (req.body ?? {}) as Record<string, unknown>
    return store.setWorkspaceAlias(String(body.path ?? ''), String(body.alias ?? ''))
  })
  // 从侧栏移除常驻工作区目录（只移除记录，磁盘文件不动）
  app.post('/api/workspaces/known/remove', (req) => {
    const body = (req.body ?? {}) as Record<string, unknown>
    store.removeKnownWorkspace(String(body.path ?? ''))
    return { ok: true }
  })

  // CLI 模式提交后台任务：无头进程自己挂的后台任务会随回合退出而死掉，改走这里由 hub 托管
  app.post('/api/bg-run', async (req) => {
    const q = (req.query ?? {}) as Record<string, string | undefined>
    const body = (req.body ?? {}) as Record<string, unknown>
    const conversationId = String(body.conversationId ?? q.conv ?? '')
    const command = String(body.command ?? '').trim()
    if (!conversationId || !command) throw badRequest('需要 conversationId（或 ?conv=）与 command')
    const convRow = store.getConversationRaw(conversationId)
    const cwd = String((convRow as Record<string, unknown>).cli_workspace ?? '') || '/workspaces'
    const label = String(body.label ?? '').trim() || undefined
    let agentName = String(body.agentName ?? q.agent ?? '').trim() || 'CLI 智能体'
    // 尽力解析提交者身份：显式 agentId > 会话当前应答者（自动跟进据此唤起）
    let agentId: string | null = typeof body.agentId === 'string' ? body.agentId : null
    if (!agentId) {
      try {
        agentId = store.responderAgentsFor(conversationId)[0]?.id ?? null
        if (agentId && !body.agentName) agentName = store.getAgentRaw(agentId).name
      } catch {
        agentId = null
      }
    }
    // 「工具审批」开启且本会话非「完全访问」时：CLI 提交后台任务需用户批准（完全访问 = 用户已预先授权，直接通过）
    if (store.getSettings().requireToolApproval && effectiveCliPermission(conversationId, agentId) !== 'full-access') {
      const g = await gatePlatformCall(conversationId, agentName, '提交后台任务', `${label ? label + '：' : ''}${command.slice(0, 120)}`)
      if (!g.ok) throw new AppError('DENIED', `${g.reason ?? '未获批准'}，后台任务未提交`, 403)
      if (g.asked) pushSystemMessage(conversationId, `✅ 后台任务已按批准提交：${label ?? command.slice(0, 80)}`)
    }
    return runBgTool('run_bg', JSON.stringify({ command, label }), { conversationId, agentName, agentId, cwd })
  })

  app.post('/api/agents/:id/fav', (req) => {
    const body = (req.body ?? {}) as Record<string, unknown>
    return store.setAgentFavorite((req.params as any).id, !!body.on)
  })
  app.post('/api/skills/:id/fav', (req) => {
    const body = (req.body ?? {}) as Record<string, unknown>
    return store.setSkillFavorite((req.params as any).id, !!body.on)
  })

  app.get('/api/bg-tasks', (req) => {
    const q = (req.query ?? {}) as Record<string, string>
    return listBgTasks(String(q.conversationId ?? ''))
  })

  // ---------- 定时任务 ----------
  app.get('/api/schedules', (req) => {
    const q = (req.query ?? {}) as Record<string, string | undefined>
    const conv = String(q.conversationId ?? q.conv ?? '')
    return store.listSchedules(conv || undefined)
  })
  app.post('/api/schedules', async (req, reply) => {
    const q = (req.query ?? {}) as Record<string, string | undefined>
    const body = (req.body ?? {}) as Record<string, unknown>
    const conversationId = String(body.conversationId ?? q.conv ?? '')
    const cron = body.cron != null ? String(body.cron).trim() : ''
    const at = body.at != null ? String(body.at).trim() : ''
    if (cron && at) throw badRequest('cron（周期）与 at（一次性）只能给一个')
    if (!cron && !at) throw badRequest('需要 cron（5 段周期）或 at（一次性 ISO 本地时间）之一')
    const spec = cron || at
    const specType = cron ? 'cron' : 'once'
    const content = String(body.content ?? '')
    // 先做参数校验（无效任务不该打扰用户审批）
    store.computeFirstRun(specType, spec)
    // 创建者归属：显式 agentName > 会话首个应答者（与 bg-run 一致的尽力解析）
    let agentName = String(body.agentName ?? q.agent ?? '').trim() || null
    if (!agentName) {
      try {
        agentName = store.responderAgentsFor(conversationId)[0]?.name ?? null
      } catch {
        /* 会话异常交给 createSchedule 报错 */
      }
    }
    // 「工具审批」开启且本会话非「完全访问」时：CLI 创建定时任务需用户批准（查看/删除/停用不需要）
    let asked = false
    let gateAgentId: string | null = null
    try {
      gateAgentId = store.responderAgentsFor(conversationId)[0]?.id ?? null
    } catch { /* ignore */ }
    if (store.getSettings().requireToolApproval && effectiveCliPermission(conversationId, gateAgentId) !== 'full-access') {
      const g = await gatePlatformCall(conversationId, agentName ?? 'CLI 智能体', '创建定时任务', `${specType === 'cron' ? 'cron ' + spec : '一次性 ' + spec}：${content.slice(0, 100)}`)
      if (!g.ok) throw new AppError('DENIED', `${g.reason ?? '未获批准'}，定时任务未创建`, 403)
      asked = g.asked
    }
    const s = store.createSchedule({ conversationId, content, specType, spec, createdBy: agentName })
    if (asked) {
      const next = s.nextRun ? new Date(s.nextRun).toLocaleString('zh-CN', { hour12: false }) : '—'
      pushSystemMessage(conversationId, `✅ 定时任务已按批准创建：${content.slice(0, 100)}\n规则：${specType === 'cron' ? 'cron ' + spec : '一次性 ' + spec}｜下次触发：${next}`)
    }
    reply.code(201)
    return s
  })
  app.patch('/api/schedules/:id', (req) => {
    const body = (req.body ?? {}) as Record<string, unknown>
    if (!('enabled' in body)) throw badRequest('需要 enabled 字段（true/false）')
    return store.setScheduleEnabled((req.params as any).id, Boolean(body.enabled))
  })
  app.delete('/api/schedules/:id', (req) => {
    store.deleteSchedule((req.params as any).id)
    return { ok: true }
  })

  app.get('/api/skills', () => store.listSkills())
  app.post('/api/skills', (req, reply) => {
    const s = store.createSkill((req.body ?? {}) as any)
    reply.code(201)
    return s
  })
  app.patch('/api/skills/:id', (req) => store.updateSkill((req.params as any).id, (req.body ?? {}) as any))
  app.delete('/api/skills/:id', (req) => {
    store.deleteSkill((req.params as any).id)
    return { ok: true }
  })
  app.post('/api/agents', (req, reply) => {
    const body = (req.body ?? {}) as Record<string, unknown>
    const a = store.createAgent(body as any)
    broadcastEvent({ type: 'roster.changed', what: 'create_agent' })
    const from = String(body.fromConv ?? '').trim()
    if (from) {
      try {
        pushSystemMessage(from, `🪪 智能体「${a.name}」已创建。`, { event: true, jump: { kind: 'agent', id: a.id, name: a.name } })
      } catch {
        /* 原会话可能已删除，忽略 */
      }
    }
    reply.code(201)
    return a
  })
  app.patch('/api/agents/:id', (req) => {
    const a = store.updateAgent((req.params as any).id, (req.body ?? {}) as any)
    broadcastEvent({ type: 'roster.changed', what: 'update_agent' })
    return a
  })
  app.delete('/api/agents/:id', (req) => {
    store.deleteAgentHard((req.params as any).id)
    broadcastEvent({ type: 'roster.changed', what: 'delete_agent' })
    return { ok: true }
  })

  // ---------- 任务线（主智能体单聊的派活通道） ----------
  // 主智能体（含 CLI 经 $AH_API）把任务派给某个成员：复用/创建该成员的 lane → 注入任务 → 成员执行 → 主智能体复核
  app.post('/api/lanes', async (req, reply) => {
    const body = (req.body ?? {}) as Record<string, unknown>
    const parentConv = String(body.conversationId ?? '').trim()
    const agentName = String(body.agent ?? '').trim()
    const task = String(body.task ?? '').trim()
    if (!parentConv || !agentName || !task) throw badRequest('需要 conversationId、agent、task')
    if (task.length > 4000) throw badRequest('任务描述过长（≤4000 字）')
    let parentRow: { id: string; kind: string }
    try {
      const c = store.getConversationRaw(parentConv)
      parentRow = { id: String(c.id), kind: String(c.kind) }
    } catch {
      throw badRequest('发起会话不存在')
    }
    if (parentRow.kind !== 'dm') throw badRequest('任务线只能从与主智能体的单聊发起')
    const target = store
      .listAgents()
      .find((a) => a.name === agentName && !a.isParent)
    if (!target) throw badRequest(`找不到智能体「${agentName}」——需要新角色请先 create_agent`)
    const skillNames = Array.isArray(body.skills) ? (body.skills as unknown[]).map(String) : []
    const allSkills = store.listSkills()
    const skillIds = skillNames
      .map((n) => allSkills.find((s) => s.name === n)?.id)
      .filter((x): x is string => Boolean(x))
    // 审批闸门（与定时任务/后台任务同规则：完全访问会话免审）
    let gateAgentId: string | null = null
    try {
      gateAgentId = store.responderAgentsFor(parentConv)[0]?.id ?? null
    } catch { /* ignore */ }
    if (store.getSettings().requireToolApproval && effectiveCliPermission(parentConv, gateAgentId) !== 'full-access') {
      const gated = await gatePlatformCall(parentConv, String(body.agentBy ?? '主智能体'), '派任务线', `给 **${target.name}** 派活：${task.slice(0, 200)}`)
      if (!gated.ok) {
        reply.code(403)
        return { error: { code: 'DENIED', message: gated.reason === 'timeout' ? '等待批准超时，未派活' : '用户拒绝了这个派活' } }
      }
    }
    let lane = store.findLane(parentConv, target.id)
    let reused = false
    if (lane) {
      reused = true
      if (skillNames.length) {
        try {
          store.updateConversation(lane.id, { skillIds } as never)
        } catch { /* 尽力而为 */ }
      }
    } else {
      lane = store.createLaneConversation(parentConv, target.id, `📌 任务 · ${target.name}：${task.slice(0, 28)}`, skillIds)
      pushSystemMessage(lane.id, `📌 任务线建立：主智能体委托 **${target.name}** 处理任务。用户可在主会话右上角「任务协作」随时进入查看。`, { event: true })
    }
    try {
      hubStartLaneTask(lane.id, target.id, task, '主智能体')
    } catch (e: any) {
      reply.code(409)
      return { ok: false, error: String(e?.message ?? '任务线忙') }
    }
    reply.code(201)
    return { ok: true, laneId: lane.id, reused, agent: target.name }
  })

  // ---------- 会话 ----------
  app.get('/api/conversations', () => store.listConversations().map((c) => ({ ...c, running: isGenerating(c.id) })))
  app.post('/api/conversations', (req, reply) => {
    const body = (req.body ?? {}) as Record<string, unknown>
    const kind = String(body.kind ?? 'dm')
    if (kind === 'dm') {
      const conv = store.createDmConversation((body.agentId as string) ?? null)
      broadcastEvent({ type: 'roster.changed', what: 'create_dm' })
      reply.code(201)
      return conv
    }
    if (kind === 'group') {
      const agentIds = Array.isArray(body.agentIds) ? body.agentIds.map(String) : []
      let conv = store.createGroupConversation((body.title as string) ?? null, agentIds, undefined, Boolean(body.task))
      const names = agentIds
        .map((id) => {
          try {
            return store.getAgentRaw(id).name
          } catch {
            return null
          }
        })
        .filter(Boolean) as string[]
      const title = String(conv.title ?? '群聊')
      pushSystemMessage(
        conv.id,
        names.length > 0
          ? `🎉 群聊「${title}」创建了，${names.join('、')} 加入了群聊。`
          : `🎉 群聊「${title}」创建了。还没有成员，可在右上角「群设置」邀请智能体加入。`,
        { event: true },
      )
      reply.code(201)
      broadcastEvent({ type: 'roster.changed', what: 'create_group' })
      // CLI 经技能建群时带 fromConv：主智能体自动入群并配好群工作区，再把"去聊天"跳转卡片送回发起会话
      const from = String(body.fromConv ?? '').trim()
      if (from) {
        store.joinParentAndSetupWorkspace(conv.id)
        // 返回入群/配好工作区后的最新状态
        conv = store.conversationToDto(store.getConversationRaw(conv.id))
      }
      if (from && from !== conv.id) {
        try {
          pushSystemMessage(from, `🎉 群聊「${title}」已创建，成员已就位。`, { event: true, jump: { kind: 'conversation', id: conv.id, name: title } })
        } catch {
          /* 原会话可能已删除，忽略 */
        }
      }
      return conv
    }
    throw badRequest('kind 仅支持 dm / group')
  })
  // 会话上下文用量（输入框上方环形指示）：最近一轮的输入 tokens ÷ 模型窗口
  app.get('/api/conversations/:id/context', (req) => {
    const id = (req.params as { id: string }).id
    const msgs = store.listMessages(id, { limit: 500 })
    let used = 0
    let model = ''
    let backend = ''
    for (let i = msgs.length - 1; i >= 0; i--) {
      const meta = (msgs[i].meta ?? {}) as Record<string, any>
      if (meta.usage?.promptTokens || meta.usage?.maxPromptTokens) {
        used = Number(meta.usage.maxPromptTokens ?? meta.usage.promptTokens)
        model = String(meta.model ?? '')
        backend = String(meta.provider ?? '')
        break
      }
    }
    let win = 0
    try {
      const resolved = store.resolveModelForAgent(store.getParentAgent())
      win = Number((resolved.provider as any).modelCtx?.[resolved.model] ?? 0)
    } catch { /* ignore */ }
    if (!win) win = backend.includes('cli:dsh') ? 524_000 : backend.includes('cli:codex') ? 272_000 : backend.startsWith('cli:') ? 200_000 : 0
    const isCli = backend.startsWith('cli:')
    return { used, window: win, percent: win ? Math.min(100, Math.round((used / win) * 100)) : 0, model, backend, compressible: true, cli: isCli }
  })

  // 手动压缩上下文：模型后端=滚动摘要立即压缩；CLI 会话=摘要交接+重开 CLI 会话（平台消息历史不动）
  app.post('/api/conversations/:id/compact', async (req, reply) => {
    const id = (req.params as { id: string }).id
    let isCli = false
    try {
      isCli = store.getConversationRaw(id).cli_kind != null
    } catch { /* ignore */ }
    try {
      if (isCli) {
        const rotated = await compressAndRotateCli(id)
        if (!rotated) {
          reply.code(500)
          return { ok: false, error: '摘要生成未成功（检查模型服务配置），未重开会话' }
        }
        pushSystemMessage(id, '🗜️ 已压缩上下文：对话要点已收进摘要，下一轮起以全新会话接力（历史消息都还在）。', { event: true })
        return { ok: true, rotated: true }
      }
      await memoryForceCompress(id)
    } catch (e: any) {
      reply.code(500)
      return { ok: false, error: String(e?.message ?? '压缩失败') }
    }
    return { ok: true }
  })

  app.get('/api/conversations/:id/lanes', (req) => {
    const id = (req.params as { id: string }).id
    return store.listLanes(id)
  })

  app.get('/api/conversations/:id/messages', (req) => {
    const q = req.query as Record<string, string | undefined>
    return store.listMessages((req.params as any).id, {
      limit: q.limit ? Number(q.limit) : undefined,
      before: q.before ? Number(q.before) : undefined,
    })
  })
  // 主智能体 DM 的运行模式：切换 CLI + 工作区 + 权限（cliKind=null 回到模型 API）
  app.put('/api/conversations/:id/cli-mode', (req) => {
    const body = (req.body ?? {}) as Record<string, unknown>
    const kind = body.cliKind === null || body.cliKind === undefined ? null : (body.cliKind as 'dsh' | 'codex' | 'claude')
    const perm = body.permission === null || body.permission === undefined ? null : (body.permission as import('../../shared/protocol.ts').CliPermission)
    const cliModel = body.cliModel === null || body.cliModel === undefined ? null : String(body.cliModel)
    store.setConversationCli((req.params as any).id as string, kind, body.workspace == null ? null : String(body.workspace), perm, cliModel)
    return store.conversationToDto(store.getConversationRaw((req.params as any).id as string))
  })
  // 工作区目录浏览（供前端选择器）：列指定路径下的子目录，默认从 / 起
  app.get('/api/cli/workspaces', (req) => {
    const q = req.query as Record<string, string | undefined>
    const raw = q.path && q.path.startsWith('/') ? q.path : '/'
    const target = raw.replace(/\/+$/, '') || '/'
    let dirents: import('node:fs').Dirent[]
    try {
      dirents = fs.readdirSync(target, { withFileTypes: true })
    } catch {
      return { path: target, error: '无法读取该目录', dirs: [] }
    }
    const dirs = dirents
      .filter((d) => d.isDirectory())
      .map((d) => ({ name: d.name, path: `${target === '/' ? '' : target}/${d.name}` }))
      .sort((a, b) => a.name.localeCompare(b.name))
      .slice(0, 500)
    const parent = target === '/' ? null : target.slice(0, target.lastIndexOf('/')) || '/'
    return { path: target, parent, dirs }
  })
  // 新建工作区目录（mkdir -p），仅限绝对路径
  app.post('/api/cli/workspaces', (req) => {
    const body = (req.body ?? {}) as Record<string, unknown>
    const p = String(body.path ?? '').trim()
    if (!p.startsWith('/')) throw badRequest('工作区必须是绝对路径')
    try {
      fs.mkdirSync(p, { recursive: true })
    } catch (e: any) {
      throw new AppError('WORKSPACE_MKDIR', `无法创建目录：${String(e?.message ?? e)}`, 400)
    }
    return { ok: true, path: p }
  })
  app.patch('/api/conversations/:id', (req) => {
    const body = (req.body ?? {}) as Record<string, unknown>
    const id = (req.params as any).id as string
    const before = (() => {
      try {
        return store.getConversationRaw(id)
      } catch {
        return null
      }
    })()
    const patch: { title?: string; mode?: 'mention' | 'auto'; maxRounds?: number; skillIds?: string[]; taskMode?: boolean } = {}
    if (body.title !== undefined) patch.title = String(body.title)
    if (body.mode !== undefined) patch.mode = body.mode as 'mention' | 'auto'
    if (body.maxRounds !== undefined) patch.maxRounds = Number(body.maxRounds)
    if (Array.isArray(body.skillIds)) patch.skillIds = (body.skillIds as unknown[]).map(String)
    if (body.taskMode !== undefined) patch.taskMode = Boolean(body.taskMode)
    const prevMode = before && String(before.kind) === 'group' ? store.getGroupSettings(id).mode : null
    const result = store.updateConversation((req.params as any).id, patch)
    // 群设置变更留痕（成员之后能看到并可发表意见）
    if (before && String(before.kind) === 'group' && result.kind === 'group') {
      if (patch.title !== undefined && patch.title !== String(before.title ?? '')) {
        pushSystemMessage(result.id, `📝 用户把群名称改成了「${patch.title}」。`, { event: true })
      }
      if (patch.mode !== undefined && prevMode && patch.mode !== prevMode) {
        pushSystemMessage(result.id, `🔄 用户把驱动模式切换为${patch.mode === 'auto' ? '"自动接话"（大家可自由参与）' : '"@提及"（只有被点名才回应）'}。`, { event: true })
      }
      if (patch.taskMode === true) pushSystemMessage(result.id, '📋 本群已开启任务群模式：@提及驱动 + 流程闭环纪律对所有成员生效——每条发言要么 @交接下一步、要么求决策、要么明确收尾。', { event: true })
      if (patch.taskMode === false) pushSystemMessage(result.id, '📋 任务群模式已关闭，本群恢复普通群聊。', { event: true })
    }
    return result
  })
  app.delete('/api/conversations/:id', (req) => {
    abortConversationRuns((req.params as any).id) // 先停掉进行中的生成（含 CLI 子进程），再删
    store.deleteConversation((req.params as any).id)
    broadcastEvent({ type: 'roster.changed', what: 'delete_conversation' })
    return { ok: true }
  })
  app.post('/api/conversations/:id/members', (req) => {
    const p = req.params as { id: string }
    const agentId = String((req.body as any)?.agentId ?? '')
    const name = (() => {
      try {
        return store.getAgentRaw(agentId).name
      } catch {
        return null
      }
    })()
    const result = store.addMemberToGroup(p.id, agentId) // 重复成员会先抛错，走到这里即新加入
    if (name) pushSystemMessage(p.id, `${name} 加入了群聊。`, { event: true })
    return result
  })
  app.delete('/api/conversations/:id/members/:agentId', (req) => {
    const p = req.params as { id: string; agentId: string }
    let name: string | null = null
    try {
      name = store.getAgentRaw(p.agentId).name
    } catch {
      /* ignore */
    }
    const result = store.removeMemberFromGroup(p.id, p.agentId)
    if (name) pushSystemMessage(p.id, `${name} 退出了群聊。`, { event: true })
    return result
  })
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

  // ---------- 文件上传（聊天附件） ----------
  app.post('/api/upload', (req, reply) => {
    const q = req.query as Record<string, string | undefined>
    const original = String(q.filename ?? 'file').slice(0, 120)
    const safeName = original.replace(/[^\w.\-\u4e00-\u9fff]/g, '_') || 'file'
    const body = req.body
    if (!Buffer.isBuffer(body) || body.length === 0) throw badRequest('空文件（请以 application/octet-stream 原始体上传）')
    if (body.length > 200 * 1024 * 1024) throw badRequest('文件超过 200MB 限制')
    const file = `${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}-${safeName}`
    fs.writeFileSync(path.join(UPLOADS_DIR, file), body)
    reply.code(201)
    return { url: `/uploads/${encodeURIComponent(file)}`, name: original, size: body.length }
  })

  // 上传文件的静态访问（自带路径防穿越与 MIME，避免二次注册 @fastify/static 的装饰器冲突）
  const MIME: Record<string, string> = {
    '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
    '.svg': 'image/svg+xml', '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8',
    '.json': 'application/json', '.csv': 'text/csv; charset=utf-8', '.pdf': 'application/pdf',
  }
  app.get('/uploads/*', (req, reply) => {
    const rel = String((req.params as Record<string, string>)['*'] ?? '')
    const safe = path.normalize(decodeURIComponent(rel))
    if (!safe || safe.startsWith('..') || path.isAbsolute(safe)) {
      return reply.code(400).send({ error: { code: 'BAD_PATH', message: '非法路径' } })
    }
    const full = path.join(UPLOADS_DIR, safe)
    if (!fs.existsSync(full) || !fs.statSync(full).isFile()) {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: '文件不存在' } })
    }
    reply
      .header('content-type', MIME[path.extname(full).toLowerCase()] ?? 'application/octet-stream')
      .header('cache-control', 'public, max-age=86400')
    return reply.send(fs.createReadStream(full))
  })
}
