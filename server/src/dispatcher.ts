import * as store from './store.ts'
import { completeOnce } from './llm.ts'
import { jsonParse } from './utils.ts'
import type { Row } from './db.ts'
import type { AgentRaw } from './store.ts'

export interface DispatchResult {
  speakers: string[] // agentId 列表（已按群名单顺序过滤）
  reason: string
  failed?: string // 调度调用本身失败（与"判定无人接话"区分开）
}

interface ParseOutcome {
  ok: boolean
  speakers: string[]
  reason: string
  failed?: string
}

/** 宽容解析：JSON 优先；退而求其次直接扫描成员名字；"无/没有/none" 视为判定无人 */
function parseDecision(raw: string, members: AgentRaw[]): ParseOutcome {
  const cleaned = String(raw ?? '').replace(/```(?:json)?/g, '').trim()
  const emptyFail = (why: string): ParseOutcome => ({ ok: false, speakers: [], reason: '', failed: why })

  // 1) JSON
  const m = /\{[\s\S]*\}/.exec(cleaned)
  if (m) {
    const parsed = jsonParse<{ speakers?: unknown; reason?: unknown } | null>(m[0], null)
    if (parsed && Array.isArray(parsed.speakers)) {
      return {
        ok: true,
        speakers: resolveKeys(parsed.speakers.map((s) => String(s)), members),
        reason: String(parsed.reason ?? '').slice(0, 60),
      }
    }
  }

  // 2) 纯文本：出现成员名就算点名
  const hits = resolveKeys([cleaned], members)
  if (hits.length) return { ok: true, speakers: hits, reason: '' }

  // 3) 明确的"无"
  if (!cleaned || /^\s*(无|没有|没人|无人|不需要|不用|none|n\/?a|空)\s*[。.！!]*\s*$/.test(cleaned) || /无需回应|都不(需要|用)(回|接)/.test(cleaned)) {
    return { ok: true, speakers: [], reason: cleaned ? '模型判定无需回应' : '' }
  }

  if (!cleaned) return emptyFail('模型返回了空内容（可能被思考型模型占满输出预算）')
  return emptyFail('无法解析模型输出：' + cleaned.slice(0, 100))
}

/** 把 id/名字/包含名字的文本 解析为按名单顺序的 id 列表 */
function resolveKeys(keys: string[], members: AgentRaw[]): string[] {
  const chosen = new Set<string>()
  for (const m of members) {
    if (keys.some((k) => k === m.id || k === m.name || (m.name.length >= 2 && k.includes(m.name)))) {
      chosen.add(m.id)
    }
  }
  return members.filter((m) => chosen.has(m.id)).map((m) => m.id)
}

/**
 * 群自动模式调度器：读最近群消息，决定谁接话。
 * 第一次用结构化提示；输出为空/不可解析时，换"只输出名字或 无"的极简提示重试一次。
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

  const structuredPrompt = `你是群聊的调度器，只做决策，不聊天。

群名：「${String(conv.title ?? '群聊')}」
成员列表：
${members.map((m) => `- 名字=${m.name}${m.tagline ? '：' + m.tagline : ''}`).join('\n')}

最近对话（旧→新）：
${transcript || '（暂无消息）'}

任务：判断【最后一条消息】之后，哪些成员应该接话。
规则：
- 只要消息向群里提出了问题、请求或需要延续的协作，就应有相关成员回应；"用户的问题在问某个成员"时该成员必须被选中
- 只选职责明显相关的成员；确实无关或只是寒暄致谢才判为无人接话
- 最多 3 个

输出（不要思考过程，不要解释，第一行就给结果）：优先 JSON：{"speakers":["成员名字"],"reason":"30字内"}
输出 JSON 有困难就直接给成员名字（逗号分隔）；无需回应就给：无`

  const simplePrompt = `你是群聊的调度器。根据对话判断谁该接话，只输出成员名字（逗号分隔）；无需回应只输出：无
成员名字：${members.map((m) => m.name).join('、')}
对话：
${transcript || '（暂无消息）'}`

  let lastFail = ''
  for (const attempt of [0, 1] as const) {
    const prompt = attempt === 0 ? structuredPrompt : simplePrompt
    try {
      const r = await completeOnce({
        provider,
        model,
        messages: [{ role: 'user', content: prompt }],
        maxTokens: attempt === 0 ? 900 : 1200,
        signal,
      })
      store.recordUsage({
        conversationId,
        agentId: null,
        purpose: 'dispatch',
        provider: provider.name,
        model,
        ...r.usage,
      })
      if (signal.aborted) return { speakers: [], reason: '' }
      const parsed = parseDecision(r.text, members)
      if (parsed.ok) return { speakers: parsed.speakers, reason: parsed.reason }
      lastFail = parsed.failed ?? '无法解析'
      // 空输出或解析失败 → 换简单提示重试一次
    } catch (err: any) {
      lastFail = String(err?.message ?? err).slice(0, 160)
    }
    if (signal.aborted) return { speakers: [], reason: '' }
  }

  return { speakers: [], reason: '', failed: lastFail || '调度失败' }
}
