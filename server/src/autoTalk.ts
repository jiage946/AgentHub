import * as store from './store.ts'
import { completeOnce } from './llm.ts'
import type { AgentRaw } from './store.ts'
import type { Row } from './db.ts'

/** 最近群消息转录（供自判决使用） */
export function buildTranscript(conversationId: string, members: AgentRaw[], limit = 14): string {
  const nameById = new Map(members.map((m) => [m.id, m.name]))
  const rows = store.historyForContext(conversationId, limit) as Row[]
  return rows
    .map((r) => {
      const content = String(r.content ?? '')
        .replace(/!\[[^\]]*\]\([^)]*\)/g, '[图片]')
        .replace(/\s+/g, ' ')
        .slice(0, 200)
      if (!content) return ''
      const who =
        String(r.sender_type) === 'user' ? '用户' : nameById.get(String(r.sender_agent_id ?? '')) ?? '成员'
      return `${who}：${content}`
    })
    .filter(Boolean)
    .join('\n')
}

/**
 * 判断是"要接话"还是"忽略"（小模型也稳）：先查"忽略"，再查"要"，默认忽略（沉默）。
 */
function parseDecision(text: string): boolean {
  const t = String(text ?? '').trim()
  if (!t) return false
  if (/忽略|不用|不必|不需要|沉默|算了|没我|不是我的|pass|no\b|^不/.test(t)) return false
  if (/要接话|^要$|^要[，,。\s]|想接|该我|我来|参与/.test(t)) return true
  return false // 模糊时默认沉默，避免刷屏
}

/**
 * 单个成员是否决定接话（去中心化自判决）。用父默认模型做一次极短结构化判断；
 * 任何失败（模型不可用/解析失败）一律返回 false（沉默），绝不因判断失败而打扰或卡住。
 */
export async function selfCheckSpeaking(
  member: AgentRaw,
  conversationId: string,
  signal: AbortSignal,
): Promise<boolean> {
  if (signal.aborted) return false
  const members = store.responderAgentsFor(conversationId)
  const conv = store.getConversationRaw(conversationId)
  let provider: ReturnType<typeof store.getProviderRaw>
  let model: string
  try {
    const resolved = store.resolveModelForAgent(store.getParentAgent())
    provider = resolved.provider
    model = resolved.model
  } catch {
    return false
  }

  const transcript = buildTranscript(conversationId, members)
  const persona = `${member.name}${member.tagline ? '（' + member.tagline + '）' : ''}`
  const prompt = `你是"群聊自动接话器"。判断成员「${persona}」对下面群聊的最新一条消息是否应该主动接话。

「${persona}」的角色设定：
${member.systemPrompt.slice(0, 500)}

群聊记录（旧→新，最后一行是最新消息）：
${transcript || '（空）'}

规则：
- 只有当"最新消息"明显需要该成员的专业/角色/被点名时才接话
- 闲聊、致谢、告别、与它无关、已有他人充分回答的——都选忽略
- 宁可沉默，避免刷屏

只输出一个词：要接话 或 忽略`

  try {
    const r = await completeOnce({ provider, model, messages: [{ role: 'user', content: prompt }], maxTokens: 8 })
    store.recordUsage({
      conversationId,
      agentId: member.id,
      purpose: 'dispatch',
      provider: provider.name,
      model,
      ...r.usage,
    })
    return parseDecision(r.text)
  } catch {
    return false
  }
}
