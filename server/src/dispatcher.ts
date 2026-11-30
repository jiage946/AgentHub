import * as store from './store.ts'
import { completeOnce } from './llm.ts'
import { jsonParse } from './utils.ts'
import type { Row } from './db.ts'

export interface DispatchResult {
  speakers: string[] // agentId 列表（已按群名单顺序过滤）
  reason: string
  failed?: string // 调度调用本身失败的原因（与"判定无人接话"区分开）
}

/**
 * 群自动模式调度器：读最近群消息，决定谁接话。
 * 模型用父智能体的默认模型（设计 §3.4-B），输出限制在小 JSON。
 * 容错：speakers 里的元素允许是 id 或名字；解析失败视为失败而非静默。
 */
export async function dispatchSpeakers(conversationId: string, signal: AbortSignal): Promise<DispatchResult> {
  const members = store.responderAgentsFor(conversationId)
  if (members.length === 0) return { speakers: [], reason: '' }

  const conv = store.getConversationRaw(conversationId)
  let provider: ReturnType<typeof store.getProviderRaw>
  let model: string
  try {
    const resolved = store.resolveModelForAgent(store.getParentAgent())
    provider = resolved.provider
    model = resolved.model
  } catch (err: any) {
    return { speakers: [], reason: '', failed: String(err?.message ?? err) }
  }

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
- 只要消息向群里提出了问题、请求或需要延续的协作，就应有相关成员回应；"用户的问题在问某个成员"时该成员必须被选中
- 只选职责与消息明显相关、或正在延续协作链条的成员；确实无关或只是寒暄致谢才返回空数组
- 最多 3 个；按成员列表顺序排列
输出格式（严格 JSON，不要代码块标记）：{"speakers":["成员的id或名字"],"reason":"30字以内理由"}`

  let text = ''
  try {
    const r = await completeOnce({ provider, model, messages: [{ role: 'user', content: prompt }], maxTokens: 400, signal })
    text = r.text
    store.recordUsage({
      conversationId,
      agentId: null,
      purpose: 'dispatch',
      provider: provider.name,
      model,
      ...r.usage,
    })
  } catch (err: any) {
    return { speakers: [], reason: '', failed: String(err?.message ?? err).slice(0, 160) }
  }

  const cleaned = text.replace(/```(?:json)?/g, '')
  const match = /\{[\s\S]*\}/.exec(cleaned)
  const parsed = jsonParse<{ speakers?: unknown; reason?: unknown } | null>(match?.[0], null)
  if (!parsed || !Array.isArray(parsed.speakers)) {
    return { speakers: [], reason: '', failed: '调度器返回不是有效 JSON：' + text.slice(0, 80) }
  }

  // 接受 id 或名字（模型常无视 id 用名字），按群名单顺序去重
  const keys = parsed.speakers.map((s) => String(s).trim()).filter(Boolean)
  const chosen = new Set<string>()
  for (const k of keys) {
    const byId = members.find((m) => m.id === k)
    const byName = byId ?? members.find((m) => m.name === k) ?? members.find((m) => k.includes(m.name))
    if (byName) chosen.add(byName.id)
  }
  const speakers = members.filter((m) => chosen.has(m.id)).map((m) => m.id)
  return { speakers, reason: String(parsed.reason ?? '').slice(0, 60) }
}
