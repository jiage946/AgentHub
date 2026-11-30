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
 * 判断成员是否接话。返回：
 * - yes/no：模型给出的判定（解析失败按 no，沉默优先）
 * - error：调用本身失败（模型不可用/网络错误），带原因——必须让用户看到，不能装成"没人想说话"
 */
export type SpeakVerdict = { v: 'yes' } | { v: 'no' } | { v: 'error'; reason: string }

export async function selfCheckSpeaking(
  member: AgentRaw,
  conversationId: string,
  signal: AbortSignal,
): Promise<SpeakVerdict> {
  if (signal.aborted) return { v: 'no' }
  const members = store.responderAgentsFor(conversationId)
  const conv = store.getConversationRaw(conversationId)
  let provider: ReturnType<typeof store.getProviderRaw>
  let model: string
  try {
    const resolved = store.resolveModelForAgent(store.getParentAgent())
    provider = resolved.provider
    model = resolved.model
  } catch (err: any) {
    return { v: 'error', reason: String(err?.message ?? err).slice(0, 120) }
  }

  const transcript = buildTranscript(conversationId, members)
  const persona = `${member.name}${member.tagline ? '（' + member.tagline + '）' : ''}`
  const prompt = `你是"群聊自动接话器"。判断成员「${persona}」对下面群聊的最新一条消息是否应该主动接话。

「${persona}」的角色设定：
${member.systemPrompt.slice(0, 500)}

群聊记录（旧→新，最后一行是最新消息）：
${transcript || '（空）'}

规则：
- 用户在找群里的人或打招呼（如"人呢""有人吗""在吗""你们"）时，被点名的或轮到你的角色就该回应——这类消息不该没人理
- 消息面向全体成员（如"你们在干什么""大家觉得呢"）时，每个成员都可以从自己的角色视角各答各的——这类问题本就期待多人回应
- 消息与你扮演的角色、专长相关，或需要你补充、回应、推进 → 接话
- 只有当内容与你明显无关、且别人已经把要说的说完了、或纯属自言自语时 → 忽略

只输出一个词：要接话 或 忽略`

  // 判定用极短输出。思考型模型（qwen3 等）若开着思考，短预算会导致正文为空——先尝试关思考。
  // 提供商不认该参数会报错，catch 里回退为"不关思考但给足预算"。
  let text = ''
  let finish = ''
  try {
    const r = await completeOnce({
      provider,
      model,
      messages: [{ role: 'user', content: prompt }],
      maxTokens: 24,
      extraBody: { chat_template_kwargs: { enable_thinking: false } },
      signal,
    })
    text = r.text
    finish = r.finishReason
  } catch {
    try {
      const r = await completeOnce({ provider, model, messages: [{ role: 'user', content: prompt }], maxTokens: 400, signal })
      text = r.text
      finish = r.finishReason
    } catch (err: any) {
      return { v: 'error', reason: String(err?.message ?? err).slice(0, 120) }
    }
  }
  try {
    store.recordUsage({
      conversationId,
      agentId: member.id,
      purpose: 'dispatch',
      provider: provider.name,
      model,
    })
  } catch {
    /* 计数失败不影响判定 */
  }
  // 空正文 + 长度截断 = 思考占满了预算，判定根本没发生——如实报失败，别伪装成"忽略"
  if (!text.trim() && finish === 'length') {
    return { v: 'error', reason: '判定输出被思考占满（正文为空），未能真正判断' }
  }
  return parseDecision(text) ? { v: 'yes' } : { v: 'no' }
}
