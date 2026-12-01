import { useState } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { useStore } from '../store.ts'
import type { UiMsg } from '../store.ts'

const fmtTime = (ts: number) =>
  new Date(ts).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })

const STATE_ICON: Record<string, string> = { running: '⏳', done: '✓', error: '✗' }

function ToolCallsCard({ calls }: { calls: NonNullable<import('../../../shared/protocol.ts').MessageMeta>['toolCalls'] }) {
  if (!calls?.length) return null
  const allDone = calls.every((c) => c.state !== 'running')
  return (
    <details className={`mb-2 rounded-lg border px-3 py-2 text-xs ${allDone ? 'border-white/10 bg-black/20' : 'border-indigo-500/30 bg-indigo-500/5'}`}>
      <summary className="cursor-pointer select-none text-slate-400">
        🔧 任务执行 · {calls.length} 步{!allDone && '（进行中…）'}
      </summary>
      <ol className="mt-2 space-y-1">
        {calls.map((c, i) => (
          <li key={i} className="flex items-center gap-2 text-slate-400">
            <span className="w-4 text-center">{STATE_ICON[c.state ?? 'done'] ?? '•'}</span>
            <span className="font-mono text-[11px] text-slate-300">{c.tool}</span>
            {c.argsBrief && <span className="truncate text-[10px] text-slate-600">{c.argsBrief}</span>}
            {c.ms !== undefined && <span className="ml-auto shrink-0 text-[10px] text-slate-600">{c.ms}ms</span>}
          </li>
        ))}
      </ol>
    </details>
  )
}

/** 推理/思考过程（CLI 工作区模式）：可折叠；仍在思考且没有正文时自动展开 */
function ThinkingCard({ text, streaming }: { text: string; streaming?: boolean }) {
  return (
    <details
      open={!!streaming}
      className={`mb-2 rounded-lg border px-3 py-2 text-xs ${streaming ? 'border-sky-500/30 bg-sky-500/5' : 'border-white/10 bg-black/20'}`}
    >
      <summary className="cursor-pointer select-none text-slate-400">
        🧠 思考过程{streaming && <span className="ml-1 text-sky-400/80">（正在思考…）</span>}
      </summary>
      <div className="mt-2 max-h-72 overflow-y-auto whitespace-pre-wrap leading-relaxed text-slate-400">{text}</div>
    </details>
  )
}

/** 提问-选项块：<ask>…</ask>（只解析已闭合的，流式输出中未闭合部分仍按普通文本走） */
type Seg = { t: 'text'; v: string } | { t: 'ask'; v: string }
function splitAsk(text: string): Seg[] {
  const out: Seg[] = []
  const re = /<ask>([\s\S]*?)<\/ask>/g
  let last = 0
  for (const m of text.matchAll(re)) {
    if (m.index! > last) out.push({ t: 'text', v: text.slice(last, m.index) })
    out.push({ t: 'ask', v: m[1].trim() })
    last = m.index! + m[0].length
  }
  if (last < text.length) out.push({ t: 'text', v: text.slice(last) })
  return out
}

function AskCard({ block, disabled }: { block: string; disabled?: boolean }) {
  const send = useStore((s) => s.send)
  const [picked, setPicked] = useState<string | null>(null)
  const lines = block.split('\n').map((l) => l.trim()).filter(Boolean)
  const options: string[] = []
  const question: string[] = []
  for (const l of lines) {
    const m = /^[-·*]\s+(.*)$/.exec(l)
    if (m) options.push(m[1]!)
    else question.push(l)
  }
  if (picked !== null) {
    return (
      <div className="my-2 rounded-lg border border-indigo-500/20 bg-indigo-500/[0.04] p-3 text-xs text-slate-500">
        ❓ {question.join(' ')}
        <div className="mt-1.5">已回答：<span className="text-indigo-300">{picked}</span></div>
      </div>
    )
  }
  return (
    <div className="my-2 rounded-lg border border-indigo-500/30 bg-indigo-500/[0.06] p-3">
      <div className="mb-2 text-sm font-medium text-slate-100">❓ {question.join(' ')}</div>
      <div className="flex flex-wrap gap-1.5">
        {options.map((o) => (
          <button
            key={o}
            disabled={disabled}
            onClick={() => {
              setPicked(o)
              send(o)
            }}
            className="rounded-full border border-indigo-400/40 bg-indigo-500/10 px-3 py-1 text-xs text-indigo-200 transition hover:bg-indigo-500/30 disabled:opacity-40"
          >
            {o}
          </button>
        ))}
      </div>
      <div className="mt-1.5 text-[10px] text-slate-500">也可以点输入框自己回答</div>
    </div>
  )
}

const IMG_LINE = /^\s*!\[([^\]]*)\]\((\/uploads\/[^)\s]+)\)\s*$/

/** 所有聊天气泡里的图片都可点击放大 */
function ZoomImg({ src, alt, className }: { src?: string; alt?: string; className?: string }) {
  const openLightbox = useStore((s) => s.openLightbox)
  if (!src) return null
  return (
    <img
      src={src}
      alt={alt || '图片'}
      onClick={() => openLightbox(src)}
      title="点击查看大图"
      className={`cursor-zoom-in ${className ?? ''}`}
    />
  )
}

/** 用户气泡：整行的图片引用渲染成图，其余保持纯文本（保真） */
function UserContent({ text }: { text: string }) {
  const lines = text.split('\n')
  const images = lines
    .map((l, i) => ({ l, i }))
    .filter(({ l }) => IMG_LINE.test(l))
    .map(({ l, i }) => {
      const m = IMG_LINE.exec(l)!
      return <ZoomImg key={i} src={m[2]} alt={m[1]} className="my-1 max-h-72 rounded-lg" />
    })
  const rest = lines.filter((l) => !IMG_LINE.test(l)).join('\n')
  return (
    <>
      {rest && <span className="whitespace-pre-wrap">{rest}</span>}
      {images.length > 0 && <div className="mt-1 flex flex-col items-end gap-1">{images}</div>}
    </>
  )
}

const VBADGE: Record<string, string> = {
  yes: 'text-emerald-400 border-emerald-500/30 bg-emerald-500/10',
  ignore: 'text-slate-500 border-white/10 bg-white/[0.03]',
  error: 'text-red-400 border-red-500/30 bg-red-500/10',
}

function JudgmentLine({ m }: { m: UiMsg }) {
  const judged = (m.meta?.judgments ?? []) as { name: string; v: string; ms?: number; reason?: string }[]
  const fallback = m.meta?.fallback as string | undefined
  return (
    <div className="py-1 text-center text-[11px] text-slate-500">
      <span className="mr-1.5">👀 接话判定</span>
      {judged.map((j, i) => (
        <span
          key={i}
          title={`${j.v === 'yes' ? '想接话' : j.v === 'ignore' ? '选择忽略' : '判定失败：' + (j.reason ?? '')}${j.ms ? `（${(j.ms / 1000).toFixed(1)}s）` : ''}`}
          className={`mx-0.5 inline-block rounded border px-1.5 py-px ${VBADGE[j.v] ?? VBADGE.ignore}`}
        >
          {j.name}·{j.v === 'yes' ? '想接' : j.v === 'ignore' ? '忽略' : '失败'}
        </span>
      ))}
      {fallback && <span className="ml-1.5 text-amber-400/80">→ 由「{fallback}」兜底</span>}
    </div>
  )
}

export default function MessageItem({ m }: { m: UiMsg }) {
  if (m.senderType === 'system' || m.kind === 'system') {
    if (m.meta?.judgments) return <JudgmentLine m={m} />
    return <div className="py-1 text-center text-xs text-slate-500">{m.content}</div>
  }

  if (m.senderType === 'user') {
    const skillName = m.meta?.skill as string | undefined
    return (
      <div className="flex flex-col items-end">
        {skillName && (
          <div className="mb-1 flex items-center gap-1 rounded-full border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 text-[10px] text-amber-300">
            ⚡ 技能 · {skillName}
          </div>
        )}
        <div className="max-w-[80%] break-words rounded-2xl rounded-br-sm bg-indigo-600 px-4 py-2.5 text-white">
          <UserContent text={m.content} />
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
          {m.meta?.thinking && <ThinkingCard text={m.meta.thinking} streaming={m.streaming && !m.content} />}
          {m.meta?.toolCalls && <ToolCallsCard calls={m.meta.toolCalls} />}
          {m.streaming && !m.content && !m.meta?.thinking ? (
            <div className="flex gap-1 py-1.5">
              <span className="typing-dot" />
              <span className="typing-dot" />
              <span className="typing-dot" />
            </div>
          ) : m.content ? (
            <div className={`md prose prose-invert prose-sm max-w-none ${m.streaming ? 'cursor-blink' : ''}`}>
              {splitAsk(m.content).map((sg, i) =>
                sg.t === 'ask' ? (
                  <AskCard key={`a${i}`} block={sg.v} disabled={m.streaming} />
                ) : sg.v.trim() ? (
                  <ReactMarkdown key={`t${i}`} remarkPlugins={[remarkGfm]} components={{ img: ZoomImg as any }}>
                    {sg.v}
                  </ReactMarkdown>
                ) : null,
              )}
            </div>
          ) : null}
          {m.errorText && (
            <div className="mt-2 rounded-md bg-red-500/10 px-3 py-2 text-xs leading-relaxed text-red-400">
              生成失败：{m.errorText}
              {!m.streaming && (
                <button
                  onClick={() => useStore.getState().retry()}
                  className="ml-3 rounded border border-red-400/40 px-2 py-0.5 text-[11px] text-red-300 hover:bg-red-500/20"
                >
                  重试
                </button>
              )}
            </div>
          )}
          {m.meta?.stopped && <div className="mt-1 text-[10px] text-slate-500">（已停止生成）</div>}
        </div>
        {m.meta?.model && <div className="mt-0.5 text-[10px] text-slate-600">{m.meta.model}</div>}
      </div>
    </div>
  )
}
