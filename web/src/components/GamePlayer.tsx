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
  // iframe 的安全上下文由自身 URL 决定：http 聊天页里也直接内嵌 https 游戏地址 → 站内有声。
  // （浏览器需已信任自签证书；未信任时 iframe 会空白，用顶栏按钮先开一次 https 授权）
  const gamePath = '/games' + encodeURI(game.dir + '/web/index.html') + '?v=' + nonce
  const src = httpsPort > 0 && location.protocol === 'http:' ? `https://${location.hostname}:${httpsPort}${gamePath}` : gamePath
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
        {httpsPort > 0 && location.protocol === 'http:' && (
          <button
            onClick={() => { try { localStorage.setItem('ah.preferHttps', '1') } catch {} location.href = `https://${location.hostname}:${httpsPort}/` }}
            title="把整个 Agent Hub 切到 HTTPS 使用：游戏站内直接有声（跨站 iframe 会被浏览器拦音频）"
            className="rounded-md border border-emerald-500/40 bg-emerald-500/10 px-2 py-1 text-[11px] text-[var(--ok-tx)] hover:bg-emerald-500/20"
          >
            🌐 整站切换到 HTTPS（推荐）
          </button>
        )}
        {httpsPort > 0 && (
          <button
            onClick={() => window.open(`https://${location.hostname}:${httpsPort}${src}`, '_blank', 'noopener')}
            title="在新标签页打开（顶层打开音频策略最宽松）"
            className="rounded-md border border-[var(--line)] px-2 py-1 text-[11px] text-[var(--tx-dim)] hover:bg-[var(--hover)]"
          >
            🔊 独立窗口打开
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
        {httpsPort > 0 && location.protocol === 'http:'
          ? '浏览器会拦截跨站内嵌的音频（这就是没声音的原因）——点上方「🌐 整站切换到 HTTPS」，之后站内游玩直接有声'
          : '画面没有响应？点一下画面获得焦点，再用键盘操作（方向键/空格等由游戏定义）'}
      </div>
    </div>
  )
}

