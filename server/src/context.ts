import { getAgentRaw, getConversationRaw, historyForContext, responderAgentsFor, type AgentRaw } from './store.ts'
import type { ChatMessage } from './llm.ts'
import { jsonParse, USER_MEMBER } from './utils.ts'
import type { Row } from './db.ts'

// M1 简单预算：按字符数截断（估算），始终保留最近一条消息
const CHAR_BUDGET = 60_000

export function composeSystemPrompt(
  agent: AgentRaw,
  group: { title: string; members: { name: string; tagline: string }[] } | null,
): string {
  const today = new Date().toLocaleDateString('zh-CN', { year: 'numeric', month: 'long', day: 'numeric', weekday: 'long' })
  let p = agent.systemPrompt || '你是一个乐于助人的 AI 助手。'
  if (group) {
    const roster = group.members
      .map((m) => (m.name === agent.name ? `- ${m.name}（这是你自己）${m.tagline ? '：' + m.tagline : ''}` : `- ${m.name}${m.tagline ? '：' + m.tagline : ''}`))
      .join('\n')
    p += `\n\n【群聊环境】你正在群聊「${group.title}」中，其他成员：用户（与你对话的真人）。\n成员名单：\n${roster}\n规则：\n- 群消息中【名字】开头的内容是其他智能体的发言，普通内容默认是用户说的\n- 只以「${agent.name}」的身份发言，绝不代替其他成员或用户说话\n- 群聊风格：简洁直接，控制在必要长度内，不要复述别人的话`
  }
  p += `\n\n（今天的日期是 ${today}。）`
  return p
}

export function buildChatMessages(agent: AgentRaw, conversationId: string): ChatMessage[] {
  const conv = getConversationRaw(conversationId)
  const isGroup = String(conv.kind) === 'group'
  const group = isGroup
    ? {
        title: String(conv.title ?? '群聊'),
        members: responderAgentsFor(conversationId).map((a) => ({ name: a.name, tagline: a.tagline })),
      }
    : null
  const rows = historyForContext(conversationId)

  const history: ChatMessage[] = []
  let total = 0
  for (let i = rows.length - 1; i >= 0; i--) {
    const r: Row = rows[i]
    const meta = jsonParse<{ error?: string } | null>(r.meta, null)
    if (meta?.error) continue // 生成失败的消息不进入上下文
    let content = String(r.content ?? '')
    if (!content.trim()) continue
    const senderType = String(r.sender_type)
    if (senderType === 'user') {
      history.unshift({ role: 'user', content })
    } else if (senderType === 'agent') {
      const senderId = String(r.sender_agent_id ?? '')
      if (senderId !== agent.id && isGroup) {
        let name = '某成员'
        try {
          name = getAgentRaw(senderId).name
        } catch {
          /* ignore */
        }
        content = `【${name}】\n${content}`
      }
      history.unshift({ role: 'assistant', content })
    } else {
      continue // 系统行不进模型
    }
    total += content.length
    if (total > CHAR_BUDGET) break // 最近的已保留，更旧的丢弃
  }

  return [{ role: 'system', content: composeSystemPrompt(agent, group) }, ...history]
}
