import * as store from './store.ts'
import { completeOnce } from './llm.ts'
import { jsonParse } from './utils.ts'
import type { Row } from './db.ts'

export interface DispatchResult {
  speakers: string[] // agentId 列表（已按群名单顺序过滤）
  reason: string
}

/**
 * 群自动模式调度器：读最近群消息，决定谁接话。
 * 模型用父智能体的默认模型（设计 §3.4-B），输出限制在小 JSON。
 */
export async function dispatchSpeakers(conversationId: string, signal: AbortSignal): Promise<DispatchResult> {
  const empty: DispatchResult = { speakers: [], reason: '' }
  const members = store.responderAgentsFor(conversationId)
  if (members.length === 0) return empty

  const conv = store.getConversationRaw(conversationId)
  const { provider, model } = store.resolveModelForAgent(store.getParentAgent())

  const rows = store.historyForContext(conversationId, 14) as Row[]
  const nameById = new Map(members.map((m) => [m.id, m.name]))
  const transcript = rows
    .map((r) => {
      const content = String(r.content ?? '').replace(/\s+/g, ' ').slice(0, 200)
      if (!content) return ''
      const who = String(r.sender_type) === 'user' ? '用户' : nameById.get(String(r.sender_agent_id ?? '')) ?? '成员'
      return `${who}：${content}`
    })
    .filter(Boolean)
    .join('\n')

  const prompt = `你是群聊的调度器，只做决策，不聊天，只输出 JSON。

群名：「${String(conv.title ?? '群聊')}」
成员列表：
${members.map((m) => `- id=${m.id} 名字=${m.name}${m.tagline ? '：' + m.tagline : ''}`).join('\n')}

最近对话（旧→新）：
${transcript || '（暂无消息）'}

任务：判断【最后一条消息】之后，哪些成员应该接话。
规则：
- 只选职责与消息明显相关、或正在延续协作链条的成员；拿不准就不选
- 若最后一条已是某成员对用户的完整回答、或只是闲聊致谢，返回空数组
- 最多 3 个；按成员列表顺序排列
输出格式（严格 JSON，不要代码块）：{"speakers":["成员id"],"reason":"30字以内理由"}`

  let text = ''
  try {
    const r = await completeOnce({ provider, model, messages: [{ role: 'user', content: prompt }], maxTokens: 200, signal })
    text = r.text
    store.recordUsage({
      conversationId,
      agentId: null,
      purpose: 'dispatch',
      provider: provider.name,
      model,
      ...r.usage,
    })
  } catch {
    return empty // 调度失败视为"无人接话"，不打断群聊
  }

  const match = /\{[\s\S]*\}/.exec(text)
  const parsed = jsonParse<{ speakers?: unknown; reason?: unknown } | null>(match?.[0], null)
  if (!parsed || !Array.isArray(parsed.speakers)) return empty

  const chosen = new Set(parsed.speakers.map(String))
  const speakers = members.filter((m) => chosen.has(m.id)).map((m) => m.id)
  return { speakers, reason: String(parsed.reason ?? '').slice(0, 60) }
}
