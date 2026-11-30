import { useRef, useState } from 'react'
import { useStore } from '../store.ts'

export default function Composer() {
  const [value, setValue] = useState('')
  const ta = useRef<HTMLTextAreaElement>(null)
  const send = useStore((s) => s.send)
  const stop = useStore((s) => s.stop)
  const generating = useStore((s) => s.generating)
  const connected = useStore((s) => s.connected)
  const activeId = useStore((s) => s.activeId)
  const settings = useStore((s) => s.settings)
  const providers = useStore((s) => s.providers)

  const configured = providers.length > 0 && Boolean(settings.defaultProviderId) && Boolean(settings.defaultModelId)
  const canSend = Boolean(activeId) && connected && configured && !generating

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
    <div className="border-t border-white/5 bg-[#0d1117] px-4 py-3">
      <div className="mx-auto flex max-w-3xl items-end gap-2">
        <textarea
          ref={ta}
          value={value}
          rows={1}
          onChange={(e) => {
            setValue(e.target.value)
            autoResize()
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !(e.nativeEvent as { isComposing?: boolean }).isComposing) {
              e.preventDefault()
              doSend()
            }
          }}
          placeholder={
            !connected
              ? '正在连接后端…'
              : activeId
                ? '输入消息 · Enter 发送 · Shift+Enter 换行'
                : '请先在左侧选择或新建一个会话'
          }
          className="max-h-40 flex-1 resize-none rounded-xl border border-white/10 bg-white/5 px-4 py-2.5 leading-relaxed outline-none placeholder:text-slate-600 focus:border-indigo-500/50"
        />
        {generating ? (
          <button
            onClick={stop}
            className="h-10 rounded-xl bg-red-600/90 px-4 font-medium text-white hover:bg-red-500"
          >
            停止
          </button>
        ) : (
          <button
            onClick={doSend}
            disabled={!canSend || !value.trim()}
            className="h-10 rounded-xl bg-indigo-600 px-4 font-medium text-white enabled:hover:bg-indigo-500 disabled:cursor-not-allowed disabled:opacity-40"
          >
            发送
          </button>
        )}
      </div>
      {connected && !configured && (
        <div className="mx-auto mt-1.5 max-w-3xl text-right text-[10px] text-amber-400/80">
          先在「设置」中配置提供商与默认模型
        </div>
      )}
    </div>
  )
}
