import fs from 'node:fs'
import path from 'node:path'
import { getAgentRaw, getConversationRaw, getGroupSettings, getSkillByName, historyForContext, injectedSkillText, responderAgentsFor, resolveModelForAgent, type AgentRaw } from './store.ts'
import { contextBudgetFor } from './memory.ts'
import type { ChatContentPart, ChatMessage } from './llm.ts'
import { jsonParse, USER_MEMBER } from './utils.ts'
import { UPLOADS_DIR } from './config.ts'
import { ASK_PROTOCOL_NOTE } from './prompts.ts'
import type { Row } from './db.ts'

// M1 简单预算：按字符数截断（估算），始终保留最近一条消息。
// 若已知模型上下文窗口，预算随窗口放大（contextBudgetFor）。
const DEFAULT_CHAR_BUDGET = 60_000

const IMG_MD_RE = /!\[[^\]]*\]\((\/uploads\/[^\s)]+)\)/g
const IMG_MIME: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
}
const MAX_IMG_BYTES = 10 * 1024 * 1024

function fileToDataUrl(urlPath: string): string | null {
  try {
    const rel = decodeURIComponent(urlPath.replace(/^\/uploads\//, ''))
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null
    const full = path.join(UPLOADS_DIR, path.normalize(rel))
    if (!fs.existsSync(full) || !fs.statSync(full).isFile()) return null
    const mime = IMG_MIME[path.extname(full).toLowerCase()]
    if (!mime) return null
    if (fs.statSync(full).size > MAX_IMG_BYTES) return null
    return `data:${mime};base64,${fs.readFileSync(full).toString('base64')}`
  } catch {
    return null
  }
}

/** 把用户消息中的图片引用转成多模态内容；一张都没有（或都读不到）就原样返回文本 */
export function toMultimodal(content: string, enabled = true): string | ChatContentPart[] {
  if (!enabled || !content.includes('/uploads/')) return content
  const parts: ChatContentPart[] = []
  let last = 0
  let hadImage = false
  for (const m of content.matchAll(IMG_MD_RE)) {
    const dataUrl = fileToDataUrl(m[1])
    if (!dataUrl) continue
    hadImage = true
    const before = content.slice(last, m.index).trim()
    if (before) parts.push({ type: 'text', text: before })
    parts.push({ type: 'image_url', image_url: { url: dataUrl } })
    last = m.index + m[0].length
  }
  if (!hadImage) return content
  const tail = content.slice(last).trim()
  if (tail) parts.push({ type: 'text', text: tail })
  return parts
}

export function composeSystemPrompt(
  agent: AgentRaw,
  group: { title: string; mode?: 'mention' | 'auto'; members: { name: string; tagline: string; kind?: 'role' | 'tool' }[] } | null,
  workspace?: string | null,
  injectedSkills?: string,
): string {
  const today = new Date().toLocaleDateString('zh-CN', { year: 'numeric', month: 'long', day: 'numeric', weekday: 'long' })
  let p = agent.systemPrompt || '你是一个乐于助人的 AI 助手。'
  if (group) {
    const roster = group.members
      .map((m) => {
        const toolTag = m.kind === 'tool' ? ' 🛠工具型：平时保持安静，只有被 @ 时回应' : ''
        return m.name === agent.name
          ? `- ${m.name}（这是你自己）${m.tagline ? '：' + m.tagline : ''}${toolTag}`
          : `- ${m.name}${m.tagline ? '：' + m.tagline : ''}${toolTag}`
      })
      .join('\n')
    p += `\n\n【群聊环境】你正在群聊「${group.title}」中。成员名单：\n${roster}\n\n发言归属标记（务必分清）：\n- "（用户·真人）："开头 = 真人用户说的话，你的主要交流对象\n- "（成员·名字）："开头 = 那位群成员说的，不是你说的；可以回应或接话茬，但不要替他们说、不要声称是他们让你说的\n- 没有上述标记的 assistant 消息 = 你自己之前的发言\n- "（系统提示）："开头 = 群管理事件（成员进出、改名、改设置等）；有想法可以自然吐槽或回应，不必郑重其事\n规则：\n- 只以「${agent.name}」的身份发言，绝不代替其他成员或用户说话\n${group.mode === 'auto' ? '- 本群是「自动接话」模式：说话**不需要 @**——直接称呼对方名字即可（他每轮都会重新判断要不要接）；一条消息主要对一个成员说话，需要多人时依次带话\n' : '- 分派工作时一条消息至多 @ 一个人（下一个说话的人）；需要联系多人就让发现者依次带话（@B 说完再 @C），不要一条消息 @ 多人并行开工\n'}- 群聊风格：简洁直接，控制在必要长度内，不要复述别人的话`
  }
  if (injectedSkills) p += `\n\n${injectedSkills}`
  if (workspace) {
    p += `\n\n【群工作区】本群绑定了工作区目录 ${workspace}，你可以用只读工具查看它：ws_list（列目录）、ws_read（读文件）、ws_search（搜内容）。适合在别人干活后查看成果、给出点评。你不能写入；要改文件请交给主智能体或 CLI 成员。`
  }
  p += `\n\n【输出格式】回复超过两三行时必须分行组织（每要点一行、列表或空行分隔），不要输出文字墙。\n\n${ASK_PROTOCOL_NOTE}\n\n（今天的日期是 ${today}。）`
  return p
}

export function buildChatMessages(agent: AgentRaw, conversationId: string, withImages = false): ChatMessage[] {
  const conv = getConversationRaw(conversationId)
  const isGroup = String(conv.kind) === 'group'
  const group = isGroup
    ? {
        title: String(conv.title ?? '群聊'),
        mode: getGroupSettings(conversationId).mode as 'mention' | 'auto',
        members: responderAgentsFor(conversationId).map((a) => ({ name: a.name, tagline: a.tagline, kind: a.kind })),
      }
    : null
  const rows0 = historyForContext(conversationId, 500)
  // 发送预算随模型窗口放大（未知窗口→旧默认）
  let charBudget = DEFAULT_CHAR_BUDGET
  try {
    const resolved = resolveModelForAgent(agent)
    const b = contextBudgetFor(resolved.provider, resolved.model)
    if (b.budget > charBudget) charBudget = b.budget
  } catch {
    /* 未配置模型时用默认 */
  }
  const rows = rows0
  // 滚动摘要：已折叠进"前情提要"的消息不再逐字携带
  const upto = Number((conv as any).summary_upto ?? 0)
  const oldSummary = (conv as any).summary == null ? '' : String((conv as any).summary)

  const history: ChatMessage[] = []
  let total = 0
  for (let i = rows.length - 1; i >= 0; i--) {
    const r: Row = rows[i]
    if (upto && Number(r.created_at) <= upto) break // 更早的都在摘要里了
    const meta = jsonParse<{ error?: string; skill?: string } | null>(r.meta, null)
    if (meta?.error) continue // 生成失败的消息不进入上下文
    let content = String(r.content ?? '')
    if (!content.trim()) continue
    const senderType = String(r.sender_type)
    if (senderType === 'user') {
      // 技能：把技能指令作为 system 注记紧跟该用户消息（历史每轮都带上，保证延续；支持多个）
      const metaSkills = jsonParse<{ skill?: string; skills?: string[] } | null>(r.meta, null)
      const skillNames = Array.isArray(metaSkills?.skills) && metaSkills!.skills.length ? metaSkills!.skills : metaSkills?.skill ? [metaSkills.skill] : []
      const skillDtos = skillNames.map((n) => getSkillByName(n)).filter((s): s is NonNullable<typeof s> => !!s)
      if (skillDtos.length) {
        history.unshift({ role: 'user', content: toMultimodal(content, withImages) })
        history.unshift({
          role: 'system',
          content: skillDtos.map((skill) => `【技能：${skill.emoji} ${skill.name}】请严格按以下技能说明处理紧随其后的这条用户消息：\n${skill.content}`).join('\n\n'),
        })
        total += content.length
        if (total > charBudget) break
        continue
      }
      const text = isGroup ? `（用户·真人）：${content}` : content
      history.unshift({ role: 'user', content: toMultimodal(text, withImages) })
    } else if (senderType === 'agent') {
      const senderId = String(r.sender_agent_id ?? '')
      if (senderId === agent.id || !isGroup) {
        // 仅"我自己的历史发言"使用 assistant —— 协议里 assistant 的语义就是"你"
        history.unshift({ role: 'assistant', content })
      } else {
        // 其他成员的话绝不能用 assistant 角色（会被当成模型自己说的）——
        // 放进 user 并带显式来源标注，角色=是不是我，前缀=具体谁
        let name = '某成员'
        try {
          name = getAgentRaw(senderId).name
        } catch {
          /* ignore */
        }
        history.unshift({ role: 'user', content: `（成员·${name}）：${content}` })
      }
    } else {
      // 系统行：群事件与转交留痕进入上下文（成员能知情、可发表意见）；调试行（判定/错误）不进
      const sysMeta = meta as { event?: boolean; handoff?: unknown } | null
      if (sysMeta?.event || sysMeta?.handoff) {
        history.unshift({ role: 'user', content: `（系统提示）：${content}` })
      } else {
        continue
      }
    }
    total += content.length
    if (total > charBudget) break // 最近的已保留，更旧的丢弃
  }

  const wsArg = conv.cli_workspace == null ? null : String(conv.cli_workspace)
  const sys: ChatMessage[] = [{ role: 'system', content: composeSystemPrompt(agent, group, wsArg, injectedSkillText(conversationId)) }]
  if (oldSummary) sys.push({ role: 'system', content: `【前情提要：更早对话的摘要，当作已知背景，不要向用户复述它】\n${oldSummary}` })
  return [...sys, ...history]
}
