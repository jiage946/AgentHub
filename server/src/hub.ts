import type http from 'node:http'
import { WebSocketServer, WebSocket } from 'ws'
import * as store from './store.ts'
import { db, type Row } from './db.ts'
import { runAgentTurn, type TurnEvents } from './runner.ts'
import { dispatchSpeakers } from './dispatcher.ts'
import type { AgentRaw } from './store.ts'
import type { MessageMeta, WsClientEvent, WsServerEvent } from '../../shared/protocol.ts'

const MAX_CONTENT = 32_000
const MAX_HANDOFF_HOPS = 2

export class Hub implements TurnEvents {
  private wss: WebSocketServer
  runs = new Map<string, AbortController>()

  constructor(server: http.Server) {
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

  broadcast(ev: WsServerEvent) {
    const data = JSON.stringify(ev)
    for (const c of this.wss.clients) {
      if (c.readyState === WebSocket.OPEN) c.send(data)
    }
  }

  private broadcastSystem(conversationId: string, content: string, meta?: MessageMeta) {
    const id = store.insertMessage({ conversationId, senderType: 'system', kind: 'system', content, meta: meta ?? null })
    const row = db.prepare('SELECT * FROM messages WHERE id = ?').get(id) as Row
    this.broadcast({ type: 'message.new', message: store.rowToMessageDto(row as any) })
  }

  private async dispatch(ws: import('ws').WebSocket, ev: WsClientEvent) {
    if (ev?.type === 'chat.send') {
      const conversationId = String(ev.conversationId ?? '')
      const content = String(ev.content ?? '').trim()
      if (!conversationId || !content) return
      if (content.length > MAX_CONTENT) {
        return sendJson(ws, { type: 'error', code: 'BAD_REQUEST', message: `消息过长（上限 ${MAX_CONTENT} 字）` })
      }
      const conv = store.getConversationRaw(conversationId)

      if (this.runs.has(conversationId)) {
        return sendJson(ws, { type: 'error', code: 'BUSY', message: '该会话正在生成回复，请先停止或等待完成' })
      }

      // 用户消息落库并广播（前端以此为准，不做乐观渲染）
      const userMsgId = store.insertMessage({ conversationId, senderType: 'user', content })
      const row = db.prepare('SELECT * FROM messages WHERE id = ?').get(userMsgId) as Row
      this.broadcast({ type: 'message.new', message: store.rowToMessageDto(row as any) })

      await this.runTurn(conversationId, conv, content)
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
      await this.runTurn(conversationId, conv, String(lastUser.content ?? ''))
    } else if (ev?.type === 'chat.stop') {
      const conversationId = String(ev.conversationId ?? '')
      const ac = this.runs.get(conversationId)
      if (ac) {
        ac.abort()
        this.broadcast({ type: 'chat.stopped', conversationId })
      }
    }
  }

  /** 路由一轮应答（dm / 群提及 / 群自动）。调用方保证已做 busy 检查。 */
  private async runTurn(conversationId: string, conv: Row, content: string) {
    const ac = new AbortController()
    this.runs.set(conversationId, ac)
    try {
      if (String(conv.kind) === 'group') {
        const settings = store.getGroupSettings(conversationId)
        const mentioned = pickMentionedAgents(content, conversationId)
        if (mentioned.length > 0) {
          await this.runChain(conversationId, mentioned, ac, settings.allowHandoff)
        } else if (settings.mode === 'auto') {
          await this.runAutoLoop(conversationId, settings.maxRounds, settings.allowHandoff, ac)
        }
        // 提及模式下没人被点名：消息只入群上下文，不应答
      } else {
        const responders = store.responderAgentsFor(conversationId)
        if (responders.length === 0) {
          this.broadcastSystem(conversationId, '当前会话没有可应答的智能体成员。')
          return
        }
        await this.runChain(conversationId, responders, ac, false)
      }
    } finally {
      this.runs.delete(conversationId)
      // 本轮不会再有回复（包括"无人接话""调度失败"这类静默路径），通知前端复位
      this.broadcast({ type: 'chat.idle', conversationId })
    }
  }

  /**
   * 依次运行一组智能体；支持 handoff 接力（上限 MAX_HANDOFF_HOPS，防环）。
   * handoffAllowed 且处于群里时，把其他成员名提供给模型作为可转交对象。
   */
  private async runChain(
    conversationId: string,
    initial: AgentRaw[],
    ac: AbortController,
    handoffAllowed: boolean,
  ) {
    const visited = new Set<string>()
    const queue: { agent: AgentRaw; note: string | null }[] = initial.map((agent) => ({ agent, note: null }))
    let hops = 0

    while (queue.length > 0) {
      const { agent, note } = queue.shift()!
      if (ac.signal.aborted) break
      if (visited.has(agent.id)) continue
      visited.add(agent.id)

      const otherNames = handoffAllowed
        ? store
            .responderAgentsFor(conversationId)
            .filter((a) => a.id !== agent.id && !visited.has(a.id))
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

      if (res.handoff?.to && handoffAllowed && hops < MAX_HANDOFF_HOPS && !ac.signal.aborted) {
        const target = store
          .responderAgentsFor(conversationId)
          .find((a) => a.name === res.handoff!.to && !visited.has(a.id))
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
    }
  }

  /** 自动模式：调度器逐轮决定谁接话，直到无人接话或达到轮次上限 */
  private async runAutoLoop(conversationId: string, maxRounds: number, allowHandoff: boolean, ac: AbortController) {
    for (let round = 0; round < Math.max(1, Math.min(maxRounds || 2, 5)); round++) {
      if (ac.signal.aborted) break
      const decision = await dispatchSpeakers(conversationId, ac.signal)
      if (ac.signal.aborted) break
      if (decision.failed) {
        this.broadcastSystem(conversationId, `⚠️ 自动接话调度失败：${decision.failed}（本次无人接话；可在设置检查模型配置）`)
        break
      }
      if (decision.speakers.length === 0) {
        if (round === 0) {
          this.broadcastSystem(conversationId, `🧭 无人接话${decision.reason ? '：' + decision.reason : ''}`)
        }
        break
      }

      const agents = decision.speakers
        .map((id) => {
          try {
            const a = store.getAgentRaw(id)
            return a.archived ? null : a
          } catch {
            return null
          }
        })
        .filter(Boolean) as AgentRaw[]
      if (agents.length === 0) break

      this.broadcastSystem(conversationId, `🧭 接话：${agents.map((a) => a.name).join('、')}`, {
        dispatch: { speakers: agents.map((a) => a.id), reason: decision.reason },
      })
      await this.runChain(conversationId, agents, ac, allowHandoff)
    }
  }
}

function sendJson(ws: import('ws').WebSocket, ev: WsServerEvent) {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(ev))
}

/**
 * 提及模式：解析内容里的 @名字。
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
