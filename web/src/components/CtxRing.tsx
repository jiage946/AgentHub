import { useEffect, useRef, useState } from 'react'
import { api } from '../api.ts'
import { useStore } from '../store.ts'

interface CtxInfo {
  used: number
  window: number
  percent: number
  model: string
  backend: string
  compressible: boolean
}

const fmtK = (n: number) => (n >= 1000 ? `${Math.round(n / 1000)}K` : String(n))

/** 输入框上方的上下文用量：环形进度 + 点击展开明细与「压缩上下文」 */
export default function CtxRing({ conversationId }: { conversationId: string }) {
  const [info, setInfo] = useState<CtxInfo | null>(null)
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const showToast = useStore((s) => s.showToast)
  // 每轮生成结束后刷新用量（新一轮的 promptTokens 才是最新上下文规模）
  const busyNow = useStore((s) => !!s.generatingConvs[conversationId])

  const refresh = () => {
    void api.conversations
      .context(conversationId)
      .then((r) => setInfo(r && r.used > 0 ? r : null))
      .catch(() => setInfo(null))
  }

  useEffect(() => {
    setOpen(false)
    refresh()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conversationId])

  useEffect(() => {
    if (!busyNow) refresh()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [busyNow])

  useEffect(() => {
    if (!open) return
    const onDoc = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', onDoc)
    return () => document.removeEventListener('mousedown', onDoc)
  }, [open])

  if (!info) return null
  const pct = Math.max(2, Math.min(100, info.percent))
  const color = pct < 60 ? '#34d399' : pct < 85 ? '#fbbf24' : '#f87171'
  const R = 6
  const C = 2 * Math.PI * R

  const compact = async () => {
    setBusy(true)
    const r = await api.conversations.compact(conversationId).catch(() => ({ ok: false, error: '请求失败' }))
    setBusy(false)
    if (r.ok) showToast('🗜️ 已触发上下文压缩，下一轮起生效')
    else showToast(r.error ?? '压缩失败', 'error')
    setOpen(false)
  }

  return (
    <div ref={rootRef} className="relative inline-flex">
      <button
        onClick={() => setOpen((v) => !v)}
        title={`上下文用量 ${pct}%`}
        className="flex h-6 items-center gap-1.5 rounded-full border border-[var(--line)] bg-[var(--bg-panel)] px-2 text-[11px] text-[var(--tx-dim)] hover:bg-[var(--hover)]"
      >
        <svg width="14" height="14" viewBox="0 0 16 16" className="-rotate-90">
          <circle cx="8" cy="8" r={R} fill="none" stroke="var(--line)" strokeWidth="2.5" />
          <circle cx="8" cy="8" r={R} fill="none" stroke={color} strokeWidth="2.5" strokeDasharray={`${(pct / 100) * C} ${C}`} strokeLinecap="round" />
        </svg>
        <span style={{ color }}>{pct}%</span>
      </button>
      {open && (
        <div className="absolute bottom-full left-0 z-40 mb-2 w-64 rounded-xl border border-[var(--line)] bg-[var(--bg-pop)] p-3 text-xs shadow-2xl">
          <div className="mb-1 font-medium text-[var(--tx)]">上下文用量</div>
          <div className="space-y-0.5 text-[var(--tx-dim)]">
            <div>已用 ~{fmtK(info.used)} / {fmtK(info.window)} tokens{info.backend.includes('cli') ? '（CLI 窗口为近似值）' : ''}</div>
            <div>来源：最近一轮的输入规模{info.model ? ` · ${info.model}` : ''}</div>
          </div>
          <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-[var(--hover2)]">
            <div className="h-full rounded-full" style={{ width: `${pct}%`, background: color }} />
          </div>
          {info.compressible ? (
            <button
              onClick={() => void compact()}
              disabled={busy}
              className="mt-3 w-full rounded-lg border border-indigo-400/40 bg-indigo-500/10 py-1.5 text-center font-medium text-[var(--accent-tx)] hover:bg-indigo-500/20 disabled:opacity-50"
            >
              {busy ? '压缩中…' : '🗜️ 压缩上下文'}
            </button>
          ) : (
            <div className="mt-3 rounded-lg bg-[var(--hover)] p-2 text-[10px] leading-relaxed text-[var(--tx-mute)]">
              CLI 会话的上下文由 CLI 自行管理（超阈值自动压缩）。想彻底重置，可新建会话。
            </div>
          )}
        </div>
      )}
    </div>
  )
}
