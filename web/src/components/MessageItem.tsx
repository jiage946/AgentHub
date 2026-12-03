import { useMemo, useRef, useState, type ReactNode } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { useStore } from '../store.ts'
import { useLongPress, mentionAgent } from '../useLongPress.ts'
import { linkifyFiles, splitWithChips, SmartAnchor, FileViewerPanel, FileChip, GameCard, copyText } from './FileViewer.tsx'
import { MdP } from './md.tsx'
import type { UiMsg } from '../store.ts'

const fmtTime = (ts: number) =>
  new Date(ts).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })

const STATE_ICON: Record<string, string> = { running: '⏳', done: '✓', error: '✗' }

function ToolCallsCard({ calls }: { calls: NonNullable<import('../../../shared/protocol.ts').MessageMeta>['toolCalls'] }) {
  const openConv = useStore((s) => s.openConv)
  const setView = useStore((s) => s.setView)
  const newDm = useStore((s) => s.newDm)
  // 默认收起（列表长不刷屏，进行中状态在标题行可见）；用户手动开合后始终尊重用户
  const [manual, setManual] = useState<boolean | null>(null)
  if (!calls?.length) return null
  const allDone = calls.every((c) => c.state !== 'running')
  return (
    <details
      className={`mb-2 rounded-lg border px-3 py-2 text-xs ${allDone ? 'border-[var(--line)] bg-[var(--sunk)]' : 'border-indigo-500/30 bg-indigo-500/5'}`}
      open={manual ?? false}
      onToggle={(e) => setManual((e.target as HTMLDetailsElement).open)}
    >
      <summary className="cursor-pointer select-none text-[var(--tx-dim)]">
        🔧 任务执行 · {calls.length} 步{!allDone && '（进行中…）'}
      </summary>
      <ol className="mt-2 space-y-1">
        {calls.map((c, i) => (
          <li key={i} className="flex items-center gap-2 text-[var(--tx-dim)]">
            <span className="w-4 text-center">{STATE_ICON[c.state ?? 'done'] ?? '•'}</span>
            <span className="font-mono text-[11px] text-[var(--tx)]">{c.tool}</span>
            {c.argsBrief && <span className="truncate text-[10px] text-[var(--tx-faint)]">{c.argsBrief}</span>}
            {c.created && (
              <button
                onClick={() => {
                  if (c.created!.kind === 'conversation') {
                    setView('chat')
                    void openConv(c.created!.id)
                  } else {
                    void newDm(c.created!.id)
                  }
                }}
                className="shrink-0 rounded-full border border-indigo-400/40 bg-indigo-500/15 px-2 py-0.5 text-[10px] text-[var(--accent-tx)] hover:bg-indigo-500/25"
              >
                💬 去聊天「{c.created.name}」→
              </button>
            )}
            {c.ms !== undefined && <span className="ml-auto shrink-0 text-[10px] text-[var(--tx-faint)]">{c.ms}ms</span>}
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
      className={`mb-2 rounded-lg border px-3 py-2 text-xs ${streaming ? 'border-sky-500/30 bg-sky-500/5' : 'border-[var(--line)] bg-[var(--sunk)]'}`}
    >
      <summary className="cursor-pointer select-none text-[var(--tx-dim)]">
        🧠 思考过程{streaming && <span className="ml-1 text-[var(--accent-tx)]/80">（正在思考…）</span>}
      </summary>
      <div className="mt-2 max-h-72 overflow-y-auto whitespace-pre-wrap leading-relaxed text-[var(--tx-dim)]">{text}</div>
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

interface ParsedAsk {
  question: string
  options: string[]
}
function parseAsk(block: string): ParsedAsk {
  const lines = block.split('\n').map((l) => l.trim()).filter(Boolean)
  const options: string[] = []
  const question: string[] = []
  for (const l of lines) {
    const m = /^[-·*]\s+(.*)$/.exec(l)
    if (m) options.push(m[1]!)
    else question.push(l)
  }
  return { question: question.join(' '), options }
}

/** 单题：点选项直接发送；多题：逐题点选（可改），选齐后合成一条发送。群聊里自动 @提问者（否则 @ 触发模式的群不会回应） */
function AskGroup({ blocks, disabled, asker }: { blocks: string[]; disabled?: boolean; asker?: string }) {
  const send = useStore((s) => s.send)
  const conversations = useStore((s) => s.conversations)
  const activeId = useStore((s) => s.activeId)
  const isGroup = conversations.find((c) => c.id === activeId)?.kind === 'group'
  const sendAnswer = (text: string) => send(isGroup && asker ? `@${asker} ${text}` : text)
  const parsed = useMemo(() => blocks.map(parseAsk), [blocks])
  const single = parsed.length === 1
  const [picks, setPicks] = useState<(string | null)[]>(() => parsed.map(() => null))
  const [sent, setSent] = useState(false)
  const allPicked = picks.every((p) => p !== null)

  const click = (qi: number, opt: string) => {
    if (disabled || sent) return
    if (single) {
      setPicks([opt])
      setSent(true)
      sendAnswer(opt)
      return
    }
    setPicks((prev) => {
      const next = [...prev]
      next[qi] = next[qi] === opt ? null : opt
      return next
    })
  }

  const sendAll = () => {
    if (!allPicked || disabled) return
    const combined = parsed.map((q, i) => `${i + 1}. ${q.question}：${picks[i]}`).join('\n')
    setSent(true)
    sendAnswer(combined)
  }

  return (
    <div className="my-2">
      {parsed.map((q, qi) => (
        <div key={qi} className="mb-2 rounded-lg border border-indigo-500/30 bg-indigo-500/[0.06] p-3">
          <div className="mb-2 text-sm font-medium text-[var(--tx)]">
            {!single && <span className="mr-1 text-[var(--accent-tx)]">{qi + 1}.</span>}❓ {q.question}
          </div>
          <div className="flex flex-wrap gap-1.5">
            {q.options.map((o) => {
              const chosen = picks[qi] === o
              return (
                <button
                  key={o}
                  disabled={disabled || sent}
                  onClick={() => click(qi, o)}
                  className={`rounded-full border px-3 py-1 text-xs transition disabled:opacity-50 ${
                    chosen
                      ? 'border-indigo-400 bg-indigo-500 text-white'
                      : 'border-indigo-400/40 bg-indigo-500/10 text-[var(--accent-tx)] hover:bg-indigo-500/30'
                  }`}
                >
                  {o}
                </button>
              )
            })}
          </div>
          {sent && <div className="mt-2 text-[11px] text-[var(--tx-mute)]">已回答：<span className="text-[var(--accent-tx)]">{picks[qi]}</span></div>}
        </div>
      ))}
      {!single && !sent && (
        <div className="flex items-center gap-2 px-1">
          <button
            disabled={!allPicked || disabled}
            onClick={sendAll}
            className="rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white transition hover:bg-indigo-500 disabled:opacity-40"
          >
            {allPicked ? '发送回答' : `已选 ${picks.filter(Boolean).length}/${parsed.length}（选完可发送）`}
          </button>
          <span className="text-[10px] text-[var(--tx-mute)]">也可以点输入框自己回答</span>
        </div>
      )}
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
  // 文件/游戏 markdown 链接（[名](/uploads/…) / [名](/games/…/web/…)）渲染为可点卡片，而不是裸文本
  const renderRest = (t: string): ReactNode[] => {
    const out: React.ReactNode[] = []
    let last = 0
    let k = 0
    for (const m of t.matchAll(/\[([^\]\n]+)\]\((\/(?:uploads|games)\/[^)\s]+)\)/g)) {
      if (m.index! > last) out.push(...splitWithChips(t.slice(last, m.index)))
      let label = m[1]
      try {
        label = decodeURIComponent(label)
      } catch {
        /* keep */
      }
      const gm = m[2].startsWith('/games/') && decodeURIComponent(m[2]).split('?')[0].match(/^\/games\/(\/?.+?)\/web\/.*$/)
      if (gm) {
        const dir = gm[1].startsWith('/') ? gm[1] : '/' + gm[1]
        out.push(<GameCard key={`gc${k++}`} dir={dir} name={label} />)
      } else {
        out.push(<FileChip key={`fl${k++}`} absPath={m[2]} name={label} onBubble />)
      }
      last = m.index! + m[0].length
    }
    if (last < t.length) out.push(...splitWithChips(t.slice(last)))
    return out
  }
  return (
    <>
      {rest && <span className="whitespace-pre-wrap">{renderRest(rest)}</span>}
      {images.length > 0 && <div className="mt-1 flex flex-col items-end gap-1">{images}</div>}
    </>
  )
}

const VBADGE: Record<string, string> = {
  yes: 'text-[var(--ok-tx)] border-emerald-500/30 bg-emerald-500/10',
  ignore: 'text-[var(--tx-mute)] border-[var(--line)] bg-[var(--hover)]',
  error: 'text-[var(--danger-tx)] border-red-500/30 bg-red-500/10',
}

function JudgmentLine({ m }: { m: UiMsg }) {
  const judged = (m.meta?.judgments ?? []) as { name: string; v: string; ms?: number; reason?: string }[]
  const fallback = m.meta?.fallback as string | undefined
  return (
    <div className="py-1 text-center text-[11px] text-[var(--tx-mute)]">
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
      {fallback && <span className="ml-1.5 text-[var(--warn-tx)]/80">→ 由「{fallback}」兜底</span>}
    </div>
  )
}

/** 代码块：带边框 + 右上角复制按钮 */
function CodeBlock(props: any) {
  const ref = useRef<HTMLPreElement>(null)
  const showToast = useStore((st) => st.showToast)
  const [done, setDone] = useState(false)
  return (
    <span className="relative my-2 block">
      <pre {...props} ref={ref} className="overflow-x-auto rounded-lg border border-[var(--line)] bg-[var(--inset)] p-3 pr-14 text-xs leading-relaxed" />
      <button
        onClick={() => {
          const t = (ref.current?.innerText ?? '').replace(/\n+$/, '')
          void copyText(t).then((ok) => {
            showToast(ok ? '代码已复制' : '复制失败', ok ? 'info' : 'error')
            if (ok) {
              setDone(true)
              setTimeout(() => setDone(false), 1200)
            }
          })
        }}
        title="复制代码"
        className="absolute right-1.5 top-1.5 rounded border border-[var(--line)] bg-[var(--inset)] px-1.5 py-0.5 text-[10px] text-[var(--tx)] hover:bg-[var(--hover2)]"
      >
        {done ? '✓' : '⧉'}
      </button>
    </span>
  )
}

function CopyBtn({ text }: { text: string }) {
  const showToast = useStore((st) => st.showToast)
  const [done, setDone] = useState(false)
  return (
    <button
      onClick={() => {
        void copyText(text).then((ok) => {
          showToast(ok ? '已复制' : '复制失败', ok ? 'info' : 'error')
          if (ok) {
            setDone(true)
            setTimeout(() => setDone(false), 1200)
          }
        })
      }}
      title="复制这条消息"
      className="rounded px-1 py-0.5 text-[10px] text-[var(--tx-faint)] hover:bg-[var(--hover)] hover:text-[var(--tx)]"
    >
      {done ? '✓ 已复制' : '⧉ 复制'}
    </button>
  )
}

function BgNoticeCard({ bg }: { bg: NonNullable<import('../../../shared/protocol.ts').MessageMeta>['bg'] & object }) {
  const [open, setOpen] = useState(false)
  const icon = bg.st === 'done' ? '✅' : bg.st === 'timeout' ? '⏰' : '❌'
  const stateText = bg.st === 'done' ? '完成' : bg.st === 'timeout' ? '超时终止' : `失败 (exit ${bg.exit ?? '?'})`
  const border = bg.st === 'done' ? 'border-emerald-500/25' : bg.st === 'timeout' ? 'border-amber-500/25' : 'border-red-500/25'
  const iconColor = bg.st === 'done' ? 'text-[var(--ok-tx)]' : bg.st === 'timeout' ? 'text-[var(--warn-tx)]' : 'text-[var(--danger-tx)]'
  return (
    <div className={`mx-auto my-1.5 w-full max-w-lg rounded-xl border ${border} bg-[var(--raise)] px-3 py-2.5`}>
      <button onClick={() => bg.tail && setOpen((v) => !v)} className="flex w-full items-center gap-2 text-left">
        <span className={`shrink-0 text-sm ${iconColor}`}>{icon}</span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-xs font-medium text-[var(--tx)]">{bg.label}</span>
          <span className="block text-[10px] text-[var(--tx-mute)]">
            后台任务{stateText} · {bg.secs}s · 提交人 {bg.by}
          </span>
        </span>
        {bg.tail ? <span className="shrink-0 text-[10px] text-[var(--tx-mute)]">{open ? '收起 ▲' : '详情 ▼'}</span> : null}
      </button>
      {open && bg.tail ? (
        <pre className="mt-2 max-h-56 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-[var(--inset)] p-2 font-mono text-[10px] leading-relaxed text-[var(--tx-dim)]">{bg.tail}</pre>
      ) : null}
    </div>
  )
}

export default function MessageItem({ m }: { m: UiMsg }) {
  const isGroup = useStore((s) => s.conversations.find((c) => c.id === s.activeId)?.kind === 'group')
  const openConv = useStore((s) => s.openConv)
  const setView = useStore((s) => s.setView)
  const newDm = useStore((s) => s.newDm)
  const avatarLongPress = useLongPress(() => mentionAgent(m.agentName || '智能体'))
  if (m.senderType === 'system' || m.kind === 'system') {
    if (m.meta?.judgments) return <JudgmentLine m={m} />
    if (m.meta?.bg) return <BgNoticeCard bg={m.meta.bg} />
    const jump = m.meta?.jump
    return (
      <div className="flex flex-col items-center py-1">
        <div className="text-center text-xs text-[var(--tx-mute)]">{m.content}</div>
        {jump && (
          <button
            onClick={() => {
              if (jump.kind === 'conversation') {
                setView('chat')
                void openConv(jump.id)
              } else {
                void newDm(jump.id)
              }
            }}
            className="mt-1 rounded-full border border-indigo-400/40 bg-indigo-500/15 px-3 py-1 text-xs text-[var(--accent-tx)] transition-colors hover:bg-indigo-500/25"
          >
            💬 去聊天「{jump.name}」→
          </button>
        )}
      </div>
    )
  }

  if (m.senderType === 'user') {
    const skillNames: string[] = m.meta?.skills?.length ? m.meta.skills : m.meta?.skill ? [m.meta.skill] : []
    return (
      <div className="flex flex-col items-end">
        {(skillNames.length > 0 || m.meta?.scheduled) && (
          <div className="mb-1 flex flex-wrap items-center justify-end gap-1">
            {m.meta?.scheduled && (
              <div className="flex items-center gap-1 rounded-full border border-sky-500/30 bg-sky-500/10 px-2 py-0.5 text-[10px] text-sky-600 dark:text-sky-300" title={`定时任务规则：${m.meta.scheduled.spec}${m.meta.scheduled.by ? `\n创建者：${m.meta.scheduled.by}` : ''}`}>
                ⏰ 定时任务{m.meta.scheduled.by ? ` · ${m.meta.scheduled.by}` : ''}
              </div>
            )}
            {skillNames.map((sn) => (
              <div key={sn} className="flex items-center gap-1 rounded-full border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 text-[10px] text-[var(--warn-tx)]">
                ⚡ 技能 · {sn}
              </div>
            ))}
          </div>
        )}
        <div className="max-w-[80%] break-words rounded-2xl rounded-br-sm bg-indigo-600 px-4 py-2.5 text-white">
          <UserContent text={m.content} />
        </div>
        <div className="mt-1 flex items-center gap-2 text-[10px] text-[var(--tx-faint)]">
          <span>{fmtTime(m.createdAt)}</span>
          <CopyBtn text={m.content} />
        </div>
      </div>
    )
  }

  return (
    <div className="flex items-start gap-3">
      <div
        {...(isGroup ? avatarLongPress : {})}
        title={isGroup ? '长按：@ 提及 TA' : undefined}
        className={`flex h-8 w-8 shrink-0 select-none items-center justify-center rounded-full bg-[var(--hover2)] text-base ${isGroup ? 'cursor-pointer active:scale-90' : ''} transition-transform`}
      >
        {m.agentAvatar ?? '🤖'}
      </div>
      <div className="min-w-0 max-w-[85%] flex-1">
        <div className="mb-0.5 flex items-baseline gap-2">
          <span className="text-xs font-medium text-[var(--tx-dim)]">{m.agentName ?? '智能体'}</span>
          <span className="text-[10px] text-[var(--tx-faint)]">{fmtTime(m.createdAt)}</span>
          {!m.streaming && m.content ? <CopyBtn text={m.content} /> : null}
        </div>
        <div className="rounded-2xl rounded-tl-sm bg-[var(--bg-pop)] px-4 py-2.5">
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
              {(() => {
                const segs = splitAsk(m.content)
                const askBlocks = segs.filter((x) => x.t === 'ask').map((x) => x.v)
                let askPlaced = false
                return segs.map((sg, i) =>
                  sg.t === 'ask' ? (askPlaced ? null : ((askPlaced = true), <AskGroup key={`a${i}`} blocks={askBlocks} disabled={m.streaming} asker={m.agentName ?? undefined} />)) : sg.v.trim() ? (
                  <ReactMarkdown key={`t${i}`} remarkPlugins={[remarkGfm]} urlTransform={(u) => u} components={{ img: ZoomImg as any, a: SmartAnchor as any, pre: CodeBlock as any, p: MdP as any }}>
                    {linkifyFiles(sg.v)}
                  </ReactMarkdown>
                ) : null,
                )
              })()}
            </div>
          ) : null}
          {m.errorText && (
            <div className="mt-2 rounded-md bg-red-500/10 px-3 py-2 text-xs leading-relaxed text-[var(--danger-tx)]">
              生成失败：{m.errorText}
              {!m.streaming && (
                <button
                  onClick={() => useStore.getState().retry()}
                  className="ml-3 rounded border border-red-400/40 px-2 py-0.5 text-[11px] text-[var(--danger-tx)] hover:bg-red-500/20"
                >
                  重试
                </button>
              )}
            </div>
          )}
          {m.meta?.stopped && <div className="mt-1 text-[10px] text-[var(--tx-mute)]">（已停止生成）</div>}
        </div>
        {(() => {
          const viaCli = typeof m.meta?.provider === 'string' && String(m.meta.provider).startsWith('cli:')
          const label = viaCli ? m.meta?.model : (m.meta?.provider || m.meta?.model)
          return label ? <div className="mt-0.5 text-[10px] text-[var(--tx-faint)]">{label}</div> : null
        })()}
      </div>
    </div>
  )
}
