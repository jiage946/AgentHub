import { useState } from 'react'
import { useStore } from '../store.ts'
import { USER_MEMBER, type AgentDto, type ConversationDto } from '../../../shared/protocol.ts'
import NewGroupDialog from './NewGroupDialog.tsx'
import TipModal from './TipModal.tsx'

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

/** 会话绑定的工作区路径（主智能体 CLI 模式取会话覆盖；CLI 智能体取其配置）；非工作区会话返回 null */
function wsPathOf(c: ConversationDto, agents: AgentDto[]): string | null {
  // 会话自身设了 CLI 模式（单聊或工作群）→ 归入该目录
  if (c.cliKind) return c.cliWorkspace || '（未设置工作区）'
  if (c.kind !== 'dm') return null
  const bot = botOf(c)
  const a = bot ? agents.find((x) => x.id === bot.agentId) : undefined
  if (a?.backend === 'cli') return a.workspace || '（未设置工作区）'
  return null
}

export default function Sidebar() {
  const conversations = useStore((s) => s.conversations)
  const generatingConvs = useStore((s) => s.generatingConvs)
  const agents = useStore((s) => s.agents)
  const activeId = useStore((s) => s.activeId)
  const view = useStore((s) => s.view)
  const connected = useStore((s) => s.connected)
  const setView = useStore((s) => s.setView)
  const openConv = useStore((s) => s.openConv)
  const newDm = useStore((s) => s.newDm)
  const deleteConv = useStore((s) => s.deleteConv)
  const wsAliases = useStore((s) => s.wsAliases)
  const wsKnown = useStore((s) => s.wsKnown)
  const newDmInWorkspace = useStore((s) => s.newDmInWorkspace)
  const removeKnownWorkspace = useStore((s) => s.removeKnownWorkspace)
  const renameWorkspace = useStore((s) => s.renameWorkspace)
  const [wsMenu, setWsMenu] = useState<string | null>(null)
  const [showNewGroup, setShowNewGroup] = useState(false)
  const [showTip, setShowTip] = useState(false)
  const [collapsed, setCollapsed] = useState<{ chat: boolean; ws: boolean; groups: Record<string, boolean> }>({ chat: false, ws: false, groups: {} })

  // 工作区会话按目录路径分组；普通聊天为其余会话
  const wsGroups = new Map<string, ConversationDto[]>()
  const chatConvs: ConversationDto[] = []
  for (const c of conversations) {
    const path = wsPathOf(c, agents)
    if (path === null) chatConvs.push(c)
    else {
      const list = wsGroups.get(path) ?? []
      list.push(c)
      wsGroups.set(path, list)
    }
  }
  // 常驻目录：会话删完后仍保留（空分组），可在该目录再开新会话
  for (const p of wsKnown) if (!wsGroups.has(p)) wsGroups.set(p, [])
  const wsConvs = [...wsGroups.values()].flat()
  const sortedGroupPaths = [...wsGroups.keys()].sort((a, b) => a.localeCompare(b, 'zh-CN'))
  const baseName = (p: string) => p.replace(/\/+$/, '').split('/').pop() || p

  const row = (c: ConversationDto, inGroup = false) => {
    const bot = botOf(c)
    const active = c.id === activeId && view === 'chat'
    const busy = !!generatingConvs[c.id]
    return (
      <div
        key={c.id}
        onClick={() => {
          setView('chat')
          void openConv(c.id)
          // 窄屏（手机）：选完会话自动收起侧栏，把屏幕还给聊天
          if (window.innerWidth < 768) useStore.getState().toggleSidebar()
        }}
        className={`group mb-0.5 flex cursor-pointer items-center gap-2 rounded-lg py-2 pr-2.5 ${inGroup ? 'pl-5' : 'pl-2.5'} ${
          active ? 'bg-[var(--hover2)]' : 'hover:bg-[var(--hover)]'
        }`}
      >
        <span className="flex h-8 w-8 shrink-0 select-none items-center justify-center rounded-full bg-[var(--hover2)] text-base">
          {c.kind === 'group' ? '👥' : (bot?.avatar ?? '🤖')}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5 truncate font-medium">
            {c.title ?? '对话'}
            {busy && (
              <span className="flex shrink-0 items-center gap-1 text-[10px] font-normal text-red-400" title="该会话正在对话中（有智能体在生成）">
                <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-red-400" />
                对话中
              </span>
            )}
          </div>
          <div className="truncate text-xs text-[var(--tx-mute)]">
            {c.lastMessagePreview ?? '（无消息）'}
            {c.lastMessageAt ? ` · ${timeAgo(c.lastMessageAt)}` : ''}
          </div>
        </div>
        <button
          title="删除会话"
          onClick={(e) => {
            e.stopPropagation()
            if (window.confirm('删除该会话及其全部消息？此操作不可恢复。')) void deleteConv(c.id)
          }}
          className="text-[var(--tx-mute)] hover:text-[var(--danger-tx)]"
        >
          ✕
        </button>
      </div>
    )
  }

  const sectionHeader = (key: 'chat' | 'ws', icon: string, label: string, count: number) => (
    <button
      onClick={() => setCollapsed((c0) => ({ ...c0, [key]: !c0[key] }))}
      className="mb-0.5 flex w-full select-none items-center gap-1.5 rounded-md px-2 py-1.5 text-[11px] font-medium uppercase tracking-wider text-[var(--tx-mute)] hover:bg-[var(--hover)] hover:text-[var(--tx-dim)]"
    >
      <span className={`inline-block transition-transform ${collapsed[key] ? '-rotate-90' : ''}`}>▾</span>
      <span>{icon} {label}</span>
      <span className="ml-auto text-[var(--tx-faint)]">{count}</span>
    </button>
  )

  return (
    <aside className="flex w-60 shrink-0 flex-col border-r border-[var(--line-soft)] bg-[var(--bg-side)]">
      <div className="flex items-center gap-2 px-4 py-4">
        <span className="select-none text-xl">🤖</span>
        <span className="text-base font-semibold tracking-wide">Agent Hub</span>
        <button
          onClick={() => useStore.getState().toggleSidebar()}
          title="收起侧栏"
          className="ml-1 flex h-6 w-6 items-center justify-center rounded-md text-[var(--tx-mute)] hover:bg-[var(--hover)] hover:text-[var(--tx)]"
        >
          ⟨
        </button>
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
          className="mt-1.5 w-full rounded-lg border border-[var(--line)] px-3 py-2 text-left text-[var(--tx)] transition-colors hover:bg-[var(--hover)]"
        >
          👥 新建群聊
        </button>
      </div>

      <div className="mt-1 flex-1 overflow-y-auto px-2 pb-2">
        {wsGroups.size > 0 && (
          <div className="mb-2">
            {sectionHeader('ws', '⌨️', '工作区', wsConvs.length)}
            {!collapsed.ws &&
              sortedGroupPaths.map((path) => {
                const list = wsGroups.get(path) ?? []
                const fold = !!collapsed.groups[path]
                return (
                  <div key={path} className="relative mb-1">
                    <div
                      title={path}
                      className="mb-0.5 flex w-full select-none items-center gap-1.5 rounded-md px-3 py-1 text-[11px] text-[var(--tx-mute)] hover:bg-[var(--hover)] hover:text-[var(--tx-dim)]"
                    >
                      <button onClick={() => setCollapsed((c0) => ({ ...c0, groups: { ...c0.groups, [path]: !c0.groups[path] } }))} className="flex min-w-0 flex-1 items-center gap-1.5 text-left">
                        <span className={`inline-block text-[9px] transition-transform ${fold ? '-rotate-90' : ''}`}>▾</span>
                        <span className="truncate font-mono">📁 {wsAliases[path] || baseName(path)}</span>
                      </button>
                      <button
                        onClick={(e) => {
                          e.stopPropagation()
                          setWsMenu(wsMenu === path ? null : path)
                        }}
                        title="工作区操作"
                        className="shrink-0 rounded px-1.5 py-0.5 text-[var(--tx-mute)] hover:bg-[var(--hover2)] hover:text-[var(--tx)]"
                      >
                        ⋯
                      </button>
                    </div>
                    {wsMenu === path && (
                      <div className="absolute right-2 top-7 z-30 w-44 overflow-hidden rounded-lg border border-[var(--line)] bg-[var(--bg-pop)] py-1 text-xs shadow-2xl" onMouseLeave={() => setWsMenu(null)}>
                        <button
                          onClick={() => {
                            setWsMenu(null)
                            void newDmInWorkspace(path)
                          }}
                          className="block w-full px-3 py-1.5 text-left text-[var(--accent-tx)] hover:bg-[var(--hover)]"
                        >
                          ＋ 在此工作区新建对话
                        </button>
                        <button
                          onClick={() => {
                            setWsMenu(null)
                            const v = window.prompt(`为 ${path} 设置显示名（留空恢复目录名）：`, wsAliases[path] || '')
                            if (v !== null) void renameWorkspace(path, v.trim())
                          }}
                          className="block w-full px-3 py-1.5 text-left text-[var(--tx)] hover:bg-[var(--hover)]"
                        >
                          ✏️ 重命名工作区
                        </button>
                        {list.length > 0 ? (
                          <button
                            onClick={() => {
                              setWsMenu(null)
                              if (window.confirm(`删除「${wsAliases[path] || baseName(path)}」分组下的 ${list.length} 个会话？\n（仅删除会话记录，磁盘上的文件不会被删除）`)) {
                                for (const c of list) void deleteConv(c.id)
                              }
                            }}
                            className="block w-full px-3 py-1.5 text-left text-[var(--danger-tx)] hover:bg-[var(--hover)]"
                          >
                            🗑 删除该工作区的会话
                          </button>
                        ) : (
                          <button
                            onClick={() => {
                              setWsMenu(null)
                              if (window.confirm(`从侧栏移除「${wsAliases[path] || baseName(path)}」？\n（只移除目录记录，磁盘文件不动；之后有会话使用它会重新出现）`)) void removeKnownWorkspace(path)
                            }}
                            className="block w-full px-3 py-1.5 text-left text-[var(--danger-tx)] hover:bg-[var(--hover)]"
                          >
                            ➖ 从侧栏移除
                          </button>
                        )}
                      </div>
                    )}
                    {!fold &&
                      (list.length > 0 ? (
                        list.map((c) => row(c, true))
                      ) : (
                        <div className="py-1 pl-6 pr-2 text-[11px] text-[var(--tx-faint)]">无会话 · 点 ⋯ 可在此新建</div>
                      ))}
                  </div>
                )
              })}
          </div>
        )}
        <div>
          {conversations.length > 0 && wsGroups.size > 0 && sectionHeader('chat', '💬', '普通聊天', chatConvs.length)}
          {!collapsed.chat && chatConvs.map((c) => row(c))}
          {conversations.length === 0 && (
            <div className="px-3 py-6 text-center text-xs text-[var(--tx-faint)]">还没有会话，点上方「新建对话」开始</div>
          )}
        </div>
      </div>

      <div className="border-t border-[var(--line-soft)] p-2">
        <button
          onClick={() => setView('schedules')}
          className={`mb-1 w-full rounded-lg px-3 py-2 text-left ${
            view === 'schedules' ? 'bg-[var(--hover2)]' : 'hover:bg-[var(--hover)]'
          }`}
        >
          ⏰ 定时任务
        </button>
        <button
          onClick={() => setView('agents')}
          className={`mb-1 w-full rounded-lg px-3 py-2 text-left ${
            view === 'agents' ? 'bg-[var(--hover2)]' : 'hover:bg-[var(--hover)]'
          }`}
        >
          🧩 智能体
        </button>
        <button
          onClick={() => setView('settings')}
          className={`mb-1 w-full rounded-lg px-3 py-2 text-left ${
            view === 'settings' ? 'bg-[var(--hover2)]' : 'hover:bg-[var(--hover)]'
          }`}
        >
          ⚙️ 设置
        </button>
        <button onClick={() => setShowTip(true)} className="w-full rounded-lg px-3 py-2 text-left hover:bg-[var(--hover)]">
          ☕ 打赏
        </button>
      </div>
      {showNewGroup && <NewGroupDialog onClose={() => setShowNewGroup(false)} />}
      {showTip && <TipModal onClose={() => setShowTip(false)} />}
    </aside>
  )
}
