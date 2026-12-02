import { useMemo, useState } from 'react'
import { api } from '../api.ts'
import { useStore } from '../store.ts'

/** 工作区选择器：最近使用一键复用 + 服务器目录浏览（配合手输路径使用） */
export default function WorkspacePicker({ value, onPick }: { value: string; onPick: (p: string) => void }) {
  const [open, setOpen] = useState(false)
  const [browse, setBrowse] = useState<{ path: string; parent: string | null; dirs: { name: string; path: string }[] } | null>(null)
  const [err, setErr] = useState('')
  const conversations = useStore((s) => s.conversations)
  const agents = useStore((s) => s.agents)
  const wsKnown = useStore((s) => s.wsKnown)

  const recent = useMemo(() => {
    const set = new Set<string>()
    for (const p of wsKnown) set.add(p)
    for (const c of conversations) if (c.cliWorkspace) set.add(c.cliWorkspace)
    for (const a of agents) if (a.backend === 'cli' && a.workspace) set.add(a.workspace)
    set.delete(value.trim())
    return [...set].slice(0, 8)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conversations, agents, value])

  const loadDir = async (p: string) => {
    setErr('')
    try {
      const r = await api.cliWorkspaces(p)
      if (r.error) {
        setErr(r.error)
        setBrowse(null)
      } else {
        setBrowse({ path: r.path, parent: r.parent ?? null, dirs: r.dirs })
      }
    } catch (e: any) {
      setErr(String(e?.message ?? '读取失败'))
    }
  }

  return (
    <div className="mt-1.5">
      <button
        type="button"
        onClick={() => {
          const next = !open
          setOpen(next)
          if (next && !browse) {
            const base = value && value.startsWith('/') ? value.replace(/\/+$/, '') : '/workspaces'
            void loadDir(base && base !== '/' ? base.slice(0, base.lastIndexOf('/')) || '/workspaces' : '/workspaces')
          }
        }}
        className="rounded-md border border-[var(--line)] px-2 py-1 text-[11px] text-[var(--tx-dim)] hover:bg-[var(--hover)]"
      >
        📂 {open ? '收起选择器' : '浏览选择目录…'}
      </button>
      {open && (
        <div className="mt-1.5 rounded-lg border border-[var(--line)] bg-[var(--overlay)] p-2">
          {recent.length > 0 && (
            <div className="mb-2">
              <div className="mb-1 text-[10px] text-[var(--tx-mute)]">最近使用（点击直接选用）</div>
              <div className="flex flex-wrap gap-1">
                {recent.map((w) => (
                  <button
                    key={w}
                    type="button"
                    onClick={() => {
                      onPick(w)
                      setOpen(false)
                    }}
                    className="max-w-full truncate rounded-full border border-indigo-500/30 bg-indigo-500/10 px-2 py-0.5 font-mono text-[10px] text-[var(--accent-tx)] hover:bg-indigo-500/20"
                  >
                    {w}
                  </button>
                ))}
              </div>
            </div>
          )}
          {err && <div className="mb-1 text-[10px] text-[var(--danger-tx)]">{err}</div>}
          {browse && (
            <div>
              <div className="mb-1 flex items-center gap-1.5">
                <span className="min-w-0 flex-1 truncate font-mono text-[10px] text-[var(--tx-mute)]" title={browse.path}>
                  {browse.path}
                </span>
                {browse.parent && (
                  <button type="button" onClick={() => void loadDir(browse.parent!)} className="shrink-0 rounded border border-[var(--line)] px-1.5 py-0.5 text-[10px] text-[var(--tx-dim)] hover:bg-[var(--hover)]">
                    ⬆ 上层
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => {
                    onPick(browse.path)
                    setOpen(false)
                  }}
                  className="shrink-0 rounded border border-emerald-500/40 bg-emerald-500/10 px-1.5 py-0.5 text-[10px] text-[var(--ok-tx)] hover:bg-emerald-500/20"
                >
                  ✓ 选这个
                </button>
              </div>
              <div className="max-h-44 overflow-y-auto">
                {browse.dirs.length === 0 && <div className="py-2 text-center text-[10px] text-[var(--tx-faint)]">（没有子目录）</div>}
                {browse.dirs.map((d) => (
                  <button
                    key={d.path}
                    type="button"
                    onClick={() => void loadDir(d.path)}
                    className="flex w-full items-center gap-1.5 rounded px-2 py-1 text-left font-mono text-[11px] text-[var(--tx)] hover:bg-[var(--hover)]"
                  >
                    📁 <span className="truncate">{d.name}</span>
                  </button>
                ))}
              </div>
            </div>
          )}
          <p className="mt-1.5 text-[10px] leading-relaxed text-[var(--tx-faint)]">提示：想新建工作区就在路径框里写好完整路径保存，目录会自动创建。</p>
        </div>
      )}
    </div>
  )
}
