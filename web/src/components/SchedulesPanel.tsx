import { useCallback, useEffect, useRef, useState } from 'react'
import { api } from '../api.ts'
import { useStore } from '../store.ts'
import type { ScheduleDto } from '../../../shared/protocol.ts'

const fmtTime = (ts: number | null): string => {
  if (!ts) return '—'
  const d = new Date(ts)
  const p = (n: number) => String(n).padStart(2, '0')
  const now = new Date()
  const hm = `${p(d.getHours())}:${p(d.getMinutes())}`
  if (d.toDateString() === now.toDateString()) return `今天 ${hm}`
  if (new Date(now.getTime() + 86_400_000).toDateString() === d.toDateString()) return `明天 ${hm}`
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${hm}`
}

const statusOf = (s: ScheduleDto): { label: string; cls: string } =>
  s.enabled
    ? { label: '进行中', cls: 'bg-emerald-500/10 text-[var(--ok-tx)]' }
    : s.specType === 'once' && s.runCount > 0
      ? { label: '已完成', cls: 'bg-[var(--hover2)] text-[var(--tx-mute)]' }
      : { label: '已停用', cls: 'bg-[var(--hover2)] text-[var(--tx-mute)]' }

/** 会话右上角定时任务入口：与后台任务同模式——有任务才显示，点开查看/管理本会话的定时任务 */
export default function SchedulesPanel({ conversationId }: { conversationId: string }) {
  const setView = useStore((s) => s.setView)
  const [list, setList] = useState<ScheduleDto[]>([])
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)

  const load = useCallback(async () => {
    try {
      const all = await api.schedules.list()
      setList(all.filter((s) => s.conversationId === conversationId))
    } catch {
      /* 静默：入口面板拉取失败不打扰 */
    }
  }, [conversationId])
  useEffect(() => {
    void load()
  }, [load])
  useEffect(() => {
    if (open) void load()
  }, [open, load])

  useEffect(() => {
    if (!open) return
    const onDoc = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', onDoc)
    return () => document.removeEventListener('mousedown', onDoc)
  }, [open])

  const act = async (fn: () => Promise<unknown>) => {
    await fn()
    void load()
  }
  const toggle = (s: ScheduleDto) => act(() => api.schedules.setEnabled(s.id, !s.enabled))
  const del = (s: ScheduleDto) => act(() => api.schedules.del(s.id))

  const active = list.filter((s) => s.enabled).length
  if (!list.length) return null

  const sorted = [...list].sort((a, b) => Number(b.enabled) - Number(a.enabled) || (b.nextRun ?? 0) - (a.nextRun ?? 0))

  return (
    <div ref={rootRef} className="relative">
      <button
        onClick={() => setOpen((v) => !v)}
        title="定时任务"
        className={`flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs ${
          active > 0
            ? 'border-emerald-500/50 bg-emerald-500/10 text-[var(--ok-tx)]'
            : 'border-[var(--line)] text-[var(--tx-dim)] hover:bg-[var(--hover)]'
        }`}
      >
        ⏰ 定时
        {active > 0 && <span className="font-medium">{active}</span>}
      </button>
      {open && (
        <div className="absolute right-0 top-full z-30 mt-2 max-h-[62vh] w-96 overflow-y-auto rounded-xl border border-[var(--line)] bg-[var(--bg-card)] p-2 shadow-2xl">
          <div className="flex items-center px-2 py-1 text-[10px] text-[var(--tx-mute)]">
            本会话定时任务（{list.length}）
            <button onClick={() => { setOpen(false); setView('schedules') }} className="ml-auto text-indigo-400 hover:underline">
              全部管理 →
            </button>
          </div>
          {sorted.map((s) => {
            const st = statusOf(s)
            return (
              <div key={s.id} className={`mb-1.5 rounded-lg border border-[var(--line-soft)] bg-[var(--sunk)] p-2 text-xs last:mb-0 ${s.enabled ? '' : 'opacity-60'}`}>
                <div className="flex items-start gap-2">
                  <span className="min-w-0 flex-1 break-words text-[var(--tx)]" title={s.content}>
                    {s.content.length > 120 ? s.content.slice(0, 120) + '…' : s.content}
                  </span>
                  <span className={`shrink-0 rounded-full px-1.5 py-0.5 text-[10px] ${st.cls}`}>{st.label}</span>
                </div>
                <div className="mt-1 space-y-0.5 text-[10px] text-[var(--tx-dim)]">
                  <div>
                    <span className="font-mono">{s.specType === 'cron' ? `周期 · ${s.spec}（北京时间）` : `一次性 · ${s.spec}`}</span>
                  </div>
                  <div>
                    {s.enabled ? <>下次触发：<span className="text-[var(--tx)]">{fmtTime(s.nextRun)}</span></> : <>最后触发：{fmtTime(s.lastRun)}</>}
                    {s.runCount > 0 && <span className="ml-2">已执行 {s.runCount} 次</span>}
                    {s.createdBy && <span className="ml-2">由 {s.createdBy} 创建</span>}
                  </div>
                </div>
                <div className="mt-1.5 flex gap-2">
                  <button onClick={() => toggle(s)} className="rounded border border-[var(--line)] px-2 py-0.5 text-[10px] text-[var(--tx-dim)] hover:bg-[var(--hover)] disabled:opacity-40" disabled={s.specType === 'once' && s.runCount > 0} title={s.specType === 'once' && s.runCount > 0 ? '一次性任务已执行，无法恢复' : undefined}>
                    {s.enabled ? '暂停' : '恢复'}
                  </button>
                  <button onClick={() => del(s)} className="rounded border border-red-500/30 px-2 py-0.5 text-[10px] text-red-400 hover:bg-red-500/10">
                    删除
                  </button>
                </div>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
