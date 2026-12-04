// CLI 智能体的一轮执行：spawn 本机 CLI（cwd=工作区）→ 解析 JSONL → 复用与模型 API
// 完全相同的事件流（message.started/delta、task.progress、completed/error）。
// 会话续接：适配器解析出的 session id 按 (conversation, agent) 存库，下一条消息 resume。
import { spawn, execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
/** dsh 的事件流不上报模型，从它的 profile 配置里读一次（缓存）：返回供应商标识或 null */
let dshProviderCache: string | null | undefined
async function detectDshProvider(): Promise<string | null> {
  if (dshProviderCache !== undefined) return dshProviderCache
  try {
    const { stdout } = await execFileAsync('dsh', ['--profile', 'headless', '--dump-config'], { encoding: 'utf8', timeout: 20_000 })
    const m = stdout.match(/id:\s*agent-default-model[\s\S]{0,400}?provider:\s*(\S+)/)
    dshProviderCache = m ? m[1]! : null
  } catch {
    dshProviderCache = null
  }
  return dshProviderCache
}
import * as fs from 'node:fs'
import { db } from './db.ts'
import * as store from './store.ts'
import { getBackend } from './cliAgents/index.ts'
import type { CliParsedEvent } from './cliAgents/types.ts'
import { ASK_PROTOCOL_NOTE } from './prompts.ts'
import type { MessageMeta, SkillDto } from '../../shared/protocol.ts'
import type { TurnEvents, TurnResult } from './runner.ts'

/** 语言约定：要求思考过程与回答都使用中文（首轮注入，CLI 会话记忆会延续） */
const LANG_NOTE = `[输出约定] 请始终使用中文进行思考与回答——包括内部推理/思考过程，不要用英文。\n\n${ASK_PROTOCOL_NOTE}`

/** 首轮把角色设定注入任务文本（CLI 没有系统提示参数；续接轮次靠其自身会话记忆） */
function buildPrompt(agent: store.AgentRaw, sessionId: string | null, userText: string, skills: SkillDto[], injectedSkills = '', summary = '', conversationIdRef = '', extraReminder = ''): string {
  let text = userText
  if (skills.length) {
    text = skills.map((sk) => `【技能：${sk.emoji} ${sk.name}】请严格按以下技能说明处理：\n${sk.content}`).join('\n\n') + `\n\n${text}`
  }
  if (!sessionId) {
    const role = agent.systemPrompt.trim()
    let head = role ? `[角色设定]\n${role}\n[/角色设定]\n\n${LANG_NOTE}` : LANG_NOTE
    if (injectedSkills) head += `\n\n${injectedSkills}`
    if (summary) head += `\n\n【前情提要：更早对话的摘要（刚做过上下文压缩），当作已知背景继续工作，不要向用户复述它】\n${summary}`
    return `${head}\n\n${text}`
  }
  // 续接回合没有系统提示通道：带一行简短提醒（技能与群规只在首轮注入，长会话会衰减）
  const reminders = ['回复超过两三行时务必分行组织（列表或空行），不要输出文字墙。']
  try {
    const gs = store.getGroupSettings(conversationIdRef)
    if (gs.taskMode && gs.mode !== 'auto') reminders.push('本群是 @提及模式：派活/交接必须写 @对方名字——只写名字不带 @ 等于没派出去。')
  } catch { /* 非群聊忽略 */ }
  return `${text}\n\n〔平台提醒〕${reminders.join(' ')}${extraReminder}`
}

export async function runCliTurn(opts: {
  conversationId: string
  agent: store.AgentRaw
  userText: string
  skills?: SkillDto[]
  emit: TurnEvents
  signal: AbortSignal
  /** 内部标记：已因"续接失败"自动重开过一次，不再二次重试 */
  __resumeRetried?: boolean
}): Promise<TurnResult> {
  const { conversationId, agent, userText, emit, signal } = opts
  const skills = opts.skills ?? []
  const backend = getBackend(agent.cliKind)
  if (!backend) {
    emit.broadcast({ type: 'error', code: 'CLI_BACKEND_MISSING', message: '该智能体的 CLI 后端无效，请到智能体设置重新选择' })
    return { messageId: null, content: '', meta: {}, handoff: null, aborted: false, failed: true }
  }
  const workspace = agent.workspace ?? ''
  // 权限：智能体自身设置 > 会话覆盖（runner 已合并进 agent.cliPermission）> 设置页默认
  const permission = agent.cliPermission ?? store.getSettings().defaultCliPermission ?? 'full-access'
  const metaSeed: MessageMeta = { model: backend.label, provider: `cli:${backend.kind}`, cliPermission: permission }
  if (skills.length) metaSeed.skills = skills.map((s) => s.name)

  let messageId: string | null = null
  let full = ''
  let sawText = false
  const toolCallsMeta: NonNullable<MessageMeta['toolCalls']> = []
  let thinkingAcc = ''
  const openTool = new Map<string, number>() // callId → toolCallsMeta 下标
  const usage: { promptTokens: number; completionTokens: number; maxPromptTokens?: number } = { promptTokens: 0, completionTokens: 0 }

  const finishAborted = (): TurnResult => {
    const meta: MessageMeta = { ...metaSeed, stopped: true }
    if (toolCallsMeta.length) meta.toolCalls = toolCallsMeta
    if (thinkingAcc) meta.thinking = thinkingAcc
    if (messageId) {
      store.updateMessage(messageId, full, meta)
      emit.broadcast({ type: 'message.completed', messageId, content: full, meta })
    }
    return { messageId, content: full, meta, handoff: null, aborted: true, failed: false }
  }
  const finishFailed = (text: string): TurnResult => {
    const meta: MessageMeta = { ...metaSeed, error: text }
    if (toolCallsMeta.length) meta.toolCalls = toolCallsMeta
    if (!messageId) {
      // 失败发生在消息创建之前（如工作区无效）：也要留下一条可见的错误消息
      messageId = store.insertMessage({ conversationId, senderType: 'agent', senderAgentId: agent.id, content: '', meta })
      const row = db.prepare('SELECT * FROM messages WHERE id = ?').get(messageId)
      if (row) emit.broadcast({ type: 'message.new', message: store.rowToMessageDto(row as any) })
    } else {
      store.updateMessage(messageId, full, meta)
    }
    emit.broadcast({ type: 'message.error', messageId, error: text })
    return { messageId, content: full, meta, handoff: null, aborted: false, failed: true }
  }

  try {
    if (!workspace) {
      throw Object.assign(new Error('未设置工作区目录'), { code: 'CLI_WORKSPACE' })
    }
    if (!fs.existsSync(workspace)) {
      try {
        fs.mkdirSync(workspace, { recursive: true }) // 用户配置过的目录：不存在则自动创建
      } catch {
        throw Object.assign(new Error(`工作区无法创建：${workspace}`), { code: 'CLI_WORKSPACE' })
      }
    }
    if (!fs.statSync(workspace).isDirectory()) {
      throw Object.assign(new Error(`工作区不是目录：${workspace}`), { code: 'CLI_WORKSPACE' })
    }
    // Codex 的 resume 会沿用会话创建时的沙箱策略：权限档位变化必须重开线程（dsh 的 resume 支持改档，不受限）
    const permKey = backend.kind === 'codex' ? permission : null
    const sessionId = store.getCliSession(conversationId, agent.id, permKey)
    let summaryText = ''
    if (!sessionId) {
      try {
        summaryText = String(store.getConversationRaw(conversationId).summary ?? '').slice(0, 6000)
      } catch { /* ignore */ }
    }
    let prompt = buildPrompt(agent, sessionId, userText, skills, store.injectedSkillText(conversationId), summaryText, conversationId)
    if (permission !== 'full-access') {
      prompt += `\n\n【沙箱提醒】本会话运行在「${permission === 'read-only' ? '只读' : '工作区可写'}」受限模式：超出范围的读写与需要授权的操作会被**自动拒绝**——无头模式没有人工审批通道，不会弹出确认。需要更大权限时，请明确告诉用户：点击输入框左侧的运行模式徽标切换到「完全访问」后再继续；不要反复重试已被拒绝的操作来浪费回合。`
    }
    // 显式引用 > 跟随全局默认模型（'self' 例外 = 用 CLI 自身账号；本机 CLI 通常没登录，故默认走网关）
    let modelRef = agent.cliModel ?? null
    if (!modelRef) {
      const st = store.getSettings()
      if (st.defaultProviderId && st.defaultModelId) modelRef = `${st.defaultProviderId}::${st.defaultModelId}`
    }
    if (modelRef === 'self') modelRef = null
    const modelInfo = store.resolveCliModel(modelRef)
    if (modelInfo) metaSeed.model = `${backend.label} · ${modelInfo.providerName}` // 底注用提供商短名，不刷一长串模型 id
    else if (backend.kind === 'dsh') {
      const prov = await detectDshProvider() // 'self'：用 dsh 自己的配置，从 profile 探测供应商标注
      if (prov) metaSeed.model = `${backend.label} · ${prov}`
    }
    const inv = backend.build({ prompt, sessionId, workspace, permission, model: modelInfo })
    const DBG = process.env.AH_CLI_DEBUG === '1'
    if (DBG) console.error('[cli-debug] spawn:', inv.cmd, JSON.stringify(inv.args).slice(0, 3000), 'env:', Object.keys(inv.env ?? {}))

    messageId = store.insertMessage({ conversationId, senderType: 'agent', senderAgentId: agent.id, content: '', meta: metaSeed })
    emit.broadcast({
      type: 'message.started',
      messageId,
      conversationId,
      senderAgentId: agent.id,
      senderName: agent.name,
      senderAvatar: agent.avatar,
    })
    if (signal.aborted) return finishAborted()

    const child = spawn(inv.cmd, inv.args, {
      cwd: workspace,
      // AH_CONV_ID/AH_API：让 CLI 智能体能调用 Agent Hub 自身的 HTTP 能力（如提交后台任务）
      env: { ...process.env, AH_CONV_ID: conversationId, AH_AGENT_NAME: agent.name, AH_API: 'http://127.0.0.1:8787', ...(inv.env ?? {}) },
      stdio: ['pipe', 'pipe', 'pipe'],
    })

    const onAbort = () => {
      child.kill('SIGTERM')
      const t = setTimeout(() => {
        if (!child.killed) child.kill('SIGKILL')
      }, 5000)
      t.unref()
    }
    signal.addEventListener('abort', onAbort)

    let stderrBuf = ''
    child.stderr!.setEncoding('utf8')
    child.stderr!.on('data', (d: string) => {
      stderrBuf = (stderrBuf + d).slice(-4000)
    })

    const handleEvent = (ev: CliParsedEvent) => {
      switch (ev.type) {
        case 'session':
          store.saveCliSession(conversationId, agent.id, ev.sessionId, permKey)
          break
        case 'thinking': {
          if (typeof ev.text === 'string' && ev.text) {
            thinkingAcc = (thinkingAcc ? thinkingAcc + '\n' : '') + ev.text
            if (thinkingAcc.length > 20_000) thinkingAcc = thinkingAcc.slice(-20_000)
            emit.broadcast({ type: 'message.thinking', messageId: messageId!, text: ev.text })
          }
          break
        }
        case 'text':
          sawText = true
          full += ev.text
          emit.broadcast({ type: 'message.delta', messageId: messageId!, text: ev.text })
          break
        case 'final':
          if (!sawText && ev.text) {
            full = ev.text
            emit.broadcast({ type: 'message.delta', messageId: messageId!, text: ev.text })
          }
          break
        case 'tool': {
          if (ev.state === 'running') {
            toolCallsMeta.push({ tool: ev.name, argsBrief: ev.brief, state: 'running' })
            if (ev.callId) openTool.set(ev.callId, toolCallsMeta.length - 1)
            emit.broadcast({ type: 'task.progress', messageId: messageId!, step: toolCallsMeta.length, tool: ev.name, state: 'running', brief: ev.brief })
          } else {
            // 结束事件：优先按 callId 配对，否则配最近一个进行中的
            let idx = ev.callId ? openTool.get(ev.callId) ?? -1 : -1
            if (idx < 0) {
              for (let i = toolCallsMeta.length - 1; i >= 0; i--) {
                if (toolCallsMeta[i]!.state === 'running') {
                  idx = i
                  break
                }
              }
            }
            if (idx >= 0) {
              const entry = toolCallsMeta[idx]!
              entry.state = ev.state
              emit.broadcast({ type: 'task.progress', messageId: messageId!, step: idx + 1, tool: entry.tool ?? ev.name, state: ev.state, brief: ev.brief })
              if (ev.callId) openTool.delete(ev.callId)
            }
          }
          break
        }
        case 'usage':
          usage.promptTokens += ev.promptTokens
          usage.completionTokens += ev.completionTokens
          // 最近一次调用的输入 = 当前上下文规模（CLI 一轮内多次调用，累计值会虚高几十倍）
          usage.maxPromptTokens = Math.max(usage.maxPromptTokens ?? 0, ev.promptTokens)
          break
        case 'error':
          throw new Error(ev.message)
      }
    }

    const exit = await new Promise<{ code: number | null; err?: Error }>((resolve) => {
      let buf = ''
      child.stdout!.setEncoding('utf8')
      child.stdout!.on('data', (chunk: string) => {
        buf += chunk
        let i: number
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i)
          buf = buf.slice(i + 1)
          if (DBG && line.trim()) console.error('[cli-debug] out:', line.slice(0, 400))
          if (!line.trim()) continue
          for (const ev of backend.parseLine(line)) {
            try {
              handleEvent(ev)
            } catch (e: any) {
              resolve({ code: -1, err: e })
              onAbort()
              return
            }
          }
        }
      })
      child.on('error', (e: any) => resolve({ code: -1, err: e }))
      child.on('close', (code) => {
        if (buf.trim()) {
          for (const ev of backend.parseLine(buf)) {
            try {
              handleEvent(ev)
            } catch (e: any) {
              resolve({ code: code ?? -1, err: e })
              return
            }
          }
        }
        resolve({ code })
      })
      if (inv.stdin != null) {
        child.stdin!.write(inv.stdin)
      }
      child.stdin!.end()
    })

    signal.removeEventListener('abort', onAbort)

    if (signal.aborted) return finishAborted()
    if (exit.err) {
      const e: any = exit.err
      if (e.code === 'ENOENT') {
        return finishFailed(`找不到可执行文件「${backend.bin}」。请确认本机已安装该 CLI，或改用其他后端`)
      }
      throw e
    }
    if ((exit.code ?? 0) !== 0) {
      const tail = stderrBuf.trim().split('\n').slice(-3).join(' ').slice(0, 200)
      // 续接失败自愈：CLI 侧会话存档丢失（如容器重建且未挂载其会话目录）导致 resume 报错、且本轮尚未产出任何内容
      // ——清掉指针、删掉空壳消息，自动开新会话重跑一次，用户无感
      if (sessionId && !full && !thinkingAcc && !toolCallsMeta.length && !opts.__resumeRetried) {
        store.clearCliSession(conversationId, agent.id)
        store.deleteMessageRow(messageId!)
        emit.broadcast({ type: 'message.deleted', messageId: messageId!, conversationId })
        return runCliTurn({ ...opts, __resumeRetried: true })
      }
      return finishFailed(`CLI 进程退出（code ${exit.code}）${tail ? '：' + tail : ''}`)
    }

    const meta: MessageMeta = { ...metaSeed }
    if (usage.promptTokens || usage.completionTokens) meta.usage = usage
    if (toolCallsMeta.length) meta.toolCalls = toolCallsMeta
    if (thinkingAcc) meta.thinking = thinkingAcc
    store.updateMessage(messageId, full, meta)
    store.recordUsage({
      conversationId,
      agentId: agent.id,
      purpose: toolCallsMeta.length ? 'task' : 'chat',
      provider: `cli:${backend.kind}`,
      model: backend.label,
      ...usage,
    })
    emit.broadcast({ type: 'message.completed', messageId, content: full, meta })
    return { messageId, content: full, meta, handoff: null, aborted: false, failed: false }
  } catch (err: any) {
    if (signal.aborted) return finishAborted()
    const text = typeof err?.message === 'string' && err.code ? err.message : `CLI 执行失败：${String(err?.message ?? err)}`
    return finishFailed(text)
  }
}
