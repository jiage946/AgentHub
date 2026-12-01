import { useState } from 'react'
import { useStore } from '../store.ts'
import { USER_MEMBER, type AgentDto, type ConversationDto } from '../../../shared/protocol.ts'
import NewGroupDialog from './NewGroupDialog.tsx'

function timeAgo(ts?: number | null): string {
  if (!ts) return ''
  const diff = Date.now() - ts
  const m = Math.floor(diff / 60_000)
  if (m < 1) return '刚刚'
  if (m < 60) return `${m} 分钟前`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h} 小时前`
  const d = new Date(ts)
  return `${d.getMonth() + 1}-${d.getDate()}`
}

const botOf = (c: ConversationDto) => c.members.find((m) => m.agentId !== USER_MEMBER)

/** 会话是否属于「工作区」类：主智能体切了 CLI 模式，或对话对象是 CLI 智能体 */
function isWorkspaceConv(c: ConversationDto, agents: AgentDto[]): boolean {
  if (c.kind !== 'dm') return false
  if (c.cliKind) return true
  const bot = botOf(c)
  return !!bot && agents.find((a) => a.id === bot.agentId)?.backend === 'cli'
}

export default function Sidebar() {
  const conversations = useStore((s) => s.conversations)
  const agents = useStore((s) => s.agents)
  const appVersion = useStore((s) => s.appVersion)
  const activeId = useStore((s) => s.activeId)
  const view = useStore((s) => s.view)
  const connected = useStore((s) => s.connected)
  const setView = useStore((s) => s.setView)
  const openConv = useStore((s) => s.openConv)
  const newDm = useStore((s) => s.newDm)
  const deleteConv = useStore((s) => s.deleteConv)
  const [showNewGroup, setShowNewGroup] = useState(false)
  const [collapsed, setCollapsed] = useState<{ chat: boolean; ws: boolean }>({ chat: false, ws: false })

  const wsConvs = conversations.filter((c) => isWorkspaceConv(c, agents))
  const chatConvs = conversations.filter((c) => !isWorkspaceConv(c, agents))

  const row = (c: ConversationDto) => {
    const bot = botOf(c)
    const active = c.id === activeId && view === 'chat'
    const ws = isWorkspaceConv(c, agents)
    const wsName = (c.cliWorkspace ?? '').replace(/\/+$/, '').split('/').pop()
    return (
      <div
        key={c.id}
        onClick={() => {
          setView('chat')
          void openConv(c.id)
        }}
        className={`group mb-0.5 flex cursor-pointer items-center gap-2 rounded-lg px-2.5 py-2 ${
          active ? 'bg-white/10' : 'hover:bg-white/5'
        }`}
      >
        <span className="relative flex h-8 w-8 shrink-0 select-none items-center justify-center rounded-full bg-white/10 text-base">
          {c.kind === 'group' ? '👥' : (bot?.avatar ?? '🤖')}
          {ws && <span className="absolute -bottom-0.5 -right-0.5 text-[10px]">📁</span>}
        </span>
        <div className="min-w-0 flex-1">
          <div className="truncate font-medium">{c.title ?? '对话'}</div>
          <div className="truncate text-xs text-slate-500">
            {ws && wsName ? `📁 ${wsName}` : (c.lastMessagePreview ?? '（无消息）')}
            {c.lastMessageAt ? ` · ${timeAgo(c.lastMessageAt)}` : ''}
          </div>
        </div>
        <button
          title="删除会话"
          onClick={(e) => {
            e.stopPropagation()
            if (window.confirm('删除该会话及其全部消息？此操作不可恢复。')) void deleteConv(c.id)
          }}
          className="hidden text-slate-500 hover:text-red-400 group-hover:block"
        >
          ✕
        </button>
      </div>
    )
  }

  const sectionHeader = (key: 'chat' | 'ws', icon: string, label: string, count: number) => (
    <button
      onClick={() => setCollapsed((c0) => ({ ...c0, [key]: !c0[key] }))}
      className="mb-0.5 flex w-full select-none items-center gap-1.5 rounded-md px-2 py-1.5 text-[11px] font-medium uppercase tracking-wider text-slate-500 hover:bg-white/5 hover:text-slate-400"
    >
      <span className={`inline-block transition-transform ${collapsed[key] ? '-rotate-90' : ''}`}>▾</span>
      <span>{icon} {label}</span>
      <span className="ml-auto text-slate-600">{count}</span>
    </button>
  )

  return (
    <aside className="flex w-60 shrink-0 flex-col border-r border-white/5 bg-[#0e1218]">
      <div className="flex items-center gap-2 px-4 py-4">
        <span className="select-none text-xl">🤖</span>
        <span className="text-base font-semibold tracking-wide">Agent Hub</span>
        <span
          title={connected ? '已连接' : '未连接（正在重连…）'}
          className={`ml-auto h-2 w-2 rounded-full ${connected ? 'bg-emerald-400' : 'bg-red-400'}`}
        />
      </div>

      <div className="px-3 pb-2">
        <button
          onClick={() => void newDm()}
          className="w-full rounded-lg bg-indigo-600 px-3 py-2 text-left font-medium text-white transition-colors hover:bg-indigo-500"
        >
          ＋ 新建对话
        </button>
        <button
          onClick={() => setShowNewGroup(true)}
          className="mt-1.5 w-full rounded-lg border border-white/10 px-3 py-2 text-left text-slate-300 transition-colors hover:bg-white/5"
        >
          👥 新建群聊
        </button>
      </div>

      <div className="mt-1 flex-1 overflow-y-auto px-2 pb-2">
        {wsConvs.length > 0 && (
          <div className="mb-2">
            {sectionHeader('ws', '⌨️', '工作区', wsConvs.length)}
            {!collapsed.ws && wsConvs.map(row)}
          </div>
        )}
        <div>
          {conversations.length > 0 && wsConvs.length > 0 && sectionHeader('chat', '💬', '普通聊天', chatConvs.length)}
          {!collapsed.chat && chatConvs.map(row)}
          {conversations.length === 0 && (
            <div className="px-3 py-6 text-center text-xs text-slate-600">还没有会话，点上方「新建对话」开始</div>
          )}
        </div>
      </div>

      <div className="border-t border-white/5 p-2">
        <button
          onClick={() => setView('agents')}
          className={`mb-1 w-full rounded-lg px-3 py-2 text-left ${
            view === 'agents' ? 'bg-white/10' : 'hover:bg-white/5'
          }`}
        >
          🧩 智能体
        </button>
        <button
          onClick={() => setView('settings')}
          className={`w-full rounded-lg px-3 py-2 text-left ${
            view === 'settings' ? 'bg-white/10' : 'hover:bg-white/5'
          }`}
        >
          ⚙️ 设置
        </button>
        <div className="px-2 pt-2 text-[10px] text-slate-600">{appVersion ? `v${appVersion}` : 'Agent Hub'} · 本地单人版</div>
      </div>
      {showNewGroup && <NewGroupDialog onClose={() => setShowNewGroup(false)} />}
    </aside>
  )
}
