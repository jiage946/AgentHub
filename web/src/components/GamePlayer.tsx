import { useEffect, useState } from 'react'
import { useStore } from '../store.ts'

/** 全局游戏播放器：由 store.game 驱动（消息卡片 / 游戏列表点击打开） */
export function GamePlayer() {
  const game = useStore((s) => s.game)
  const closeGame = useStore((s) => s.closeGame)
  const [nonce, setNonce] = useState(0)
  const [loading, setLoading] = useState(false)
  const [httpsPort, setHttpsPort] = useState(0)
  useEffect(() => {
    if (location.protocol === 'http:') {
      fetch('/api/health')
        .then((r) => r.json())
        .then((h) => { if (h?.httpsPort > 0) setHttpsPort(h.httpsPort) })
        .catch(() => {})
    }
  }, [])
  useEffect(() => {
    if (game) {
      setNonce(Date.now())
      setLoading(true)
    }
  }, [game?.dir])
  if (!game) return null
  const src = '/games' + encodeURI(game.dir + '/web/index.html') + '?v=' + nonce
  return (
    <div className="fixed inset-0 z-50 flex flex-col bg-black">
      <div className="flex items-center gap-2 border-b border-[var(--line)] bg-[var(--bg-card)] px-3 py-2">
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-semibold text-[var(--tx)]">🎮 {game.name}</span>
          <span className="block truncate font-mono text-[10px] text-[var(--tx-faint)]">{game.dir}/web</span>
        </span>
        <button
          onClick={() => {
            setNonce(Date.now())
            setLoading(true)
          }}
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
        {httpsPort > 0 && (
          <button
            onClick={() => window.open(`https://${location.hostname}:${httpsPort}${src}`, '_blank', 'noopener')}
            title={`https 安全上下文可解锁游戏音频（自签证书首次需选择继续前往）`}
            className="rounded-md border border-emerald-500/40 bg-emerald-500/10 px-2 py-1 text-[11px] text-[var(--ok-tx)] hover:bg-emerald-500/20"
          >
            🔊 用 HTTPS 打开（有声）
          </button>
        )}
        <button onClick={closeGame} className="rounded-md border border-[var(--line)] px-2 py-1 text-[11px] text-[var(--tx-dim)] hover:bg-[var(--hover)]">
          ✕ 关闭
        </button>
      </div>
      <div className="relative min-h-0 flex-1">
        <iframe
          key={nonce}
          src={src}
          title={game.name}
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
        {httpsPort > 0
          ? '🔇 当前经 HTTP 打开，浏览器禁用音频（平台强制静音运行）——点上方「🔊 用 HTTPS 打开」即可有声游玩'
          : '画面没有响应？点一下画面获得焦点，再用键盘操作（方向键/空格等由游戏定义）'}
      </div>
    </div>
  )
}

