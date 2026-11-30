import { useMemo, useRef, useState } from 'react'
import { useStore } from '../store.ts'
import { USER_MEMBER } from '../../../shared/protocol.ts'

export default function Composer() {
  const [value, setValue] = useState('')
  const [dismissedQuery, setDismissedQuery] = useState<string | null>(null)
  const [idx, setIdx] = useState(0)
  const ta = useRef<HTMLTextAreaElement>(null)
  const send = useStore((s) => s.send)
  const stop = useStore((s) => s.stop)
  const generating = useStore((s) => s.generating)
  const connected = useStore((s) => s.connected)
  const activeId = useStore((s) => s.activeId)
  const conversations = useStore((s) => s.conversations)
  const settings = useStore((s) => s.settings)
  const providers = useStore((s) => s.providers)

  const conv = conversations.find((c) => c.id === activeId)
  const isGroup = conv?.kind === 'group'
  const botMembers = useMemo(
    () => (isGroup ? (conv?.members ?? []).filter((m) => m.agentId !== USER_MEMBER) : []),
    [isGroup, conv?.members],
  )

  const configured = providers.length > 0 && Boolean(settings.defaultProviderId) && Boolean(settings.defaultModelId)
  // 允许生成中继续发送：消息进服务端队列按序处理
  const canSend = Boolean(activeId) && connected && configured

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
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`
  }

  const doSend = () => {
    const text = value.trim()
    if (!text || !canSend) return
    send(text)
    setValue('')
    requestAnimationFrame(autoResize)
  }

  return (
    <div className="relative border-t border-white/5 bg-[#0d1117] px-4 py-3">
      <div className="mx-auto flex max-w-3xl items-end gap-2">
        <div className="relative flex-1">
          {open && (
            <div className="absolute bottom-full left-0 z-30 mb-2 w-64 overflow-hidden rounded-lg border border-white/10 bg-[#161b24] shadow-xl">
              {suggestions.map((m, i) => (
                <button
                  key={m.agentId}
                  onMouseDown={(e) => {
                    e.preventDefault()
                    pick(m.name)
                  }}
                  className={`flex w-full items-center gap-2 px-3 py-2 text-left ${i === idx ? 'bg-indigo-500/20' : 'hover:bg-white/5'}`}
                >
                  <span className="select-none">{m.avatar}</span>
                  <span className="truncate">{m.name}</span>
                </button>
              ))}
            </div>
          )}
          <textarea
            ref={ta}
            value={value}
            rows={1}
            onChange={(e) => {
              setValue(e.target.value)
              setIdx(0)
              autoResize()
            }}
            onKeyDown={(e) => {
              if (open) {
                if (e.key === 'ArrowDown') {
                  e.preventDefault()
                  setIdx((i) => (i + 1) % suggestions.length)
                  return
                }
                if (e.key === 'ArrowUp') {
                  e.preventDefault()
                  setIdx((i) => (i - 1 + suggestions.length) % suggestions.length)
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
                    ? '输入消息 · @成员名 点名 · Enter 发送'
                    : '输入消息 · Enter 发送 · Shift+Enter 换行'
                  : '请先在左侧选择或新建一个会话'
            }
            className="max-h-40 w-full resize-none rounded-xl border border-white/10 bg-white/5 px-4 py-2.5 leading-relaxed outline-none placeholder:text-slate-600 focus:border-indigo-500/50"
          />
        </div>
        <div className="flex items-center gap-2">
          {generating && (
            <button
              onClick={stop}
              title="停止当前回复并清空排队"
              className="h-10 rounded-xl bg-red-600/90 px-3 font-medium text-white hover:bg-red-500"
            >
              停止
            </button>
          )}
          <button
            onClick={doSend}
            disabled={!canSend || !value.trim()}
            className="h-10 rounded-xl bg-indigo-600 px-4 font-medium text-white enabled:hover:bg-indigo-500 disabled:cursor-not-allowed disabled:opacity-40"
          >
            发送
          </button>
        </div>
      </div>
      {connected && !configured && (
        <div className="mx-auto mt-1.5 max-w-3xl text-right text-[10px] text-amber-400/80">
          先在「设置」中配置提供商与默认模型
        </div>
      )}
    </div>
  )
}
