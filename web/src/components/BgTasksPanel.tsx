import { useEffect, useRef, useState } from 'react'
import { useStore } from '../store.ts'
import type { BgTaskDto } from '../../../shared/protocol.ts'

const ICON: Record<BgTaskDto['state'], string> = { running: '🔄', done: '✅', failed: '❌', killed: '⏰' }

function elapsed(t: BgTaskDto, now: number): string {
  const secs = Math.max(0, Math.round(((t.endedAt ?? now) - t.startedAt) / 1000))
  if (secs < 60) return `${secs}s`
  const m = Math.floor(secs / 60)
  if (m < 60) return `${m}m${secs % 60}s`
  return `${Math.floor(m / 60)}h${m % 60}m`
}

export default function BgTasksPanel({ conversationId }: { conversationId: string }) {
  const bgTasks = useStore((s) => s.bgTasks)
  const refreshBgTasks = useStore((s) => s.refreshBgTasks)
  const dismissBgTask = useStore((s) => s.dismissBgTask)
  const [open, setOpen] = useState(false)
  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  const [now, setNow] = useState(Date.now())
  const rootRef = useRef<HTMLDivElement>(null)

  const mine = Object.values(bgTasks)
    .filter((t) => t.conversationId === conversationId)
    .sort((a, b) => b.startedAt - a.startedAt)
  const running = mine.filter((t) => t.state === 'running').length

  useEffect(() => {
    void refreshBgTasks(conversationId)
  }, [conversationId, refreshBgTasks])

  useEffect(() => {
    if (!open && running === 0) return
    const iv = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(iv)
  }, [open, running])

  useEffect(() => {
    if (!open) return
    const onDoc = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', onDoc)
    return () => document.removeEventListener('mousedown', onDoc)
  }, [open])

  if (!mine.length) return null

  return (
    <div ref={rootRef} className="relative">
      <button
        onClick={() => setOpen((v) => !v)}
        title="后台任务"
        className={`flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs ${
          running > 0
            ? 'border-emerald-500/50 bg-emerald-500/10 text-[var(--ok-tx)]'
            : 'border-[var(--line)] text-[var(--tx-dim)] hover:bg-[var(--hover)]'
        }`}
      >
        🛰️ 后台
        {running > 0 && <span className="flex items-center gap-1 font-medium">{running}<span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-400" /></span>}
      </button>
      {open && (
        <div className="absolute right-0 top-full z-30 mt-2 max-h-[62vh] w-96 overflow-y-auto rounded-xl border border-[var(--line)] bg-[var(--bg-card)] p-2 shadow-2xl">
          <div className="flex items-center px-2 py-1 text-[10px] text-[var(--tx-mute)]">
            后台任务（{mine.length}）
            <span className="ml-auto">服务重启后清空</span>
          </div>
          {mine.map((t) => (
            <div key={t.id} className="mb-1.5 rounded-lg border border-[var(--line-soft)] bg-[var(--sunk)] p-2 text-xs last:mb-0">
              <div className="flex items-center gap-2">
                <span className={t.state === 'running' ? 'animate-pulse' : ''}>{ICON[t.state]}</span>
                <span className="min-w-0 flex-1 truncate font-medium text-[var(--tx)]" title={t.label}>
                  {t.label}
                </span>
                <span className="shrink-0 font-mono text-[10px] text-[var(--tx-mute)]">{elapsed(t, now)}</span>
                {t.state !== 'running' && (
                  <button onClick={() => dismissBgTask(t.id)} title="从列表清除" className="shrink-0 text-[var(--tx-faint)] hover:text-[var(--tx)]">
                    ✕
                  </button>
                )}
              </div>
              <div className="mt-1 truncate font-mono text-[10px] text-[var(--tx-faint)]" title={t.command}>
                {t.command}
              </div>
              {t.tail && (
                <button
                  onClick={() =>
                    setExpanded((s) => {
                      const n = new Set(s)
                      if (n.has(t.id)) n.delete(t.id)
                      else n.add(t.id)
                      return n
                    })
                  }
                  className="mt-1 text-[10px] text-[var(--tx-mute)] hover:text-[var(--tx)]"
                >
                  {expanded.has(t.id) ? '▾ 收起输出' : '▸ 查看输出'}
                </button>
              )}
              {expanded.has(t.id) && t.tail && (
                <pre className="mt-1 max-h-40 overflow-y-auto whitespace-pre-wrap rounded bg-[var(--overlay)] p-1.5 font-mono text-[10px] text-[var(--tx-dim)]">
                  {t.tail}
                </pre>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
