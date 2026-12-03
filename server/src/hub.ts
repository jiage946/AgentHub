import type http from 'node:http'
import { WebSocketServer, WebSocket } from 'ws'
import * as store from './store.ts'
import { db, type Row } from './db.ts'
import { runAgentTurn, type TurnEvents } from './runner.ts'
import { selfCheckSpeaking } from './autoTalk.ts'
import { maybeCompress } from './memory.ts'
import type { AgentRaw } from './store.ts'
import type { MessageMeta, WsClientEvent, WsServerEvent } from '../../shared/protocol.ts'

const MAX_CONTENT = 32_000
const MAX_HANDOFF_HOPS = 8
// 防刷屏与轮数上限均已按用户要求移除：成员间接力（含两人小组互相 @、多轮返工）不设次数限制，
// 收敛依赖任务群闭环纪律（交接/求决策/明确收尾三选一）与用户随时可用的「停止」。

let hubSingleton: Hub | null = null

/** 后台任务完成后自动唤起提交者处理（谁提交、谁跟进；忙则放弃，通知仍在历史里） */
export function followUpBackground(conversationId: string, agentId: string, label: string, detail: string) {
  hubSingleton?.startBgFollow(conversationId, agentId, label, detail)
}

/** 定时任务到点：以用户消息注入目标会话（带 ⏰ meta 标记），走正常应答管线 */
export function injectScheduledMessage(conversationId: string, content: string, scheduled: { spec: string; by?: string }) {
  if (!hubSingleton) return
  hubSingleton.ingestUserMessage(conversationId, content, { scheduled })
}

/** 插入一条系统消息并实时广播（API 层可用于群事件留痕，如建群/成员进出） */
/** 供后台任务等模块广播自定义事件 */
export function broadcastEvent(ev: WsServerEvent) {
  hubSingleton?.broadcast(ev)
}

/** 任务线派活（模块级入口，API 层调用） */
export function startLaneTask(laneId: string, memberAgentId: string, taskText: string, requesterName: string) {
  hubSingleton?.startLaneTask(laneId, memberAgentId, taskText, requesterName)
}

/** 会话是否有进行中的生成（侧栏"正在对话"指示用） */
export function isGenerating(conversationId: string): boolean {
  return hubSingleton?.runs.has(conversationId) ?? false
}

/** 供 API 层在删除会话等场景中止该会话的进行中生成 */
export function abortConversationRuns(conversationId: string) {
  hubSingleton?.abortConversation(conversationId)
}

export function pushSystemMessage(conversationId: string, content: string, meta?: MessageMeta): string {
  const id = store.insertMessage({ conversationId, senderType: 'system', kind: 'system', content, meta: meta ?? null })
  const row = db.prepare('SELECT * FROM messages WHERE id = ?').get(id) as Row
  hubSingleton?.broadcast({ type: 'message.new', message: store.rowToMessageDto(row as any) })
  return id
}

/**
 * CLI/HTTP 平台能力审批闸门：「工具审批」开启时，先留一条系统消息、挂审批卡，等用户决定。
 * always 视为放行并在本进程记住（同会话+同类操作不再询问；重启后恢复询问，安全默认）。
 * 仅在调用方确认 settings.requireToolApproval 为真时调用。
 */
const gateAlways = new Set<string>()
export async function gatePlatformCall(
  conversationId: string,
  agentName: string,
  action: string,
  detail: string,
): Promise<{ ok: boolean; asked: boolean; reason?: string }> {
  const key = `${conversationId}::${action}`
  if (gateAlways.has(key)) return { ok: true, asked: false }
  if (!hubSingleton) return { ok: true, asked: false }
  const msgId = pushSystemMessage(conversationId, `🛡️ ${agentName} 请求执行「${action}」：${detail}`)
  const d = await hubSingleton.requestApproval({ conversationId, messageId: msgId, agentName, tool: action, argsBrief: detail })
  if (d === 'always') {
    gateAlways.add(key)
    return { ok: true, asked: true }
  }
  if (d === 'allow') return { ok: true, asked: true }
  return { ok: false, asked: true, reason: '用户未批准（拒绝或超时）' }
}

/** 消息是否明显在找人/求互动（用于全员沉默时的兜底应答判定） */
function seeksEngagement(text: string): boolean {
  const t = String(text ?? '').replace(/!\[[^\]]*\]\([^)]*\)/g, '') // 忽略图片引用
  return /[?？]|吗\s*$|呢\s*$|人呢|有人吗|在吗|在不在|有没有人|谁能|^你们|^大家|说句话|来聊聊|回应一下/.test(t.trim())
}

export class Hub implements TurnEvents {
  private wss: WebSocketServer
  runs = new Map<string, AbortController>() // 正在处理（含排队消费）的循环
  private queues = new Map<string, string[]>() // 排队待处理的用户消息内容
  private pendingApprovals = new Map<string, (d: 'allow' | 'always' | 'deny') => void>() // 工具审批等待池

  constructor(server: http.Server) {
    hubSingleton = this
    this.wss = new WebSocketServer({ server, path: '/ws' })
    this.wss.on('connection', (ws) => {
      ws.on('message', (raw) => {
        let ev: WsClientEvent
        try {
          ev = JSON.parse(String(raw))
        } catch {
          return
        }
        this.dispatch(ws, ev).catch((err: any) => {
          sendJson(ws, {
            type: 'error',
            code: typeof err?.code === 'string' ? err.code : 'INTERNAL',
            message: err?.message ?? String(err),
          })
        })
      })
    })
  }

  /** 让额外的 HTTP(S) server 也接受 /ws 升级（https 双协议监听共用同一套连接与状态） */
  attachServer(server: http.Server | import('node:https').Server) {
    server.on('upgrade', (req, socket, head) => {
      if ((req.url || '').split('?')[0] !== '/ws') return
      this.wss.handleUpgrade(req, socket as import('node:stream').Duplex, head, (ws) => this.wss.emit('connection', ws, req))
    })
  }

  broadcast(ev: WsServerEvent) {
    const data = JSON.stringify(ev)
    for (const c of this.wss.clients) {
      if (c.readyState === WebSocket.OPEN) c.send(data)
    }
  }

  private broadcastSystem(conversationId: string, content: string, meta?: MessageMeta) {
    pushSystemMessage(conversationId, content, meta)
  }

  /** 工具审批：广播请求并等待用户决定（5 分钟无响应自动拒绝） */
  requestApproval(info: { conversationId: string; messageId: string; agentName: string; tool: string; argsBrief: string }): Promise<'allow' | 'always' | 'deny'> {
    const approvalId = `appr-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
    return new Promise((resolve) => {
      const settle = (d: 'allow' | 'always' | 'deny', timedOut = false) => {
        if (!this.pendingApprovals.delete(approvalId)) return
        if (timedOut) this.broadcast({ type: 'approval.resolved', approvalId, decision: d, timedOut: true })
        resolve(d)
      }
      this.pendingApprovals.set(approvalId, (d) => settle(d))
      setTimeout(() => settle('deny', true), 5 * 60_000)
      this.broadcast({ type: 'approval.request', approvalId, ...info })
    })
  }

  private async dispatch(ws: import('ws').WebSocket, ev: WsClientEvent) {
    if (ev?.type === 'approval.respond') {
      const cb = this.pendingApprovals.get(String(ev.approvalId))
      if (cb) cb(ev.decision === 'always' || ev.decision === 'deny' ? ev.decision : 'allow')
      return
    }
    if (ev?.type === 'chat.send') {
      const conversationId = String(ev.conversationId ?? '')
      const content = String(ev.content ?? '').trim()
      if (!conversationId || !content) return
      if (content.length > MAX_CONTENT) {
        return sendJson(ws, { type: 'error', code: 'BAD_REQUEST', message: `消息过长（上限 ${MAX_CONTENT} 字）` })
      }
      this.ingestUserMessage(conversationId, content)
    } else if (ev?.type === 'chat.retry') {
      const conversationId = String(ev.conversationId ?? '')
      if (!conversationId) return
      const conv = store.getConversationRaw(conversationId)
      if (this.runs.has(conversationId)) {
        return sendJson(ws, { type: 'error', code: 'BUSY', message: '该会话正在生成回复，请先停止或等待完成' })
      }
      // 找到最后一条用户消息；移除其后所有失败/停止的智能体消息后重跑
      const lastUser = db
        .prepare("SELECT * FROM messages WHERE conversation_id = ? AND sender_type = 'user' ORDER BY created_at DESC, id DESC LIMIT 1")
        .get(conversationId) as Row | undefined
      if (!lastUser) {
        return sendJson(ws, { type: 'error', code: 'NOTHING_TO_RETRY', message: '没有可重试的消息' })
      }
      const bad = db
        .prepare(
          "SELECT id FROM messages WHERE conversation_id = ? AND sender_type = 'agent' AND created_at > ? AND (meta LIKE '%\"error\"%' OR meta LIKE '%\"stopped\"%')",
        )
        .all(conversationId, Number(lastUser.created_at)) as Row[]
      for (const b of bad) {
        db.prepare('DELETE FROM messages WHERE id = ?').run(String(b.id))
        this.broadcast({ type: 'message.deleted', messageId: String(b.id), conversationId })
      }
      // 重试发生在 idle 时；用独立 ac 直接跑一次，结束发 idle
      const ac = new AbortController()
      this.runs.set(conversationId, ac)
      try {
        await this.respondTo(conversationId, conv, String(lastUser.content ?? ''), ac)
        void maybeCompress(conversationId)
      } finally {
        this.runs.delete(conversationId)
        this.broadcast({ type: 'chat.idle', conversationId })
      }
    } else if (ev?.type === 'chat.stop') {
      this.abortConversation(String(ev.conversationId ?? ''))
    }
  }

  /** 中止某会话的进行中生成并清空排队（chat.stop 与删除会话共用） */
  abortConversation(conversationId: string) {
    const ac = this.runs.get(conversationId)
    if (ac) {
      this.queues.set(conversationId, []) // 停止 = 清空未处理的排队
      ac.abort()
      this.broadcast({ type: 'chat.stopped', conversationId })
    }
  }

  /** 若该会话没有正在运行的处理循环，则启动一个去消费队列。 */
  /**
   * 以用户身份注入一条消息并驱动应答管线（WS chat.send 与定时任务共用）。
   * extraMeta 合并进消息 meta（如 scheduled 标记）。会话不存在则抛错。
   */
  ingestUserMessage(conversationId: string, content: string, extraMeta?: Partial<MessageMeta>, opts?: { noQueue?: boolean }) {
    store.getConversationRaw(conversationId) // 不存在则抛错

    // 解析 /技能名（可多个）：命中则注入技能指令，模型侧正文取剥离标记后的内容
    const parsed = store.parseSkills(content)
    const bodyText = parsed.skills.length ? parsed.rest || '（请依据上述技能说明开始工作；若需要我提供内容，请告知。）' : content

    // 用户消息立即落库并广播（输入不阻塞：不排队等待即可继续发下一条）
    const userMsgId = store.insertMessage({
      conversationId,
      senderType: 'user',
      // 存用户原文（含 /技能 标记）——句中调用时正文不应缺字；模型侧由 queue 传剥离后的触发文本
      content,
      meta: {
        ...(parsed.skills.length ? { skills: parsed.skills.map((s) => s.name), skill: parsed.skills[0].name } : null),
        ...(extraMeta ?? null),
      },
    })
    const row = db.prepare('SELECT * FROM messages WHERE id = ?').get(userMsgId) as Row
    this.broadcast({ type: 'message.new', message: store.rowToMessageDto(row as any) })
    if (opts?.noQueue) return // 仅落库展示，由调用方自行驱动应答（任务线受控执行）

    // 入队并驱动处理循环
    const q = this.queues.get(conversationId) ?? []
    q.push(bodyText)
    this.queues.set(conversationId, q)
    this.kick(conversationId)
  }

  private kick(conversationId: string) {
    if (this.runs.has(conversationId)) return // 已有循环在跑，会自行消费新入队的消息
    const ac = new AbortController()
    this.runs.set(conversationId, ac)
    ;(async () => {
      try {
        await this.runProcessor(conversationId, ac)
      } finally {
        this.runs.delete(conversationId)
        // 收尾竞态：若期间又有新消息入队（且未停止），重启处理；否则发 idle 让前端复位
        if (!ac.signal.aborted && (this.queues.get(conversationId) ?? []).length > 0) {
          this.kick(conversationId)
          return
        }
        this.queues.delete(conversationId)
        this.broadcast({ type: 'chat.idle', conversationId })
      }
    })()
  }

  /** 后台任务完成 → 提交者自动跟进一轮（不经由用户消息） */
  startBgFollow(conversationId: string, agentId: string, label: string, detail: string) {
    if (this.runs.has(conversationId)) return
    let agent: AgentRaw
    try {
      agent = store.getAgentRaw(agentId)
    } catch {
      return
    }
    if (agent.archived) return
    const ac = new AbortController()
    this.runs.set(conversationId, ac)
    ;(async () => {
      try {
        const res = await runAgentTurn({
          conversationId,
          agent,
          emit: this,
          signal: ac.signal,
          admin: agent.isParent,
          inputOverride: `【系统·后台任务完成】你提交的后台任务已结束，通知原文如下：\n\n${detail}\n\n请核对输出，把关键结果以用户视角汇报（图片/文件用 markdown 链接展示），并执行必要的后续动作。若结果异常请如实说明并给出建议。`,
        })
        // 跟进汇报里的「下一步：@成员」同样要能触发到人（此前该路径静默丢失指派）
        if (res?.content && !ac.signal.aborted) {
          const targets = store
            .responderAgentsFor(conversationId)
            .filter((a) => a.name && String(res.content).includes('@' + a.name) && a.id !== agent.id)
          if (targets.length) await this.runChain(conversationId, targets, ac, true)
        }
      } finally {
        this.runs.delete(conversationId)
        if (!ac.signal.aborted && (this.queues.get(conversationId) ?? []).length > 0) {
          this.kick(conversationId)
          return
        }
        this.broadcast({ type: 'chat.idle', conversationId })
      }
    })()
  }

  /** 任务线派活：成员在 lane 里执行任务，完成后唤醒主智能体在 lane 里复核 */
  startLaneTask(laneId: string, memberAgentId: string, taskText: string, requesterName: string) {
    if (this.runs.has(laneId)) throw new Error('该成员的任务线正忙（上一个任务还在执行），稍后再派')
    let member: AgentRaw
    try {
      member = store.getAgentRaw(memberAgentId)
    } catch {
      return
    }
    this.ingestUserMessage(laneId, taskText, { laneTask: { by: requesterName } }, { noQueue: true })
    const ac = new AbortController()
    this.runs.set(laneId, ac)
    ;(async () => {
      try {
        const res = await runAgentTurn({ conversationId: laneId, agent: member, emit: this, signal: ac.signal })
        if (res?.content && !ac.signal.aborted) {
          let parent: AgentRaw
          try {
            parent = store.getAgentRaw(store.getParentAgent().id)
          } catch {
            parent = null as unknown as AgentRaw
          }
          if (parent && !parent.archived) {
            await runAgentTurn({
              conversationId: laneId,
              agent: parent,
              emit: this,
              signal: ac.signal,
              admin: true,
              inputOverride: '【任务线·成员已完成】上面是受托成员对本任务的回复。请复核：符合要求就简短确认结论；有问题就明确指出差距并请对方继续。若结论需要让用户知道，请到主会话（与用户的单聊）里汇报——用户可随时点进本任务线查看全过程。',
            })
          }
        }
      } finally {
        this.runs.delete(laneId)
        this.broadcast({ type: 'chat.idle', conversationId: laneId })
      }
    })()
  }

  /** 按 FIFO 逐条消费用户消息；每条独立触发应答（含自动连锁）。 */
  private async runProcessor(conversationId: string, ac: AbortController) {
    for (;;) {
      if (ac.signal.aborted) return
      const q = this.queues.get(conversationId)
      if (!q || q.length === 0) return
      const content = q.shift()!
      let conv: Row
      try {
        conv = store.getConversationRaw(conversationId)
      } catch {
        continue // 会话已被删除，跳过
      }
      await this.respondTo(conversationId, conv, content, ac)
      void maybeCompress(conversationId) // 超阈值则后台折叠，不阻塞下一条
    }
  }

  /** 对一条用户消息做出应答：dm / 群（显式@ 或 去中心化自动接话）。 */
  private async respondTo(conversationId: string, conv: Row, content: string, ac: AbortController) {
    if (String(conv.kind) === 'group') {
      const settings = store.getGroupSettings(conversationId)
      const mentioned = pickMentionedAgents(content, conversationId)
      const seeded = new Set(mentioned.map((m) => m.id))
      if (mentioned.length > 0) {
        // 显式 @ 的成员保证回应（两种模式都如此）
        await this.runChain(conversationId, mentioned, ac, settings.allowHandoff)
      }
      // 自动模式（自由模式）：其余成员各自读会话自行决定是否接话，可多人、可互相接龙
      if (settings.mode === 'auto') {
        await this.selfTalkLoop(conversationId, ac, seeded, content)
      }
    } else {
      const responders = store.responderAgentsFor(conversationId)
      if (responders.length === 0) {
        this.broadcastSystem(conversationId, '当前会话没有可应答的智能体成员。')
        return
      }
      await this.runChain(conversationId, responders, ac, false)
    }
  }

  /**
   * 自由模式：每一轮，每位成员重新读取整个会话（含刚发生的发言），自行决定开不开口。
   * - 愿意接话的都可发言（不限人数）；成员之间互相接话自然延续
   * - 某一轮无人开口 → 自然结束；也可随时"停止"或切到 @提及打断（每轮复读模式）
   * - skipFirst：本轮已被显式 @ 的成员（不重复判定）
   * - 兜底：用户明显在找人而首轮无人自发回应时，最久没说话的成员接一句
   */
  private async selfTalkLoop(conversationId: string, ac: AbortController, _skipFirst?: Set<string>, userContent = '') {
    const toolFired = new Set<string>() // 本链中已被成员 @ 出场的工具（每个至多一次，防循环）
    for (let round = 0; !ac.signal.aborted; round++) {
      // 复读模式：中途切到 @提及即终止
      if (store.getGroupSettings(conversationId).mode !== 'auto') break

      // 只有角色成员会被询问；工具成员只在被 @ 时回应（显式 @ 路径不受影响）。
      // 工作群聊（会话设了 CLI 模式）：主智能体也只在被 @ 时动手——CLI 一轮开销大，不随闲聊触发。
      const cliConv = store.getConversationRaw(conversationId).cli_kind != null
      // 防刷屏已移除：所有角色成员（含本轮已被 @ 过的）每轮都重新判定，想接就接
      const members = store
        .responderAgentsFor(conversationId)
        .filter((m) => m.kind !== 'tool' && !(cliConv && m.isParent))
      if (members.length === 0) {
        if (round === 0) continue
        break
      }

      const decided: AgentRaw[] = []
      const judged: NonNullable<MessageMeta['judgments']> = []
      let firstErr: string | null = null
      let anyJudged = false
      for (const m of members) {
        if (ac.signal.aborted) break
        const t0 = Date.now()
        const verdict = await selfCheckSpeaking(m, conversationId, ac.signal)
        const ms = Date.now() - t0
        if (verdict.v === 'yes') {
          decided.push(m)
          judged.push({ name: m.name, v: 'yes', ms })
        } else if (verdict.v === 'no') {
          anyJudged = true
          judged.push({ name: m.name, v: 'ignore', ms })
        } else {
          if (!firstErr) firstErr = verdict.reason
          judged.push({ name: m.name, v: 'error', ms, reason: verdict.reason })
        }
      }
      let fallbackName: string | undefined
      if (decided.length === 0) {
        // 区分"模型故障导致的全体沉默"与"成员确实都不想接话"；只在首轮提示一次，别刷屏
        if (round === 0 && firstErr && !anyJudged) {
          this.broadcastSystem(conversationId, `⚠️ 自动接话失败：${firstErr}（本次无人能接话，请检查设置中的模型服务，或稍后重发）`)
          break
        }
        // 兜底：用户在找人/求互动而无人自发应答 → 让最久没说话的成员接一句（保证有人理）
        if (round === 0 && seeksEngagement(userContent)) {
          const fb = this.pickLeastRecentSpeaker(conversationId, members)
          if (fb) {
            decided.push(fb)
            fallbackName = fb.name
          }
        }
        if (decided.length === 0) {
          if (round === 0 && judged.length > 0) this.emitJudgments(conversationId, judged)
          break
        }
      }
      if (round === 0 && judged.length > 0) this.emitJudgments(conversationId, judged, fallbackName)

      const allowHandoff = store.getGroupSettings(conversationId).allowHandoff
      const spoken = await this.runChain(conversationId, decided, ac, allowHandoff)
      // 成员发言里 @ 了工具（如"@天气通 报下天气"）→ 该工具点名回应；输出继续可再引出别的工具
      if (spoken.length > 0 && !ac.signal.aborted) {
        const tools = store
          .responderAgentsFor(conversationId)
          .filter((t) => t.kind === 'tool' && !toolFired.has(t.id))
        for (const t of tools) {
          if (ac.signal.aborted) break
          if (!spoken.some((s) => s.includes('@' + t.name))) continue
          toolFired.add(t.id)
          spoken.push(...(await this.runChain(conversationId, [t], ac, false)))
        }
      }
    }
  }

  /** 把本轮"要不要接话"的判定过程透明化：一条可渲染的结构化系统行（导出为纯文本） */
  private emitJudgments(conversationId: string, judged: NonNullable<MessageMeta['judgments']>, fallback?: string) {
    const VTEXT = { yes: '想接', ignore: '忽略', error: '失败' } as const
    const parts = judged.map((j) => `${j.name}·${VTEXT[j.v]}${j.v === 'error' && j.reason ? `(${String(j.reason).slice(0, 40)})` : ''}`)
    const text = `👀 接话判定：${parts.join('　')}${fallback ? `　→　无人应答，由「${fallback}」兜底` : ''}`
    this.broadcastSystem(conversationId, text, { judgments: judged, ...(fallback ? { fallback } : {}) })
  }

  /** 兜底选人：最久没发言的成员（从未发言视为最久），并列取名单顺序第一 */
  private pickLeastRecentSpeaker(conversationId: string, members: AgentRaw[]): AgentRaw | null {
    if (members.length === 0) return null
    let last = new Map<string, number>()
    try {
      const rows = db
        .prepare(
          "SELECT sender_agent_id AS aid, MAX(created_at) AS ts FROM messages WHERE conversation_id = ? AND sender_type = 'agent' GROUP BY sender_agent_id",
        )
        .all(conversationId) as { aid: string; ts: number }[]
      last = new Map(rows.map((r) => [String(r.aid), Number(r.ts) || 0]))
    } catch {
      /* 查询失败则按名单顺序取第一个 */
    }
    let best = members[0]
    let bestTs = last.get(members[0].id) ?? 0
    for (const m of members) {
      const t = last.get(m.id) ?? 0
      if (t < bestTs) {
        best = m
        bestTs = t
      }
    }
    return best
  }

  /**
   * 依次运行一组智能体；支持 handoff 接力（上限 MAX_HANDOFF_HOPS，防环）。
   * 返回本轮实际产出的消息文本（用于检测对工具成员的 @ 指派）。
   */
  private async runChain(conversationId: string, initial: AgentRaw[], ac: AbortController, handoffAllowed: boolean): Promise<string[]> {
    const spoken: string[] = []
    const queue: { agent: AgentRaw; note: string | null }[] = initial.map((agent) => ({ agent, note: null }))
    let hops = 0

    while (queue.length > 0) {
      const { agent, note } = queue.shift()!
      if (ac.signal.aborted) break

      const otherNames = handoffAllowed
        ? store
            .responderAgentsFor(conversationId)
            .filter((a) => a.id !== agent.id)
            .map((a) => a.name)
        : undefined

      const res = await runAgentTurn({
        conversationId,
        agent,
        emit: this,
        signal: ac.signal,
        extraSystemNote: note,
        handoffMembers: otherNames,
        admin: agent.isParent,
      })
      if (res && res.content) spoken.push(String(res.content))

      if (res.handoff?.to && handoffAllowed && hops < MAX_HANDOFF_HOPS && !ac.signal.aborted) {
        const target = store
          .responderAgentsFor(conversationId)
          .find((a) => a.name === res.handoff!.to)
        if (target) {
          hops++
          this.broadcastSystem(
            conversationId,
            `⛓️ 「${agent.name}」把任务转交给「${target.name}」${res.handoff.instruction ? '：' + res.handoff.instruction.slice(0, 200) : ''}`,
            { handoff: { from: agent.name, to: target.name, instruction: res.handoff.instruction } },
          )
          queue.push({
            agent: target,
            note: `【任务转交】${agent.name} 把任务转交给了你${res.handoff.instruction ? `：${res.handoff.instruction}` : ''}。请完成属于你的部分，结果直接发到群里。`,
          })
        }
      }

      // 智能体正文 @成员 → 隐式指派（并行生效，让"群里分工"真正触发到人）：
      // 只匹配显式成员名（不展开@所有人，避免总结误触发）；与 handoff 共用跳数上限、同轮去重（visited），不会雪崩。
      if (handoffAllowed && res.content && hops < MAX_HANDOFF_HOPS && !ac.signal.aborted) {
        const text = String(res.content)
        const targets = store
          .responderAgentsFor(conversationId)
          .filter((a) => a.name && text.includes('@' + a.name))
        // 一条消息至多 @ 一个人（用户规则）：只触发文本中最先出现的被 @ 者，需要多人时由其依次带话
        targets.sort((a, b) => text.indexOf('@' + a.name) - text.indexOf('@' + b.name))
        const first = targets[0]
        if (first) {
          hops++
          {
            queue.push({
              agent: first,
              note: `【@指派】${agent.name} 在刚才的发言中 @ 了你、给你安排了工作。请阅读上下文确认属于你的部分，完成后把结果直接发到群里；若与你无关（只是被提及），简短说明即可，不要展开。`,
            })
          }
        }
      }
    }
    return spoken
  }
}

function sendJson(ws: import('ws').WebSocket, ev: WsServerEvent) {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(ev))
}

/**
 * 显式提及解析（两种模式都优先尊重显式 @）：
 * - @所有人 / @全体成员 → 全员按名单顺序
 * - 否则返回被 @ 到的成员（按群内名单顺序去重）
 */
export function pickMentionedAgents(content: string, conversationId: string): AgentRaw[] {
  const members = store.responderAgentsFor(conversationId)
  if (content.includes('@所有人') || content.includes('@全体成员') || /(^|\s)@all\b/i.test(content)) {
    return members
  }
  return members.filter((a) => a.name && content.includes('@' + a.name))
}
