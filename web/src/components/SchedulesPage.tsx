import { useCallback, useEffect, useState } from 'react'
import { useStore } from '../store.ts'
import { api } from '../api.ts'
import type { ScheduleDto } from '../../../shared/protocol.ts'

const btnGhost = 'rounded-lg border border-[var(--line)] px-3 py-1.5 text-[var(--tx)] hover:bg-[var(--hover)]'

const fmtTime = (ts: number | null): string => {
  if (!ts) return '—'
  const d = new Date(ts)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

/** 相对时间简述（下次触发用）：今天/明天/其余给完整时间 */
const fmtNext = (ts: number | null): string => {
  if (!ts) return '—'
  const d = new Date(ts)
  const now = new Date()
  const p = (n: number) => String(n).padStart(2, '0')
  const sameDay = d.toDateString() === now.toDateString()
  const tomorrow = new Date(now.getTime() + 86_400_000).toDateString() === d.toDateString()
  const hm = `${p(d.getHours())}:${p(d.getMinutes())}`
  if (sameDay) return `今天 ${hm}`
  if (tomorrow) return `明天 ${hm}`
  return fmtTime(ts)
}

const specLabel = (s: ScheduleDto): string => (s.specType === 'cron' ? `周期 · ${s.spec}` : `一次性 · ${s.spec}`)

export default function SchedulesPage() {
  const setView = useStore((s) => s.setView)
  const openConv = useStore((s) => s.openConv)
  const conversations = useStore((s) => s.conversations)
  const [list, setList] = useState<ScheduleDto[] | null>(null)
  const [tab, setTab] = useState<'active' | 'history'>('active')
  const [err, setErr] = useState('')

  const load = useCallback(async () => {
    try {
      setErr('')
      setList(await api.schedules.list())
    } catch (e: any) {
      setErr(String(e?.message ?? e))
    }
  }, [])
  useEffect(() => {
    void load()
  }, [load])

  const convTitle = (id: string) => conversations.find((c) => c.id === id)?.title ?? '（会话已删除）'

  const act = async (fn: () => Promise<unknown>) => {
    await fn()
    void load()
  }
  const toggle = (s: ScheduleDto) => act(() => api.schedules.setEnabled(s.id, !s.enabled))
  const del = (s: ScheduleDto) => {
    if (!window.confirm('删除这个定时任务？其历史触发记录不受影响。')) return
    void act(() => api.schedules.del(s.id))
  }
  const jump = (s: ScheduleDto) => {
    void openConv(s.conversationId)
    setView('chat')
  }

  const items = (list ?? []).filter((s) => (tab === 'active' ? s.enabled : !s.enabled))

  const tabBtn = (key: 'active' | 'history', label: string, count: number) => (
    <button
      onClick={() => setTab(key)}
      className={`rounded-lg px-3 py-1.5 text-sm ${tab === key ? 'bg-[var(--hover2)] font-medium' : 'text-[var(--tx-dim)] hover:bg-[var(--hover)]'}`}
    >
      {label}
      {count > 0 && <span className="ml-1 text-xs text-[var(--tx-faint)]">{count}</span>}
    </button>
  )

  return (
    <div className="flex h-full min-w-0 flex-col">
      <div className="flex items-center gap-2 border-b border-[var(--line)] px-4 py-3">
        <h1 className="font-semibold">⏰ 定时任务</h1>
        <button onClick={() => void load()} className={`${btnGhost} ml-2 text-xs`}>
          刷新
        </button>
        <button onClick={() => setView('chat')} className={`${btnGhost} ml-auto text-xs`}>
          ← 返回聊天
        </button>
      </div>

      <div className="flex gap-1 px-4 pt-3">
        {tabBtn('active', '进行中', (list ?? []).filter((s) => s.enabled).length)}
        {tabBtn('history', '已完成 / 已停用', (list ?? []).filter((s) => !s.enabled).length)}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
        {err && <div className="mb-3 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-sm text-red-400">{err}</div>}
        {!list && !err && <div className="py-10 text-center text-sm text-[var(--tx-faint)]">加载中…</div>}
        {list && items.length === 0 && (
          <div className="py-14 text-center text-sm leading-7 text-[var(--tx-faint)]">
            {tab === 'active' ? (
              <>
                还没有进行中的定时任务。
                <br />
                在任意会话里说一句「20 分钟后提醒我喝水」「每天 9 点汇总昨日进展」，
                <br />
                智能体会创建平台定时任务，到点自动注入会话处理。
              </>
            ) : (
              '已完成的一次性任务和手动停用的任务会出现在这里。'
            )}
          </div>
        )}
        <div className="space-y-3">
          {items.map((s) => (
            <div key={s.id} className="rounded-xl border border-[var(--line)] bg-[var(--bg-pop)] p-3.5">
              <div className="mb-1.5 flex items-start gap-2">
                <div className={`min-w-0 flex-1 text-sm leading-6 ${s.enabled ? '' : 'text-[var(--tx-dim)]'}`}>
                  {s.content.length > 160 ? s.content.slice(0, 160) + '…' : s.content}
                </div>
                <span
                  className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] ${
                    s.enabled ? 'bg-emerald-500/10 text-[var(--ok-tx)]' : 'bg-[var(--hover2)] text-[var(--tx-mute)]'
                  }`}
                >
                  {s.enabled ? '进行中' : s.specType === 'once' && s.runCount > 0 ? '已完成' : '已停用'}
                </span>
              </div>
              <div className="mb-2 space-y-0.5 text-xs text-[var(--tx-dim)]">
                <div>
                  <span className="font-mono text-[var(--tx-mute)]">{specLabel(s)}</span>
                  {s.specType === 'cron' ? '（北京时间）' : ''}
                </div>
                <div>
                  {s.enabled ? (
                    <>
                      下次触发：<span className="text-[var(--tx)]">{fmtNext(s.nextRun)}</span>
                      <span className="ml-2 text-[var(--tx-faint)]">{fmtTime(s.nextRun)}</span>
                    </>
                  ) : (
                    <>最后触发：{fmtTime(s.lastRun)}</>
                  )}
                  {s.runCount > 0 && <span className="ml-2">已执行 {s.runCount} 次</span>}
                </div>
                <div className="flex flex-wrap items-center gap-x-2">
                  <span>
                    会话：
                    <button onClick={() => jump(s)} className="text-indigo-400 hover:underline">
                      {convTitle(s.conversationId)}
                    </button>
                  </span>
                  {s.createdBy && <span className="text-[var(--tx-faint)]">由 {s.createdBy} 创建</span>}
                  <span className="text-[var(--tx-faint)]">创建于 {fmtTime(s.createdAt)}</span>
                </div>
              </div>
              <div className="flex gap-2">
                {s.enabled ? (
                  <button onClick={() => toggle(s)} className={`${btnGhost} text-xs`}>
                    暂停
                  </button>
                ) : (
                  <button
                    onClick={() => toggle(s)}
                    disabled={s.specType === 'once' && s.runCount > 0}
                    title={s.specType === 'once' && s.runCount > 0 ? '一次性任务已执行，无法恢复' : undefined}
                    className={`${btnGhost} text-xs disabled:cursor-not-allowed disabled:opacity-40`}
                  >
                    恢复
                  </button>
                )}
                <button onClick={() => jump(s)} className={`${btnGhost} text-xs`}>
                  去会话
                </button>
                <button onClick={() => del(s)} className="rounded-lg border border-red-500/30 px-3 py-1.5 text-xs text-red-400 hover:bg-red-500/10">
                  删除
                </button>
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}
