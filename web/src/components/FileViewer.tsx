import type React from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { useEffect, useRef, useState } from 'react'
import { useStore } from '../store.ts'

/** 文件引用识别：正文里的 /workspaces/… /uploads/… 裸路径（反引号包裹的先解包） */
const IMG_EXT = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'avif', 'bmp']
const VIDEO_EXT = ['mp4', 'webm', 'mov', 'm4v']
const AUDIO_EXT = ['mp3', 'wav', 'ogg', 'm4a', 'flac', 'aac', 'raw']
const TEXT_EXT = ['md', 'txt', 'json', 'jsonl', 'csv', 'tsv', 'log', 'yaml', 'yml', 'ini', 'conf', 'toml']
const EMBED_EXT = ['html', 'htm', 'pdf']
const KNOWN = new Set([...IMG_EXT, ...VIDEO_EXT, ...AUDIO_EXT, ...TEXT_EXT, ...EMBED_EXT])

export type FileKind = 'image' | 'video' | 'audio' | 'web' | 'pdf' | 'doc' | 'file'

export function kindOf(pathOrUrl: string): FileKind {
  const ext = (pathOrUrl.match(/\.([\w]+)(?:[?#].*)?$/) || [, ''])[1].toLowerCase()
  if (IMG_EXT.includes(ext)) return 'image'
  if (VIDEO_EXT.includes(ext)) return 'video'
  if (AUDIO_EXT.includes(ext)) return 'audio'
  if (ext === 'html' || ext === 'htm') return 'web'
  if (ext === 'pdf') return 'pdf'
  if (TEXT_EXT.includes(ext)) return 'doc'
  return 'file'
}

export const KIND_ICON: Record<FileKind, string> = { image: '🖼️', video: '🎬', audio: '🎵', web: '🌐', pdf: '📕', doc: '📄', file: '📎' }

/** 把容器/工作区路径映射成可访问 URL */
export function fileUrl(absPath: string): string {
  let p = absPath
  if (!p.startsWith('/')) {
    // 裸文件名/相对路径：按当前会话的工作区解析（智能体常在输出里只写文件名）
    const st = useStore.getState()
    const conv = st.conversations.find((c) => c.id === st.activeId)
    const ws = conv?.cliWorkspace ?? ''
    if (ws.startsWith('/workspaces/')) p = ws.replace(/\/+$/, '') + '/' + p
    else return ''
  }
  if (p.startsWith('/app/server/data/uploads/')) return '/uploads/' + encodeURIComponent(p.slice('/app/server/data/uploads/'.length))
  if (p.startsWith('/uploads/')) return encodeURI(p)
  if (p.startsWith('/workspaces/')) {
    // .raw = 无头 PCM（s16le/24k/mono，ComfyUI TTS 产物），走包 WAV 头的端点才能播
    if (/\.raw$/i.test(p)) return '/ws-wav' + encodeURI(p)
    return '/ws-view' + encodeURI(p)
  }
  if (p.startsWith('/tmp/')) return '/ws-tmp' + encodeURI(p)
  return ''
}

const RAW_RE = /(?<!\]\()(?<![\w/:])\/(?:workspaces|uploads)\/[^\s`'\"()\[\]<>，。；：！？、（）【】{}|]+|(?<![\w/:])\/app\/server\/data\/uploads\/[^\s`'\"()\[\]<>，。；：！？、（）【】{}|]+/g

function stripPunct(p: string): string {
  return p.replace(/[.,;:!?*"']+$/, '')
}

/** 把正文里的裸文件路径转成 file: 协议链接，交给 ReactMarkdown 的 a 渲染器变卡片（不破坏其它 markdown 结构） */
export function linkifyFiles(md: string): string {
  let t = md.replace(/`((?:\/(?:workspaces|uploads)|\/app\/server\/data\/uploads)\/[^\s`]+)`/g, '$1')
  return t.replace(RAW_RE, (m0) => {
    const raw = stripPunct(m0)
    const ext = (raw.match(/\.([\w]+)$/) || [, ''])[1].toLowerCase()
    if (!KNOWN.has(ext)) return m0
    return `[${raw}](file:${encodeURI(raw)})`
  })
}

/** 复制到剪贴板（http 非安全上下文 navigator.clipboard 不可用，退回 execCommand） */
export async function copyText(t: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(t)
      return true
    }
  } catch {
    /* fallthrough */
  }
  try {
    const ta = document.createElement('textarea')
    ta.value = t
    ta.setAttribute('readonly', '')
    ta.style.cssText = 'position:fixed;top:0;left:0;border:0;padding:8px;background:#fff;color:#000;'
    document.body.appendChild(ta)
    ta.focus()
    ta.setSelectionRange(0, t.length)
    const ok = document.execCommand('copy')
    document.body.removeChild(ta)
    if (ok) return true
  } catch {
    /* fallthrough */
  }
  // 最后兜底：弹窗里展示文本，用户长按/全选手动复制
  window.prompt('自动复制不可用——长按选择后复制：', t)
  return true
}

/** 纯文本 → 片段+卡片（用户气泡用，不做 markdown 渲染，保真） */
export function splitWithChips(text: string): React.ReactNode[] {
  const out: React.ReactNode[] = []
  let last = 0
  let k = 0
  for (const m of text.matchAll(RAW_RE)) {
    const raw = stripPunct(m[0])
    const ext = (raw.match(/\.([\w]+)$/) || [, ''])[1].toLowerCase()
    if (!KNOWN.has(ext)) continue
    if (m.index! > last) out.push(<span key={k++}>{text.slice(last, m.index)}</span>)
    out.push(<FileChip key={k++} absPath={raw} />)
    last = m.index! + m[0].length
  }
  if (last < text.length) out.push(<span key={k++}>{text.slice(last)}</span>)
  return out
}

/** react-markdown 的 a 组件：file: → 预览卡片；普通链接 → 新标签 */
export function SmartAnchor({ href, children, ...rest }: any) {
  // 游戏构建链接（/games/<工程>/web/index.html）→ 渲染为可点的游戏卡片，点开即玩
  if (typeof href === 'string' && href.startsWith('/games/')) {
    let p = href.split('?')[0]
    try {
      p = decodeURI(p)
    } catch {
      /* keep */
    }
    const m = p.match(/^\/games\/(.+?)\/web\/.*$/)
    if (m) {
      const dir = m[1]
      const label = (typeof children === 'string' && children.trim()) || dir.split('/').pop() || '游戏'
      return <GameCard dir={dir} name={label} />
    }
  }
  if (typeof href === 'string' && href.startsWith('file:')) {
    let p = href.slice(5).replace(/^\/+/, '/')
    try {
      p = decodeURI(p)
    } catch {
      /* keep */
    }
    return <FileChip absPath={p} />
  }
  // 指向本机文件区的普通链接（/workspaces/… /uploads/… /tmp/…）→ 同样渲染为预览卡片
  if (typeof href === 'string' && /^(\/workspaces\/|\/uploads\/|\/tmp\/|\/app\/server\/data\/uploads\/)/.test(href)) {
    let p2 = href
    try {
      p2 = decodeURI(p2)
    } catch {
      /* keep */
    }
    return <FileChip absPath={p2} />
  }
  return (
    <a href={href} target="_blank" rel="noopener noreferrer" {...rest}>
      {children}
    </a>
  )
}

export function FileChip({ absPath, name: nameProp, onBubble }: { absPath: string; name?: string; onBubble?: boolean }) {
  const openViewer = useStore((s) => s.openViewer)
  const kind = kindOf(absPath)
  const name = nameProp || absPath.split('/').pop() || absPath
  return (
    <button
      onClick={() => {
      const u = fileUrl(absPath)
      if (!u) return
      openViewer(u, name, absPath)
    }}
      title={absPath + '\n点击在侧栏预览'}
      className={`mx-0.5 inline-flex max-w-full items-center gap-1.5 rounded-lg border px-2 py-1 align-middle text-xs transition-colors ${onBubble ? 'border-white/40 bg-white/20 text-white hover:bg-white/30' : 'border-indigo-500/25 bg-indigo-500/10 text-[var(--accent-tx)] hover:border-indigo-400/60 hover:bg-indigo-500/20'}`}
    >
      <span className="shrink-0">{KIND_ICON[kind]}</span>
      <span className="truncate font-mono">{name}</span>
      <span className="shrink-0 text-[10px] opacity-60">预览 ›</span>
    </button>
  )
}

/** 🎮 游戏卡片：消息里的 /games/ 链接渲染而成，点击全屏进入试玩 */
export function GameCard({ dir: dirProp, name }: { dir: string; name: string }) {
  const openGame = useStore((s) => s.openGame)
  // 链接里工程路径可能省略前导斜杠（/games/workspaces/…），统一补齐
  const dir = dirProp.startsWith('/') ? dirProp : '/' + dirProp
  return (
    <button
      onClick={() => openGame(dir, name)}
      title={dir + '\n点击开始游戏'}
      className="my-1 flex w-full max-w-sm items-center gap-3 rounded-xl border border-emerald-500/40 bg-gradient-to-br from-emerald-500/15 to-teal-500/10 px-4 py-3 text-left transition-colors hover:border-emerald-400/70 hover:from-emerald-500/25"
    >
      <span className="text-2xl">🎮</span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm font-semibold text-[var(--ok-tx)]">{name}</span>
        <span className="block truncate font-mono text-[10px] text-[var(--tx-faint)]">{dir}</span>
      </span>
      <span className="shrink-0 rounded-lg bg-emerald-500/20 px-2.5 py-1 text-xs font-medium text-[var(--ok-tx)]">▶ 开始游戏</span>
    </button>
  )
}

const WKEY = 'ah.viewerW'

/** URL → 容器内完整路径 的兜底反解（FileChip 打开时优先用传入的原始路径） */
function pathFromUrl(u: string): string {
  let p = u.split('?')[0].split('#')[0]
  try {
    p = decodeURI(p)
  } catch {
    /* keep */
  }
  if (p.startsWith('/ws-view/')) return p.slice('/ws-view'.length)
  if (p.startsWith('/ws-tmp/')) return '/tmp' + p.slice('/ws-tmp'.length)
  if (p.startsWith('/uploads/')) return '/app/server/data' + p
  return p
}

const clampW = (w: number) => Math.min(Math.max(w, 300), Math.max(320, window.innerWidth - 60))

/** 右侧预览抽屉（左边缘可拖拽调宽，宽度记住） */
export function FileViewerPanel() {
  const viewer = useStore((s) => s.viewer)
  const closeViewer = useStore((s) => s.closeViewer)
  const openLightbox = useStore((s) => s.openLightbox)
  const showToast = useStore((s) => s.showToast)
  const [copied, setCopied] = useState(false)
  const [text, setText] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [prev, setPrev] = useState<string | null>(null)
  const [width, setWidth] = useState(() => {
    const saved = Number(localStorage.getItem(WKEY))
    return Number.isFinite(saved) && saved >= 300 ? clampW(saved) : Math.min(640, Math.round(window.innerWidth * 0.92))
  })
  const dragging = useRef(false)
  useEffect(() => {
    const move = (e: PointerEvent) => {
      if (!dragging.current) return
      e.preventDefault()
      setWidth(clampW(window.innerWidth - e.clientX))
    }
    const up = () => {
      if (!dragging.current) return
      dragging.current = false
      document.body.style.cursor = ''
      localStorage.setItem(WKEY, String(widthRef.current))
    }
    window.addEventListener('pointermove', move, { passive: false })
    window.addEventListener('pointerup', up)
    return () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
    }
  }, [])
  const widthRef = useRef(width)
  widthRef.current = width

  const kind = viewer ? kindOf(viewer.url) : 'file'
  if (viewer && viewer.url !== prev) {
    setPrev(viewer.url)
    setText(null)
    if (kind === 'doc') {
      setLoading(true)
      fetch(viewer.url)
        .then((r) => (r.ok ? r.text() : Promise.reject(new Error('HTTP ' + r.status))))
        .then((t2) => setText(t2.slice(0, 400_000)))
        .catch(() => setText('（无法读取此文件）'))
        .finally(() => setLoading(false))
    }
  }
  if (!viewer) return null

  return (
    <div className="fixed inset-0 z-40 flex justify-end bg-[var(--overlay)]" onClick={closeViewer}>
      <div
        className="relative flex h-full flex-col border-l border-[var(--line)] bg-[var(--bg-panel)] shadow-2xl"
        style={{ width: Math.min(width, Math.round(window.innerWidth * 0.96)) }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* 左边缘拖拽手柄 */}
        <div
          onPointerDown={(e) => {
            e.preventDefault()
            dragging.current = true
            document.body.style.cursor = 'col-resize'
          }}
          className="absolute -left-1 top-0 z-10 h-full w-2.5 cursor-col-resize touch-none hover:bg-indigo-400/30 active:bg-indigo-400/50"
          title="拖动调整宽度"
        />
        <div className="flex items-center gap-2 border-b border-[var(--line-soft)] px-4 py-3">
          <span>{KIND_ICON[kind]}</span>
          <span className="min-w-0 flex-1 truncate text-sm font-medium" title={viewer.path || pathFromUrl(viewer.url)}>
            {viewer.name}
          </span>
          <button
            onClick={() => {
              const p = viewer.path || pathFromUrl(viewer.url)
              void copyText(p).then((ok) => {
                if (!ok) return
                showToast('已复制完整路径', 'info')
                setCopied(true)
                setTimeout(() => setCopied(false), 1500)
              })
            }}
            title="复制完整路径"
            className="shrink-0 rounded-md border border-[var(--line)] px-2 py-1 text-xs text-[var(--tx-dim)] hover:bg-[var(--hover)]"
          >
            {copied ? '✓ 已复制' : '📋 路径'}
          </button>
          <button onClick={closeViewer} className="shrink-0 rounded-md border border-[var(--line)] px-2 py-1 text-xs text-[var(--tx-dim)] hover:bg-[var(--hover)]">
            ✕ 关闭
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-auto bg-[var(--sunk)] p-3">
          {kind === 'image' && (
            <img src={viewer.url} alt={viewer.name} onClick={() => openLightbox(viewer.url)} className="mx-auto max-h-full cursor-zoom-in rounded-lg" title="点击放大" />
          )}
          {kind === 'video' && <video src={viewer.url} controls autoPlay playsInline className="mx-auto max-h-full w-full rounded-lg bg-black" />}
          {kind === 'audio' && (
            <div className="flex flex-col items-center gap-6 pt-16">
              <span className="text-6xl">🎵</span>
              <audio src={viewer.url} controls className="w-full max-w-md" />
            </div>
          )}
          {(kind === 'web' || kind === 'pdf') && <iframe src={viewer.url} title={viewer.name} className="h-full w-full rounded-lg border-0 bg-white" sandbox="allow-scripts allow-same-origin allow-popups allow-forms" />}
          {kind === 'doc' &&
            (loading ? (
              <div className="py-10 text-center text-xs text-[var(--tx-mute)]">加载中…</div>
            ) : (
              <div className="md prose prose-invert prose-sm max-w-none break-words rounded-lg bg-[var(--bg-card)] p-4">
                {/\.(md|markdown)$/i.test(viewer.url) ? <ReactMarkdown remarkPlugins={[remarkGfm]}>{text ?? ''}</ReactMarkdown> : <pre className="whitespace-pre-wrap break-words font-mono text-xs leading-relaxed">{text}</pre>}
              </div>
            ))}
          {kind === 'file' && (
            <div className="flex flex-col items-center gap-4 pt-16 text-sm text-[var(--tx-dim)]">
              <span className="text-5xl">📎</span>
              此类型暂不支持内嵌预览
              <a href={viewer.url} target="_blank" rel="noopener" className="rounded-lg border border-[var(--line)] px-3 py-1.5 text-xs hover:bg-[var(--hover)]">
                在新标签打开 ↗
              </a>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
