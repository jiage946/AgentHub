import { useEffect, useMemo, useRef, useState } from 'react'
import { useStore } from '../store.ts'
import { api } from '../api.ts'
import RunModeChip from './RunModeChip.tsx'
import CtxRing from './CtxRing.tsx'
import { USER_MEMBER } from '../../../shared/protocol.ts'

const TEXTUAL = /\.(txt|md|markdown|json|jsonl|csv|tsv|ya?ml|log|ini|conf|toml|html|htm|css|sql|c|h|cpp|hpp|java|kt|py|js|ts|tsx|jsx|go|rs|sh|bat|ps1|php|rb|vue|svelte|xml|yaml)$/i

export default function Composer() {
  const [value, setValue] = useState('')
  const [dismissedQuery, setDismissedQuery] = useState<string | null>(null)
  const [idx, setIdx] = useState(0)
  const [uploading, setUploading] = useState(false)
  const [dragOver, setDragOver] = useState(false)
  const [attachments, setAttachments] = useState<{ name: string; url: string; isImage: boolean }[]>([])
  const ta = useRef<HTMLTextAreaElement>(null)
  const slashMenu = useRef<HTMLDivElement>(null)
  const fileInput = useRef<HTMLInputElement>(null)
  const send = useStore((s) => s.send)
  const connected = useStore((s) => s.connected)
  const activeId = useStore((s) => s.activeId)
  const newSessionLike = useStore((s) => s.newSessionLike)
  const conversations = useStore((s) => s.conversations)
  const settings = useStore((s) => s.settings)
  const providers = useStore((s) => s.providers)
  const skills = useStore((s) => s.skills)
  const showToast = useStore((s) => s.showToast)
  const generating = useStore((s) => s.generating)
  const stop = useStore((s) => s.stop)

  const conv = conversations.find((c) => c.id === activeId)
  const isGroup = conv?.kind === 'group'
  const agents = useStore((s) => s.agents)
  // 包含主智能体的会话（单聊或工作群）才显示运行模式切换
  const isParentDm = (conv?.members ?? []).some((m) => agents.find((a) => a.id === m.agentId)?.isParent)
  const botMembers = useMemo(
    () => (isGroup ? (conv?.members ?? []).filter((m) => m.agentId !== USER_MEMBER) : []),
    [isGroup, conv?.members],
  )

  const configured = providers.length > 0 && Boolean(settings.defaultProviderId) && Boolean(settings.defaultModelId)
  // 允许生成中继续发送：消息进服务端队列按序处理
  const canSend = Boolean(activeId) && connected && configured

  // 技能：光标前正在输入「/词」时列出匹配技能——不限于句首，句中随时可调
  const [caret, setCaret] = useState(0)
  const slashCtx = useMemo(() => {
    const pos = Math.min(caret, value.length)
    const m = /(?:^|\s)\/([^\s]*)$/.exec(value.slice(0, pos))
    if (!m) return null
    return { query: m[1].toLowerCase(), start: pos - m[1].length - 1, end: pos }
  }, [value, caret])
  const skillMatches = useMemo(() => {
    if (!slashCtx || !activeId) return []
    const q = slashCtx.query
    return skills.filter((s) => !s.isBasic && (s.name.toLowerCase().startsWith(q) || s.description.toLowerCase().includes(q))).slice(0, 8)
  }, [slashCtx, skills, activeId])
  const slashOpen = skillMatches.length > 0
  // 键盘上下选择时，高亮项自动滚入可视区（否则长列表滚到底进度条不动）
  useEffect(() => {
    if (!slashOpen) return
    const el = slashMenu.current?.querySelectorAll('button')[idx] as HTMLElement | undefined
    el?.scrollIntoView({ block: 'nearest' })
  }, [idx, slashOpen])

  const pickSkill = (name: string) => {
    const ctx = slashCtx
    if (ctx) {
      const next = value.slice(0, ctx.start) + '/' + name + ' ' + value.slice(ctx.end)
      setValue(next)
      const p = ctx.start + name.length + 2
      requestAnimationFrame(() => {
        const el = ta.current
        if (el) {
          el.focus()
          el.setSelectionRange(p, p)
          setCaret(p)
        }
      })
    } else {
      setValue('/' + name + ' ')
    }
    setIdx(0)
    requestAnimationFrame(() => {
      autoResize()
      ta.current?.focus()
    })
  }

  // 光标前的 @token 解析（简化：按 value 尾部匹配）
  const mentionQuery = useMemo(() => {
    if (!botMembers.length) return null
    const m = /@([^\s@]*)$/.exec(value)
    return m ? m[1] : null
  }, [value, botMembers.length])

  const suggestions = useMemo(() => {
    if (mentionQuery === null || dismissedQuery === mentionQuery) return []
    const q = mentionQuery.toLowerCase()
    return botMembers.filter((m) => m.name.toLowerCase().startsWith(q) || m.agentId === q).slice(0, 8)
  }, [mentionQuery, dismissedQuery, botMembers])

  const open = suggestions.length > 0

  const pick = (name: string) => {
    if (mentionQuery === null) return
    const cut = value.length - mentionQuery.length - 1 // 去掉 "@query"
    const next = value.slice(0, cut) + '@' + name + ' '
    setValue(next)
    setDismissedQuery(null)
    setIdx(0)
    requestAnimationFrame(() => {
      autoResize()
      ta.current?.focus()
    })
  }

  const autoResize = () => {
    const el = ta.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(Math.max(el.scrollHeight, 44), 160)}px`
  }

  const insertText = (t: string) => {
    setValue((v) => (v ? v + (v.endsWith('\n') ? '' : '\n') + t : t))
    requestAnimationFrame(() => {
      autoResize()
      ta.current?.focus()
    })
  }

  // 群内长按头像 → 在光标处插入 @名字
  useEffect(() => {
    const h = (e: Event) => {
      const name = (e as CustomEvent<string>).detail
      if (!name) return
      const el = ta.current
      if (!el) return
      const t = `@${name} `
      const pos = el.selectionStart ?? undefined
      setValue((v) => {
        const p0 = pos === undefined || pos === null || pos > v.length ? v.length : pos
        queueMicrotask(() => {
          requestAnimationFrame(() => {
            el.focus()
            const np = p0 + t.length
            try {
              el.setSelectionRange(np, np)
            } catch {
              /* noop */
            }
            autoResize()
          })
        })
        return v.slice(0, p0) + t + v.slice(p0)
      })
    }
    window.addEventListener('ah-mention', h)
    return () => window.removeEventListener('ah-mention', h)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const onPickFile = async (file: File | undefined) => {
    if (!file) return
    const textual = file.size < 512 * 1024 && (file.type.startsWith('text/') || TEXTUAL.test(file.name))
    if (textual) {
      try {
        const t = await file.text()
        const clipped = t.length > 40_000 ? t.slice(0, 40_000) + '\n…（内容过长已截断）' : t
        insertText(`【文件 ${file.name}】\n\`\`\`\n${clipped}\n\`\`\`\n`)
      } catch {
        showToast('无法读取该文件文本', 'error')
      }
      return
    }
    if (!connected) {
      showToast('未连接后端，无法上传文件', 'error')
      return
    }
    setUploading(true)
    try {
      const { url } = await api.upload(file)
      if (file.type.startsWith('image/')) {
        // 图片附件：自己气泡里显示缩略图，后端 toMultimodal 也会让支持看图的模型真正"看到"
        setAttachments((a) => [...a, { name: file.name, url, isImage: true }])
        ta.current?.focus()
      } else {
        // 其他文件：附件卡片（发送后消息里是可点击的文件卡片，CLI 智能体可按路径读取）
        setAttachments((a) => [...a, { name: file.name, url, isImage: false }])
        ta.current?.focus()
      }
    } catch (e: any) {
      showToast(e?.message ?? '上传失败', 'error')
    } finally {
      setUploading(false)
    }
  }

  /** 拖文件进输入框：与 📎 同管线（图片成附件、其余插入引用文本） */
  const onDropFiles = (e: React.DragEvent) => {
    e.preventDefault()
    setDragOver(false)
    const files = [...(e.dataTransfer?.files ?? [])]
    if (!files.length) return
    files.forEach((f) => void onPickFile(f))
  }

  /** 拖到输入框之外时阻止浏览器直接打开文件（否则整页会跳走） */
  useEffect(() => {
    const guard = (e: DragEvent) => {
      if (e.dataTransfer?.types?.includes('Files')) e.preventDefault()
    }
    window.addEventListener('dragover', guard)
    window.addEventListener('drop', guard)
    return () => {
      window.removeEventListener('dragover', guard)
      window.removeEventListener('drop', guard)
    }
  }, [])

  /** 粘贴图片（截图/他处复制）：与 📎 上传同管线 */
  const onPasteImages = (e: React.ClipboardEvent) => {
    const files = [...(e.clipboardData?.files ?? [])].filter((f) => f.type.startsWith('image/'))
    if (!files.length) return
    e.preventDefault()
    const stamp = new Date().toTimeString().slice(0, 8).replace(/:/g, '')
    files.forEach((f, i) => {
      const named = f.name && !/^(image|file)(\.[a-z0-9]+)?$/i.test(f.name)
        ? f
        : new File([f], `粘贴图片_${stamp}${files.length > 1 ? '_' + (i + 1) : ''}.png`, { type: f.type || 'image/png' })
      void onPickFile(named)
    })
  }

  const doSend = () => {
    const text = [...attachments.map((a) => (a.isImage ? `![${a.name}](${a.url})` : `[${a.name}](${a.url})`)), value.trim()].filter(Boolean).join('\n')
    if (!text.trim() || !canSend) return
    send(text)
    setValue('')
    setAttachments([])
    requestAnimationFrame(autoResize)
  }

  return (
    <div className="relative border-t border-[var(--line-soft)] bg-[var(--bg-side)] px-4 py-3">
      <div className="mx-auto max-w-[1536px]">
        {conv && (
          <div className="mb-1.5 flex flex-wrap items-center gap-2">
            {isParentDm && <RunModeChip conv={conv} />}
            <CtxRing conversationId={conv.id} />
          </div>
        )}
        <div
          onDragOver={(e) => {
            if (e.dataTransfer?.types?.includes('Files')) {
              e.preventDefault()
              setDragOver(true)
            }
          }}
          onDragLeave={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node)) setDragOver(false)
          }}
          onDrop={onDropFiles}
          className={`relative rounded-2xl border bg-[var(--bg-panel)] transition-colors focus-within:border-indigo-400/40 ${dragOver ? 'border-indigo-400 ring-2 ring-indigo-400/40' : 'border-[var(--line)]'}`}
        >
          {dragOver && (
            <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center rounded-2xl bg-indigo-500/10 text-sm font-medium text-[var(--accent-tx)]">
              📎 松手即可添加文件 / 图片
            </div>
          )}
          {attachments.length > 0 && (
            <div className="flex flex-wrap gap-2 px-3 pt-3">
              {attachments.map((a, i) => (
                <div key={a.url} className="relative flex items-center gap-2 rounded-lg border border-[var(--line)] bg-[var(--hover)] py-1 pl-1 pr-7">
                  {a.isImage ? (
                    <img src={a.url} alt={a.name} className="h-12 w-12 rounded object-cover" />
                  ) : (
                    <span className="flex h-12 w-12 shrink-0 items-center justify-center rounded bg-[var(--inset)] text-xl">📄</span>
                  )}
                  <span className="max-w-[160px] truncate text-xs text-[var(--tx)]">{a.name}</span>
                  <button
                    title="移除"
                    onClick={() => setAttachments((list) => list.filter((_, j) => j !== i))}
                    className="absolute right-1.5 top-1/2 -translate-y-1/2 text-[var(--tx-mute)] hover:text-[var(--danger-tx)]"
                  >
                    ✕
                  </button>
                </div>
              ))}
            </div>
          )}
          <div className="relative">
            {slashOpen && (
              <div ref={slashMenu} className="absolute bottom-full left-2 z-30 mb-2 max-h-72 w-80 overflow-y-auto rounded-lg border border-[var(--line)] bg-[var(--bg-pop)] py-1 shadow-2xl">
                <div className="px-3 py-1 text-[10px] uppercase tracking-wider text-[var(--tx-mute)]">技能</div>
                {skillMatches.map((sk, k) => (
                  <button
                    key={sk.id}
                    onMouseDown={(e) => {
                      e.preventDefault()
                      pickSkill(sk.name)
                    }}
                    className={`flex w-full items-start gap-2.5 px-3 py-2 text-left ${k === idx ? 'bg-indigo-500/20' : 'hover:bg-[var(--hover)]'}`}
                  >
                    <span className="select-none pt-0.5 text-base">{sk.emoji}</span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm font-medium">{sk.favorite ? '★ ' : ''}/{sk.name}</span>
                      {sk.description && <span className="block truncate text-xs text-[var(--tx-mute)]">{sk.description}</span>}
                    </span>
                  </button>
                ))}
              </div>
            )}
            {open && (
              <div className="absolute bottom-full left-2 z-30 mb-2 w-64 overflow-hidden rounded-lg border border-[var(--line)] bg-[var(--bg-pop)] shadow-xl">
                {suggestions.map((m, k) => (
                  <button
                    key={m.agentId}
                    onMouseDown={(e) => {
                      e.preventDefault()
                      pick(m.name)
                    }}
                    className={`flex w-full items-center gap-2 px-3 py-2 text-left ${k === idx ? 'bg-indigo-500/20' : 'hover:bg-[var(--hover)]'}`}
                  >
                    <span className="select-none">{m.avatar}</span>
                    <span className="truncate">{m.name}</span>
                  </button>
                ))}
              </div>
            )}
            <textarea
              onPaste={onPasteImages}
              ref={ta}
              value={value}
              rows={1}
              onChange={(e) => {
                setValue(e.target.value)
                setCaret(e.target.selectionStart ?? 0)
                setIdx(0)
                autoResize()
              }}
              onSelect={(e) => setCaret((e.target as HTMLTextAreaElement).selectionStart ?? 0)}
              onKeyUp={(e) => setCaret((e.target as HTMLTextAreaElement).selectionStart ?? 0)}
              onClick={(e) => setCaret((e.target as HTMLTextAreaElement).selectionStart ?? 0)}
              onKeyDown={(e) => {
                if (slashOpen) {
                  if (e.key === 'ArrowDown') {
                    e.preventDefault()
                    setIdx((v2) => (v2 + 1) % skillMatches.length)
                    return
                  }
                  if (e.key === 'ArrowUp') {
                    e.preventDefault()
                    setIdx((v2) => (v2 - 1 + skillMatches.length) % skillMatches.length)
                    return
                  }
                  if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) {
                    e.preventDefault()
                    pickSkill(skillMatches[Math.min(idx, skillMatches.length - 1)].name)
                    return
                  }
                  if (e.key === 'Escape') {
                    e.preventDefault()
                    setValue('')
                    return
                  }
                }
                if (open) {
                  if (e.key === 'ArrowDown') {
                    e.preventDefault()
                    setIdx((v2) => (v2 + 1) % suggestions.length)
                    return
                  }
                  if (e.key === 'ArrowUp') {
                    e.preventDefault()
                    setIdx((v2) => (v2 - 1 + suggestions.length) % suggestions.length)
                    return
                  }
                  if (e.key === 'Enter' || e.key === 'Tab') {
                    e.preventDefault()
                    pick(suggestions[Math.min(idx, suggestions.length - 1)].name)
                    return
                  }
                  if (e.key === 'Escape') {
                    e.preventDefault()
                    setDismissedQuery(mentionQuery)
                    return
                  }
                }
                if (e.key === 'Enter' && !e.shiftKey && !(e.nativeEvent as { isComposing?: boolean }).isComposing) {
                  e.preventDefault()
                  doSend()
                }
              }}
              placeholder={
                !connected
                  ? '正在连接后端…'
                  : activeId
                    ? isGroup
                      ? '输入消息 · @成员名 点名 · / 技能 · Enter 发送'
                      : '输入消息 · / 使用技能 · Enter 发送 · Shift+Enter 换行'
                    : '请先在左侧选择或新建一个会话'
              }
              className="block max-h-48 min-h-[52px] w-full resize-none bg-transparent px-4 pb-1 pt-3.5 text-sm leading-relaxed outline-none placeholder:text-[var(--tx-faint)]"
            />
          </div>
          <div className="flex items-center gap-1 px-2 pb-2">
            <button
              onClick={() => activeId && void newSessionLike(activeId)}
              disabled={!activeId || !connected}
              title="开一个新会话：群成员/智能体与工作区配置保持不变；新会话未开始，模式仍可调整"
              className="flex h-8 w-8 items-center justify-center rounded-lg text-lg text-[var(--tx-dim)] hover:bg-[var(--hover)] disabled:opacity-40"
            >
              ＋
            </button>
            <input
              ref={fileInput}
              type="file"
              className="hidden"
              onChange={(e) => {
                void onPickFile(e.target.files?.[0])
                e.target.value = ''
              }}
            />
            <button
              onClick={() => fileInput.current?.click()}
              disabled={uploading}
              title={uploading ? '上传中…' : '发送文件 / 图片（也可把文件拖进输入框，或直接粘贴图片）'}
              className="flex h-8 w-8 items-center justify-center rounded-lg text-base text-[var(--tx-dim)] hover:bg-[var(--hover)] disabled:opacity-40"
            >
              {uploading ? '⏳' : '📎'}
            </button>
            <span className="ml-1 hidden select-none text-[10px] text-[var(--tx-faint)] md:block">Enter 发送 · Shift+Enter 换行 · / 技能</span>
            <div className="flex-1" />
            {generating && (
              <button
                onClick={stop}
                title="停止生成"
                className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-rose-600 text-white transition hover:bg-rose-500"
              >
                <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor">
                  <rect x="6" y="6" width="12" height="12" rx="2" />
                </svg>
              </button>
            )}
            <button
              onClick={doSend}
              disabled={!canSend || (!value.trim() && attachments.length === 0)}
              title="发送"
              className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-indigo-600 text-white transition enabled:hover:bg-indigo-500 disabled:cursor-not-allowed disabled:opacity-30"
            >
              <svg viewBox="0 0 24 24" className="h-4.5 w-4.5" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M12 19V5M5 12l7-7 7 7" />
              </svg>
            </button>
          </div>
        </div>
        {connected && !configured && (
          <div className="mt-1.5 text-right text-[10px] text-[var(--warn-tx)]/80">先在「设置」中配置提供商与默认模型</div>
        )}
      </div>
    </div>
  )
}
