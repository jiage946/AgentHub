import { useEffect, useState } from 'react'
import { api } from '../api.ts'

interface HtmlEntry {
  path: string
  name: string
  dir: string
  mtime: number
  size: number
}

function fmtTime(ts: number): string {
  const d = new Date(ts)
  const now = Date.now()
  const diff = now - ts
  if (diff < 3_600_000) return `${Math.max(1, Math.round(diff / 60_000))} 分钟前`
  if (diff < 86_400_000) return `${Math.round(diff / 3_600_000)} 小时前`
  return `${d.getMonth() + 1}-${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

export default function WebPagesModal({ onClose }: { onClose: () => void }) {
  const [list, setList] = useState<HtmlEntry[] | null>(null)
  const [q, setQ] = useState('')
  const [err, setErr] = useState('')

  const load = () => {
    setList(null)
    setErr('')
    api
      .wsHtml()
      .then(setList)
      .catch((e) => setErr(e?.message || '加载失败'))
  }
  useEffect(load, [])

  const filtered = (list ?? []).filter(
    (f) => !q || f.path.toLowerCase().includes(q.toLowerCase()) || f.name.toLowerCase().includes(q.toLowerCase()),
  )

  return (
    <div className="fixed inset-0 z-40 flex items-center justify-center bg-[var(--overlay)] p-4" onClick={onClose}>
      <div className="flex max-h-[80vh] w-full max-w-lg flex-col rounded-xl border border-[var(--line)] bg-[var(--bg-card)]" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center gap-2 border-b border-[var(--line-soft)] p-3">
          <h3 className="text-sm font-semibold">🌐 工作区网页</h3>
          <span className="text-[10px] text-[var(--tx-mute)]">{list ? `${filtered.length} 个` : ''}</span>
          <button onClick={load} title="重新扫描" className="ml-auto rounded-md border border-[var(--line)] px-2 py-1 text-[11px] text-[var(--tx-dim)] hover:bg-[var(--hover)]">
            ↻
          </button>
          <button onClick={onClose} className="rounded-md border border-[var(--line)] px-2 py-1 text-[11px] text-[var(--tx-dim)] hover:bg-[var(--hover)]">
            关闭
          </button>
        </div>
        <div className="p-3 pb-2">
          <input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="按文件名或路径过滤…"
            className="w-full rounded-lg border border-[var(--line)] bg-[var(--overlay)] px-3 py-1.5 text-sm outline-none placeholder:text-[var(--tx-faint)] focus:border-indigo-500/50"
          />
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-3 pb-3">
          {err && <div className="py-8 text-center text-xs text-[var(--danger-tx)]">{err}</div>}
          {!err && list === null && <div className="py-8 text-center text-xs text-[var(--tx-mute)]">扫描 /workspaces …</div>}
          {list !== null && !err && filtered.length === 0 && (
            <div className="py-8 text-center text-xs text-[var(--tx-mute)]">
              {list.length === 0 ? '工作区里还没有 HTML 文件——让主智能体做个页面吧（它会写到 /workspaces 下）' : '没有匹配的文件'}
            </div>
          )}
          {filtered.map((f) => (
            <button
              key={f.path}
              onClick={() => window.open('/ws-view' + encodeURI(f.path), '_blank', 'noopener')}
              className="mb-1 flex w-full items-center gap-3 rounded-lg border border-[var(--line-soft)] bg-[var(--sunk)] px-3 py-2 text-left hover:border-indigo-500/40 hover:bg-[var(--hover)]"
            >
              <span className="shrink-0 text-lg">📄</span>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm font-medium text-[var(--tx)]">{f.name}</span>
                <span className="block truncate font-mono text-[10px] text-[var(--tx-faint)]">{f.dir}</span>
              </span>
              <span className="shrink-0 text-right text-[10px] text-[var(--tx-mute)]">
                {fmtTime(f.mtime)}
                <br />
                {f.size > 1024 ? `${Math.round(f.size / 1024)}KB` : `${f.size}B`}
              </span>
            </button>
          ))}
        </div>
      </div>
    </div>
  )
}
