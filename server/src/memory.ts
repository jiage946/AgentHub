/**
 * 滚动上下文压缩（compaction）：
 * 会话历史变长时，把"最近窗口之外"的旧消息折叠进一段摘要（前情提要），
 * 之后上下文 = 系统提示 + 【前情提要】 + 最近窗口（逐字）。
 * 阈值按提供商配置（ctx_threshold，字符）；0 = 关闭。压缩在回合结束后异步进行，不阻塞回复。
 */
import * as store from './store.ts'
import { completeOnce } from './llm.ts'
import { jsonParse } from './utils.ts'
import { db } from './db.ts'
import type { Row } from './db.ts'

const KEEP_WINDOW = 12 // 最近这么多条消息永远逐字保留
const MIN_FOLD = 3 // 至少凑够这么多条再压缩，避免频繁小调用
const MAX_SUMMARY_CHARS = 700

const busy = new Set<string>()

/**
 * 该提供商+模型的上下文预算与折叠阈值。
 * token≈字符按 1:1 粗算（中文实际更保守），用于本地单用户场景足够安全。
 * 未知窗口时退回旧的 6 万字符预算、不压缩。
 */
export function contextBudgetFor(
  provider: { ctxPercent?: number; modelCtx?: Record<string, number> },
  _model: string,
): { budget: number; threshold: number } {
  const ctx = Number(provider?.modelCtx?.[_model] ?? 0)
  const pct = Number(provider?.ctxPercent ?? 0)
  if (!ctx) return { budget: 60_000, threshold: 0 }
  const budget = Math.min(Math.floor(ctx * 0.8), 900_000)
  const threshold = pct > 0 ? Math.max(300, Math.floor((ctx * pct) / 100)) : 0
  return { budget, threshold }
}

/** CLI 会话的主动压缩：全量收进摘要 → 清掉 CLI 会话 id → 下一轮以「全新 CLI 会话 + 前情提要」接力（平台消息历史不动） */
export async function compressAndRotateCli(conversationId: string): Promise<boolean> {
  await maybeCompress(conversationId, true)
  let conv: any
  try {
    conv = store.getConversationRaw(conversationId)
  } catch {
    return false
  }
  if (!String(conv.summary ?? '').trim()) return false // 摘要没写成，不动 CLI 会话
  db.prepare('DELETE FROM cli_sessions WHERE conversation_id = ?').run(conversationId)
  return true
}

export async function maybeCompress(conversationId: string, force = false): Promise<void> {
  if (busy.has(conversationId)) return
  let conv: Row
  try {
    conv = store.getConversationRaw(conversationId)
  } catch {
    return
  }
  let provider: ReturnType<typeof store.getProviderRaw>
  let model: string
  try {
    const resolved = store.resolveModelForAgent(store.getParentAgent())
    provider = resolved.provider
    model = resolved.model
  } catch {
    return
  }
  let { threshold } = contextBudgetFor(provider, model)
  if (!threshold) {
    if (!force) return // 未配置窗口或已关闭自动压缩
    threshold = 1 // 手动压缩：无视阈值，把可压缩部分全部收进摘要
  }

  // 可压缩消息：正文、非失败、系统事件行也带上（改名/进群等事实）；调试行（判定/错误）不带
  const rows = (store.allMessagesForMemory(conversationId) as Row[]).filter((r) => {
    const meta = jsonParse<{ error?: string } | null>(r.meta, null)
    const st = String(r.sender_type)
    if (meta?.error) return false
    if (st === 'system') {
      const m = jsonParse<{ event?: boolean } | null>(r.meta, null)
      return !!m?.event
    }
    return st === 'user' || st === 'agent'
  })
  const upto = Number(conv.summary_upto ?? 0)
  const oldSummary = conv.summary == null ? '' : String(conv.summary)

  // 待折叠 = 摘要水位之后、且不在最近窗口内
  const beyond = rows.filter((r) => Number(r.created_at) > upto)
  // 手动压缩：全部未折叠消息都收进摘要（保留最近 4 条供即时上下文）；自动压缩：留足最近窗口
  const toFold = force
    ? beyond.slice(0, Math.max(0, beyond.length - 1)) // 手动压缩：除最近 1 条外全部收进摘要
    : beyond.length > KEEP_WINDOW ? beyond.slice(0, beyond.length - KEEP_WINDOW) : []
  if (toFold.length === 0) return
  if (!force) {
    if (toFold.length < MIN_FOLD) return
    const foldLen = toFold.reduce((a, r) => a + String(r.content ?? '').length, 0)
    if (foldLen < threshold) return
  }

  const nameById = new Map<string, string>()
  const nameOf = (id: string) => {
    if (!nameById.has(id)) {
      try {
        nameById.set(id, store.getAgentRaw(id).name)
      } catch {
        nameById.set(id, '成员')
      }
    }
    return nameById.get(id)!
  }
  const transcript = toFold
    .map((r) => {
      const st = String(r.sender_type)
      const who = st === 'user' ? '用户' : st === 'agent' ? nameOf(String(r.sender_agent_id ?? '')) : '系统'
      const content = String(r.content ?? '').replace(/\s+/g, ' ').slice(0, 400)
      return `${who}：${content}`
    })
    .join('\n')
    .slice(0, 40_000)

  const isGroup = String(conv.kind) === 'group'
  const prompt = `你是会话记忆压缩器。把【旧摘要】与【新对话】合并成一份新摘要，供日后对话参考。
要求：
- 保留：话题与结论、约定/承诺、待办、用户明确要求记住的事实、成员各自说过的关键观点与关系
${isGroup ? '- 群聊请按成员归拢（谁说了什么），并保留重要群事件（改名/成员进出）\n' : ''}- 用简洁条目式中文，总量不超过 ${MAX_SUMMARY_CHARS} 字；不得编造，没有内容就输出"无"
- 只输出摘要正文

【旧摘要】
${oldSummary || '（无）'}

【需要压缩的对话（按时间顺序）】
${transcript}`

  busy.add(conversationId)
  try {
    const r = await completeOnce({
      provider,
      model,
      messages: [{ role: 'user', content: prompt }],
      maxTokens: 900,
      extraBody: { chat_template_kwargs: { enable_thinking: false } },
    })
    const text = String(r.text ?? '').trim()
    if (text && text !== '无' && r.finishReason !== 'length') {
      const upto2 = Number(toFold[toFold.length - 1].created_at)
      store.setConversationSummary(conversationId, text.slice(0, MAX_SUMMARY_CHARS + 200), upto2)
      store.recordUsage({ conversationId, agentId: null, purpose: 'summary', provider: provider.name, model })
    }
  } catch {
    /* 压缩失败无所谓：下次再试，上下文只是长一点，不影响正确性 */
  } finally {
    busy.delete(conversationId)
  }
}
