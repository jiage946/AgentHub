import * as store from './store.ts'
import { buildChatMessages } from './context.ts'
import { mapLlmError, streamChat, type UsageOut } from './llm.ts'
import type { MessageMeta, WsServerEvent } from '../../shared/protocol.ts'

export interface TurnEvents {
  broadcast(ev: WsServerEvent): void
}

/** 执行一轮智能体回复：落库 → 流式转发 → 定稿。错误/停止都写入消息 meta。 */
export async function runAgentTurn(opts: {
  conversationId: string
  agent: store.AgentRaw
  emit: TurnEvents
  runs: Map<string, AbortController>
}) {
  const { conversationId, agent, emit, runs } = opts
  const ac = new AbortController()
  runs.set(conversationId, ac)

  let messageId: string | null = null
  let full = ''
  let metaSeed: MessageMeta = {}

  try {
    const { provider, model } = store.resolveModelForAgent(agent)
    metaSeed = { model, provider: provider.name }
    const messages = buildChatMessages(agent, conversationId)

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

    const usage: UsageOut = {}
    for await (const delta of streamChat({
      provider,
      model,
      messages,
      temperature: agent.params?.temperature,
      signal: ac.signal,
      usage,
    })) {
      full += delta
      emit.broadcast({ type: 'message.delta', messageId, text: delta })
    }

    const meta: MessageMeta = { ...metaSeed }
    if (usage.promptTokens || usage.completionTokens) meta.usage = usage
    store.updateMessage(messageId, full, meta)
    store.recordUsage({
      conversationId,
      agentId: agent.id,
      purpose: 'chat',
      provider: provider.name,
      model,
      ...usage,
    })
    emit.broadcast({ type: 'message.completed', messageId, content: full, meta })
  } catch (err: any) {
    const aborted = ac.signal.aborted
    if (messageId) {
      if (aborted) {
        const meta: MessageMeta = { ...metaSeed, stopped: true }
        store.updateMessage(messageId, full, meta)
        emit.broadcast({ type: 'message.completed', messageId, content: full, meta })
      } else {
        const text = mapLlmError(err)
        const meta: MessageMeta = { ...metaSeed, error: text }
        store.updateMessage(messageId, full, meta)
        emit.broadcast({ type: 'message.error', messageId, error: text })
      }
    } else {
      // 模型配置错误等在流开始前抛出的 AppError
      emit.broadcast({
        type: 'error',
        code: typeof err?.code === 'string' ? err.code : 'LLM_ERROR',
        message: typeof err?.message === 'string' && err.code ? err.message : mapLlmError(err),
      })
    }
  } finally {
    runs.delete(conversationId)
  }
}
