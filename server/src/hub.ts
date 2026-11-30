import type http from 'node:http'
import { WebSocketServer, WebSocket } from 'ws'
import * as store from './store.ts'
import { db, type Row } from './db.ts'
import { runAgentTurn } from './runner.ts'
import type { WsClientEvent, WsServerEvent } from '../../shared/protocol.ts'

const MAX_CONTENT = 32_000

export class Hub {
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

  private async dispatch(ws: import('ws').WebSocket, ev: WsClientEvent) {
    if (ev?.type === 'chat.send') {
      const conversationId = String(ev.conversationId ?? '')
      const content = String(ev.content ?? '').trim()
      if (!conversationId) return
      if (!content) return
      if (content.length > MAX_CONTENT) {
        return sendJson(ws, { type: 'error', code: 'BAD_REQUEST', message: `消息过长（上限 ${MAX_CONTENT} 字）` })
      }
      store.getConversationRaw(conversationId) // 不存在则抛错 → 走 catch 发 error 事件

      if (this.runs.has(conversationId)) {
        return sendJson(ws, { type: 'error', code: 'BUSY', message: '该会话正在生成回复，请先停止或等待完成' })
      }

      // 用户消息落库并广播（前端以此为准，不做乐观渲染）
      const userMsgId = store.insertMessage({ conversationId, senderType: 'user', content })
      const row = db.prepare('SELECT * FROM messages WHERE id = ?').get(userMsgId) as Row
      this.broadcast({ type: 'message.new', message: store.rowToMessageDto(row as any) })

      const responders = store.responderAgentsFor(conversationId)
      if (responders.length === 0) {
        const sysId = store.insertMessage({
          conversationId,
          senderType: 'system',
          kind: 'system',
          content: '当前会话没有可应答的智能体成员。',
        })
        const sysRow = db.prepare('SELECT * FROM messages WHERE id = ?').get(sysId) as Row
        this.broadcast({ type: 'message.new', message: store.rowToMessageDto(sysRow as any) })
        return
      }
      for (const agent of responders) {
        await runAgentTurn({ conversationId, agent, emit: this, runs: this.runs })
      }
    } else if (ev?.type === 'chat.stop') {
      const conversationId = String(ev.conversationId ?? '')
      const ac = this.runs.get(conversationId)
      if (ac) {
        ac.abort()
        this.broadcast({ type: 'chat.stopped', conversationId })
      }
    }
  }
}

function sendJson(ws: import('ws').WebSocket, ev: WsServerEvent) {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(ev))
}
