import { useEffect, useState } from 'react'
import { api } from '../api.ts'

interface GameEntry {
  dir: string
  name: string
  mtime: number
  wasm: number
}

function fmtSize(n: number): string {
  if (!n) return ''
  const mb = n / (1024 * 1024)
  return mb >= 1 ? `${mb.toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`
}

function fmtTime(ts: number): string {
  const d = new Date(ts)
  const diff = Date.now() - ts
  if (diff < 3_600_000) return `${Math.max(1, Math.round(diff / 60_000))} 分钟前`
  if (diff < 86_400_000) return `${Math.round(diff / 3_600_000)} 小时前`
  return `${d.getMonth() + 1}-${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

export default function GamesModal({ onClose }: { onClose: () => void }) {
  const [list, setList] = useState<GameEntry[] | null>(null)
  const [err, setErr] = useState('')
  const [playing, setPlaying] = useState<GameEntry | null>(null)
  const [nonce, setNonce] = useState(0)
  const [loading, setLoading] = useState(false)

  const load = () => {
    setList(null)
    setErr('')
    api
      .games()
      .then(setList)
      .catch((e) => setErr(e?.message || '加载失败'))
  }
  useEffect(load, [])

  const play = (g: GameEntry) => {
    setLoading(true)
    setNonce(Date.now())
    setPlaying(g)
  }

  // —— 播放模式：整屏 iframe（手机上全屏） ——
  if (playing) {
    const src = '/games' + encodeURI(playing.dir + '/web/index.html') + '?v=' + nonce
    return (
      <div className="fixed inset-0 z-40 flex flex-col bg-black">
        <div className="flex items-center gap-2 border-b border-[var(--line)] bg-[var(--bg-card)] px-3 py-2">
          <button
            onClick={() => setPlaying(null)}
            className="rounded-md border border-[var(--line)] px-2 py-1 text-[11px] text-[var(--tx-dim)] hover:bg-[var(--hover)]"
          >
            ← 列表
          </button>
          <span className="min-w-0 flex-1">
            <span className="block truncate text-sm font-semibold text-[var(--tx)]">🎮 {playing.name}</span>
            <span className="block truncate font-mono text-[10px] text-[var(--tx-faint)]">{playing.dir}/web</span>
          </span>
          <button
            onClick={() => play(playing)}
            title="重新加载"
            className="rounded-md border border-[var(--line)] px-2 py-1 text-[11px] text-[var(--tx-dim)] hover:bg-[var(--hover)]"
          >
            ↻
          </button>
          <button
            onClick={() => window.open(src, '_blank', 'noopener')}
            title="在新标签页打开"
            className="rounded-md border border-[var(--line)] px-2 py-1 text-[11px] text-[var(--tx-dim)] hover:bg-[var(--hover)]"
          >
            ↗
          </button>
          <button onClick={onClose} className="rounded-md border border-[var(--line)] px-2 py-1 text-[11px] text-[var(--tx-dim)] hover:bg-[var(--hover)]">
            关闭
          </button>
        </div>
        <div className="relative min-h-0 flex-1">
          <iframe
            key={nonce}
            src={src}
            title={playing.name}
            className="h-full w-full border-0"
            allow="autoplay; fullscreen; gamepad"
            onLoad={() => setLoading(false)}
          />
          {loading && (
            <div className="pointer-events-none absolute inset-0 flex items-center justify-center text-xs text-white/70">
              游戏加载中…（首次加载 wasm 可能要几秒）
            </div>
          )}
        </div>
        <div className="border-t border-[var(--line-soft)] bg-[var(--bg-card)] px-3 py-1.5 text-center text-[10px] text-[var(--tx-mute)]">
          画面没有响应？点一下画面获得焦点，再用键盘操作（方向键/空格等由游戏定义）
        </div>
      </div>
    )
  }

  // —— 列表模式 ——
  return (
    <div className="fixed inset-0 z-40 flex items-center justify-center bg-[var(--overlay)] p-4" onClick={onClose}>
      <div className="flex max-h-[80vh] w-full max-w-lg flex-col rounded-xl border border-[var(--line)] bg-[var(--bg-card)]" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center gap-2 border-b border-[var(--line-soft)] p-3">
          <h3 className="text-sm font-semibold">🎮 游戏</h3>
          <span className="text-[10px] text-[var(--tx-mute)]">{list ? `${list.length} 个` : ''}</span>
          <button onClick={load} title="重新扫描" className="ml-auto rounded-md border border-[var(--line)] px-2 py-1 text-[11px] text-[var(--tx-dim)] hover:bg-[var(--hover)]">
            ↻
          </button>
          <button onClick={onClose} className="rounded-md border border-[var(--line)] px-2 py-1 text-[11px] text-[var(--tx-dim)] hover:bg-[var(--hover)]">
            关闭
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto p-3">
          {err && <div className="py-8 text-center text-xs text-[var(--danger-tx)]">{err}</div>}
          {!err && list === null && <div className="py-8 text-center text-xs text-[var(--tx-mute)]">扫描 /workspaces …</div>}
          {list !== null && !err && list.length === 0 && (
            <div className="py-8 text-center text-xs text-[var(--tx-mute)]">
              工作区里还没有可玩构建。
              <br />
              让智能体做一个 Godot 游戏并跑 <code className="font-mono">godot-export</code>，产物会自动出现在这里。
            </div>
          )}
          {(list ?? []).map((g) => (
            <button
              key={g.dir}
              onClick={() => play(g)}
              className="mb-1 flex w-full items-center gap-3 rounded-lg border border-[var(--line-soft)] bg-[var(--sunk)] px-3 py-2 text-left hover:border-indigo-500/40 hover:bg-[var(--hover)]"
            >
              <span className="shrink-0 text-lg">🕹️</span>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm font-medium text-[var(--tx)]">{g.name}</span>
                <span className="block truncate font-mono text-[10px] text-[var(--tx-faint)]">{g.dir}</span>
              </span>
              <span className="shrink-0 text-right text-[10px] text-[var(--tx-mute)]">
                {fmtTime(g.mtime)}
                <br />
                {fmtSize(g.wasm)}
              </span>
            </button>
          ))}
        </div>
      </div>
    </div>
  )
}
