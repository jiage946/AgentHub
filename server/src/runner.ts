import * as store from './store.ts'
import { buildChatMessages } from './context.ts'
import { mapLlmError, streamChat, type AccumulatedToolCall, type ChatMessage, type UsageOut } from './llm.ts'
import { openAiToolSpecs, handoffToolSpec, runTool } from './tools/registry.ts'
import { ADMIN_NAMES, adminToolSpecs, runAdminTool } from './tools/admin.ts'
import { WS_TOOL_NAMES, wsToolSpecs, runWsTool } from './tools/wsFiles.ts'
import { BG_GATE, bgToolSpecs, runBgTool } from './tools/runBg.ts'
import type { MessageMeta, WsServerEvent } from '../../shared/protocol.ts'
import { UPLOADS_DIR } from './config.ts'

export interface TurnEvents {
  broadcast(ev: WsServerEvent): void
  /** 工具执行前的用户审批（可选实现）；返回决定 */
  requestApproval?(info: { conversationId: string; messageId: string; agentName: string; tool: string; argsBrief: string }): Promise<'allow' | 'always' | 'deny'>
}

// 需要审批的敏感工具：联网与工作区文件（管理类工具一并管控）；now/calculator/weather 等无害工具不打扰
const APPROVAL_GATED = new Set(['web_fetch', 'ws_list', 'ws_read', 'ws_search'])
// 「本会话总是允许」：进程内记忆，重启清零
const alwaysAllowed = new Set<string>()
const BG_ALL = new Set(['run_bg', 'bg_status'])

export interface TurnResult {
  messageId: string | null
  content: string
  meta: MessageMeta
  handoff: { to: string; instruction: string } | null
  aborted: boolean
  failed: boolean
}

const MAX_TOOL_STEPS = 6

/**
 * 执行一轮智能体回复（支持工具循环与 handoff 提议）。
 * 取消信号由调用方（Hub 的整链）传入；错误/停止都写入消息 meta。
 */

/** CLI 在工作区沙箱里跑，看不到 /uploads 路由——把消息里的图片引用换成容器内绝对路径提示 */
function cliImageNote(text: string): string {
  const files = [...String(text).matchAll(/\/uploads\/([^)\s"']+)/g)].map((m) => {
    try {
      return decodeURIComponent(m[1])
    } catch {
      return m[1]
    }
  })
  if (!files.length) return ''
  return `\n\n（本条消息包含图片，文件就在容器本地，请直接打开查看：${files.map((f) => UPLOADS_DIR + '/' + f).join('、')}）`
}

/** 群聊中的 CLI 执行：群环境说明 + "自上次进场后"的群聊简报（CLI 没有系统提示参数，靠任务文本注入） */
function withGroupBriefing(conversationId: string, agentId: string, userText: string): string {
  try {
    const conv = store.getConversationRaw(conversationId)
    if (String(conv.kind) !== 'group') return userText
    const parts: string[] = []
    try {
      const selfName = store.getAgentRaw(agentId).name
      const roster = store
        .groupMemberNames(conversationId)
        .map((m) => (m.agentId === agentId ? `${m.name}（这是你自己）` : m.name))
        .join('、')
      parts.push(
        `【群聊环境】你正在群聊「${conv.title}」中，你的身份是「${selfName}」。群成员：${roster}。\n规则：消息以"用户（真人）："或"成员「名字」："标注发言人，注意归属、不要替别人说话；只以你自己的身份发言；群聊风格简洁直接。`,
      )
    } catch {
      /* 名单失败不阻塞 */
    }
    const brief = store.groupBriefingForCli(conversationId, agentId)
    if (brief) parts.push(brief)
    parts.push(`【给你的任务】\n${userText}`)
    return parts.join('\n\n')
  } catch {
    return userText
  }
}

export async function runAgentTurn(opts: {
  conversationId: string
  agent: store.AgentRaw
  emit: TurnEvents
  signal: AbortSignal
  extraSystemNote?: string | null
  /** 允许转交时的候选成员名（不含自己） */
  handoffMembers?: string[]
  /** 父智能体：注入管理类工具（对话式创建智能体/拉群） */
  admin?: boolean
  /** 非用户消息驱动的回合（如后台任务完成）：以此文本作为本轮输入 */
  inputOverride?: string
}): Promise<TurnResult> {
  const { conversationId, agent, emit, signal } = opts

  // 主智能体：本会话若选择了 CLI 运行模式（CLI + 工作区），本轮转 CLI 执行。
  // 注意：主智能体在智能体配置里的 CLI 后端是「新建单聊的默认值」（建会话时已物化到会话行），
  // 这里只认会话级设置；群聊与普通模式仍走模型 API。
  if (agent.isParent) {
    const convRow = store.getConversationRaw(conversationId)
    const kind = convRow.cli_kind
    if (kind === 'dsh' || kind === 'codex' || kind === 'claude') {
      const asCli: store.AgentRaw = {
        ...agent,
        backend: 'cli',
        cliKind: kind,
        workspace: convRow.cli_workspace == null ? '' : String(convRow.cli_workspace),
        cliPermission:
          convRow.cli_permission === 'read-only' || convRow.cli_permission === 'workspace-write' || convRow.cli_permission === 'full-access'
            ? convRow.cli_permission
            : null,
        cliModel: convRow.cli_model == null ? null : String(convRow.cli_model),
      }
      const trig = opts.inputOverride ? { text: opts.inputOverride, skills: [] as never, attachments: [] as never[] } : store.lastTriggerWithSkill(conversationId, agent.id)
      const { runCliTurn } = await import('./cliRunner.ts')
      return runCliTurn({ conversationId, agent: asCli, userText: withGroupBriefing(conversationId, agent.id, trig.text) + cliImageNote(trig.text), skills: trig.skills, emit, signal })
    }
  }

  // CLI 后端：不走模型 API，转交 cliRunner（工作区 + 会话续接）。主智能体不走这里（见上）。
  if (agent.backend === 'cli' && !agent.isParent) {
    const trig = opts.inputOverride ? { text: opts.inputOverride, skills: [] as never, attachments: [] as never[] } : store.lastTriggerWithSkill(conversationId, agent.id)
    const { runCliTurn } = await import('./cliRunner.ts')
    return runCliTurn({ conversationId, agent, userText: withGroupBriefing(conversationId, agent.id, trig.text) + cliImageNote(trig.text), skills: trig.skills, emit, signal })
  }

  let messageId: string | null = null
  let full = ''
  let metaSeed: MessageMeta = {}
  const toolCallsMeta: NonNullable<MessageMeta['toolCalls']> = []
  let handoff: { to: string; instruction: string } | null = null

  try {
    const { provider, model } = store.resolveModelForAgent(agent)
    metaSeed = { model, provider: provider.name }
    const messages: ChatMessage[] = buildChatMessages(agent, conversationId, Boolean((provider as { vision?: boolean }).vision))
    if (opts.extraSystemNote) messages.push({ role: 'system', content: opts.extraSystemNote })

    messageId = store.insertMessage({
      conversationId,
      senderType: 'agent',
      senderAgentId: agent.id,
      content: '',
      meta: metaSeed,
    })
    emit.broadcast({
      type: 'message.started',
      messageId,
      conversationId,
      senderAgentId: agent.id,
      senderName: agent.name,
      senderAvatar: agent.avatar,
    })

    const specs: unknown[] = openAiToolSpecs(agent.tools ?? [])
    if (opts.handoffMembers?.length) specs.push(handoffToolSpec(opts.handoffMembers))
    if (opts.admin) specs.push(...adminToolSpecs())
    // 工作群：模型成员获得群工作区的只读文件工具（能看主智能体/CLI 成员改了什么）
    let wsPath: string | null = null
    try {
      const convRow = store.getConversationRaw(conversationId)
      if (convRow.cli_workspace != null && String(convRow.cli_workspace).trim()) wsPath = String(convRow.cli_workspace)
    } catch {
      /* ignore */
    }
    if (wsPath) specs.push(...wsToolSpecs())
    // 后台任务：长命令异步执行，完成后系统消息通知本会话
    specs.push(...bgToolSpecs())
    const usage: UsageOut = {}

    let step = 0
    for (;;) {
      if (signal.aborted) break
      step++
      let turnText = ''
      let finish: AccumulatedToolCall[] = []
      for await (const ev of streamChat({
        provider,
        model,
        messages,
        tools: specs.length ? specs : undefined,
        temperature: agent.params?.temperature,
        signal,
        usage,
      })) {
        if (ev.type === 'text') {
          turnText += ev.text
          full += ev.text
          emit.broadcast({ type: 'message.delta', messageId, text: ev.text })
        } else {
          finish = ev.toolCalls
        }
      }
      if (!finish.length || step >= MAX_TOOL_STEPS) break

      messages.push({
        role: 'assistant',
        content: turnText || null,
        tool_calls: finish.map((fc) => ({
          id: fc.id,
          type: 'function',
          function: { name: fc.name, arguments: fc.args || '{}' },
        })),
      })

      for (const [i, fc] of finish.entries()) {
        const entry: NonNullable<MessageMeta['toolCalls']>[number] = {
          tool: fc.name,
          argsBrief: (fc.args || '').slice(0, 100),
          state: 'running',
        }
        toolCallsMeta.push(entry)
        emit.broadcast({ type: 'task.progress', messageId, step: toolCallsMeta.length, tool: fc.name, state: 'running', brief: entry.argsBrief })

        if (fc.name === 'handoff') {
          try {
            const a = JSON.parse(fc.args || '{}')
            handoff = { to: String(a.to ?? ''), instruction: String(a.instruction ?? '') }
          } catch {
            handoff = null
          }
          entry.state = 'done'
          entry.ms = 0
          messages.push({ role: 'tool', tool_call_id: fc.id, content: handoff ? '已记录转交请求。' : '转交失败：参数无效。' })
          emit.broadcast({ type: 'task.progress', messageId, step: toolCallsMeta.length, tool: fc.name, state: 'done' })
          continue
        }

        // 审批闸门：全局开关命中的敏感工具；外加规则——工作区权限非"完全访问"时，
        // run_bg 命令引用本会话工作区之外的路径也必须先经批准
        let forceCross = false
        let crossNote = ''
        if (fc.name === 'run_bg' && emit.requestApproval && !alwaysAllowed.has(`${conversationId}:run_bg`)) {
          try {
            const cmd = String(JSON.parse(fc.args || '{}').command || '')
            if (wsPath) {
              const outside = (cmd.match(/\/[\w.\/\-\u4e00-\u9fa5]+/g) || []).filter((x) => x !== wsPath && !x.startsWith(wsPath + '/'))
              if (outside.length) {
                const convRow2 = store.getConversationRaw(conversationId)
                const eff = convRow2.cli_permission != null ? String(convRow2.cli_permission) : store.getSettings().defaultCliPermission ?? 'workspace-write'
                if (eff !== 'full-access') {
                  forceCross = true
                  crossNote = ` ⚠️ 涉及工作区外路径：${outside.slice(0, 3).join('  ')}`
                }
              }
            }
          } catch {
            /* 解析失败按不跨区处理 */
          }
        }
        // 「完全访问」= 用户预先授权：不再弹审批（与 CLI 路径同语义）
        const preAuthorized = store.effectiveCliPermission(conversationId, agent.id) === 'full-access'
        if (
          emit.requestApproval &&
          !preAuthorized &&
          !alwaysAllowed.has(`${conversationId}:${fc.name}`) &&
          ((store.getSettings().requireToolApproval && (APPROVAL_GATED.has(fc.name) || ADMIN_NAMES.has(fc.name) || BG_GATE.has(fc.name))) || forceCross)
        ) {
          const decision = await emit.requestApproval({ conversationId, messageId, agentName: agent.name, tool: fc.name, argsBrief: (entry.argsBrief ?? "") + crossNote })
          if (decision === 'always') alwaysAllowed.add(`${conversationId}:${fc.name}`)
          if (decision === 'deny') {
            entry.state = 'error'
            messages.push({ role: 'tool', tool_call_id: fc.id, content: '用户拒绝了本次操作。请不要立刻用相同参数重试；如确有必要，换一种方式或先询问用户。' })
            emit.broadcast({ type: 'task.progress', messageId, step: toolCallsMeta.length, tool: fc.name, state: 'error', brief: '用户拒绝了本次操作' })
            continue
          }
        }
        const t0 = Date.now()
        try {
          const out = ADMIN_NAMES.has(fc.name)
            ? await runAdminTool(fc.name, JSON.parse(fc.args || '{}'), {
                conversationId,
                callerName: agent.name,
                onCreated: (c) => {
                  entry.created = c
                },
              })
            : wsPath && WS_TOOL_NAMES.has(fc.name)
              ? await runWsTool(fc.name, fc.args, wsPath)
              : BG_ALL.has(fc.name)
                ? await runBgTool(fc.name, fc.args, { conversationId, agentName: agent.name, agentId: agent.id, cwd: wsPath || '/workspaces' })
                : await runTool(fc.name, fc.args)
          entry.state = 'done'
          entry.ms = Date.now() - t0
          // 管理工具会改动智能体/会话清单：通知所有客户端刷新侧栏
          if (ADMIN_NAMES.has(fc.name)) emit.broadcast({ type: 'roster.changed', what: fc.name })
          messages.push({ role: 'tool', tool_call_id: fc.id, content: out })
          emit.broadcast({ type: 'task.progress', messageId, step: toolCallsMeta.length, tool: fc.name, state: 'done', brief: out.slice(0, 60) })
        } catch (e: any) {
          entry.state = 'error'
          entry.ms = Date.now() - t0
          const msg = String(e?.message ?? e)
          messages.push({ role: 'tool', tool_call_id: fc.id, content: `工具执行失败：${msg}` })
          emit.broadcast({ type: 'task.progress', messageId, step: toolCallsMeta.length, tool: fc.name, state: 'error', brief: msg.slice(0, 80) })
        }
      }
    }

    const meta: MessageMeta = { ...metaSeed }
    if (usage.promptTokens || usage.completionTokens) meta.usage = usage
    if (toolCallsMeta.length) meta.toolCalls = toolCallsMeta
    if (handoff) meta.handoff = { from: agent.name, ...handoff }
    store.updateMessage(messageId, full, meta)
    store.recordUsage({
      conversationId,
      agentId: agent.id,
      purpose: toolCallsMeta.length ? 'task' : 'chat',
      provider: provider.name,
      model,
      ...usage,
    })
    emit.broadcast({ type: 'message.completed', messageId, content: full, meta })
    return { messageId, content: full, meta, handoff, aborted: signal.aborted, failed: false }
  } catch (err: any) {
    const aborted = signal.aborted
    if (messageId) {
      if (aborted) {
        const meta: MessageMeta = { ...metaSeed, stopped: true }
        if (toolCallsMeta.length) meta.toolCalls = toolCallsMeta
        store.updateMessage(messageId, full, meta)
        emit.broadcast({ type: 'message.completed', messageId, content: full, meta })
        return { messageId, content: full, meta, handoff: null, aborted: true, failed: false }
      }
      const text = mapLlmError(err)
      const meta: MessageMeta = { ...metaSeed, error: text }
      if (toolCallsMeta.length) meta.toolCalls = toolCallsMeta
      store.updateMessage(messageId, full, meta)
      emit.broadcast({ type: 'message.error', messageId, error: text })
      return { messageId, content: full, meta, handoff: null, aborted: false, failed: true }
    }
    // 流开始前的配置类错误（如 MODEL_NOT_CONFIGURED）
    emit.broadcast({
      type: 'error',
      code: typeof err?.code === 'string' ? err.code : 'LLM_ERROR',
      message: typeof err?.message === 'string' && err.code ? err.message : mapLlmError(err),
    })
    return { messageId: null, content: '', meta: {}, handoff: null, aborted: false, failed: true }
  }
}
