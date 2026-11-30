import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import type { UiMsg } from '../store.ts'

const fmtTime = (ts: number) =>
  new Date(ts).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })

export default function MessageItem({ m }: { m: UiMsg }) {
  if (m.senderType === 'system' || m.kind === 'system') {
    return <div className="py-1 text-center text-xs text-slate-500">{m.content}</div>
  }

  if (m.senderType === 'user') {
    return (
      <div className="flex flex-col items-end">
        <div className="max-w-[80%] whitespace-pre-wrap break-words rounded-2xl rounded-br-sm bg-indigo-600 px-4 py-2.5 text-white">
          {m.content}
        </div>
        <div className="mt-1 text-[10px] text-slate-600">{fmtTime(m.createdAt)}</div>
      </div>
    )
  }

  return (
    <div className="flex items-start gap-3">
      <div className="flex h-8 w-8 shrink-0 select-none items-center justify-center rounded-full bg-white/10 text-base">
        {m.agentAvatar ?? '🤖'}
      </div>
      <div className="min-w-0 max-w-[85%] flex-1">
        <div className="mb-0.5 flex items-baseline gap-2">
          <span className="text-xs font-medium text-slate-400">{m.agentName ?? '智能体'}</span>
          <span className="text-[10px] text-slate-600">{fmtTime(m.createdAt)}</span>
        </div>
        <div className="rounded-2xl rounded-tl-sm bg-[#161b24] px-4 py-2.5">
          {m.streaming && !m.content ? (
            <div className="flex gap-1 py-1.5">
              <span className="typing-dot" />
              <span className="typing-dot" />
              <span className="typing-dot" />
            </div>
          ) : (
            <div className={`md prose prose-invert prose-sm max-w-none ${m.streaming ? 'cursor-blink' : ''}`}>
              <ReactMarkdown remarkPlugins={[remarkGfm]}>{m.content}</ReactMarkdown>
            </div>
          )}
          {m.errorText && (
            <div className="mt-2 rounded-md bg-red-500/10 px-3 py-2 text-xs leading-relaxed text-red-400">
              生成失败：{m.errorText}
            </div>
          )}
          {m.meta?.stopped && <div className="mt-1 text-[10px] text-slate-500">（已停止生成）</div>}
        </div>
        {m.meta?.model && <div className="mt-0.5 text-[10px] text-slate-600">{m.meta.model}</div>}
      </div>
    </div>
  )
}
