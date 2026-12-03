import { useEffect, useRef, useState } from 'react'
import { api } from '../api.ts'
import { useStore } from '../store.ts'

interface LaneRow {
  id: string
  title: string | null
  agentId: string
  agentName: string
  avatar: string
  lastAt: number
  lastPreview: string
  skillIds: string[]
}

const timeAgo = (ts: number) => {
  const s = Math.max(1, Math.floor((Date.now() - ts) / 1000))
  if (s < 60) return `${s}秒前`
  if (s < 3600) return `${Math.floor(s / 60)}分钟前`
  if (s < 86400) return `${Math.floor(s / 3600)}小时前`
  return `${Math.floor(s / 86400)}天前`
}

/** 主智能体单聊右上角「任务协作」：列出主智能体派给各成员的任务线，点击进入任务线全程 */
export default function LanePanel({ conversationId }: { conversationId: string }) {
  const [open, setOpen] = useState(false)
  const [lanes, setLanes] = useState<LaneRow[] | null>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  const openConv = useStore((s) => s.openConv)
  const setView = useStore((s) => s.setView)
  const busy = useStore((s) => s.generatingConvs)
  const skills = useStore((s) => s.skills)

  const load = () => {
    void api.conversations
      .lanes(conversationId)
      .then(setLanes)
      .catch(() => setLanes(null))
  }

  useEffect(() => {
    setLanes(null)
    setOpen(false)
  }, [conversationId])

  useEffect(() => {
    if (!open) return
    load()
    const onDoc = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', onDoc)
    return () => document.removeEventListener('mousedown', onDoc)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  // 面板未打开时不轮询；打开时任何任务线在生成也保持列表可见即可（点击刷新）
  if (!lanes || lanes.length === 0) return null
  const runningCount = lanes.filter((l) => busy[l.id]).length

  return (
    <div ref={rootRef} className="relative">
      <button
        onClick={() => setOpen((v) => !v)}
        title="任务协作：主智能体派给成员的任务线"
        className={`flex items-center gap-1 rounded-lg px-2 py-1 text-xs transition ${runningCount > 0 ? 'bg-indigo-500/15 text-[var(--accent-tx)]' : 'text-[var(--tx-dim)] hover:bg-[var(--hover)]'}`}
      >
        🤝 <span className={runningCount > 0 ? 'animate-pulse' : ''}>任务 {lanes.length}</span>
      </button>
      {open && (
        <div className="absolute right-0 top-full z-40 mt-1.5 max-h-[70vh] w-80 overflow-y-auto rounded-xl border border-[var(--line)] bg-[var(--bg-pop)] py-1 shadow-2xl">
          <div className="flex items-center px-3 py-1.5 text-[10px] uppercase tracking-wider text-[var(--tx-mute)]">
            任务协作（主智能体的派活线）
            <button onClick={load} className="ml-auto normal-case tracking-normal hover:text-[var(--tx)]">↻</button>
          </div>
          {lanes.map((l) => {
            const skillNames = l.skillIds.map((id) => skills.find((s) => s.id === id)?.name).filter(Boolean)
            return (
              <button
                key={l.id}
                onClick={() => {
                  setOpen(false)
                  setView('chat')
                  void openConv(l.id)
                }}
                className="block w-full px-3 py-2 text-left hover:bg-[var(--hover)]"
              >
                <div className="flex items-center gap-2">
                  <span className="select-none text-base">{l.avatar}</span>
                  <span className="truncate text-xs font-medium text-[var(--tx)]">{l.agentName}</span>
                  {busy[l.id] && <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-red-400" title="任务进行中" />}
                  <span className="ml-auto shrink-0 text-[10px] text-[var(--tx-faint)]">{timeAgo(l.lastAt)}</span>
                </div>
                <div className="mt-0.5 line-clamp-2 pl-7 text-[11px] leading-snug text-[var(--tx-dim)]">{l.lastPreview}</div>
                {skillNames.length > 0 && (
                  <div className="mt-0.5 pl-7 text-[10px] text-[var(--tx-faint)]">🧩 {skillNames.join(' · ')}</div>
                )}
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
}
