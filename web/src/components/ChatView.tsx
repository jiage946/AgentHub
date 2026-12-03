import { useEffect, useRef, useState } from 'react'
import { useStore } from '../store.ts'
import { USER_MEMBER } from '../../../shared/protocol.ts'
import type { UiMsg } from '../store.ts'
import MessageItem from './MessageItem.tsx'
import ApprovalCard from './ApprovalCard.tsx'
import BgTasksPanel from './BgTasksPanel.tsx'
import SchedulesPanel from './SchedulesPanel.tsx'
import LanePanel from './LanePanel.tsx'
import { FileViewerPanel } from './FileViewer.tsx'
import Composer from './Composer.tsx'
import GroupDrawer from './GroupDrawer.tsx'

// 稳定引用：selector 每次返回新数组会让 zustand(v5) 陷入无限重渲染（黑屏根因）
const NO_MSGS: UiMsg[] = []

export default function ChatView() {
  const conversations = useStore((s) => s.conversations)
  const activeId = useStore((s) => s.activeId)
  const messages = useStore((s) => (s.activeId ? (s.messages[s.activeId] ?? NO_MSGS) : NO_MSGS))
  const approvals = useStore((s) => s.approvals)
  const providers = useStore((s) => s.providers)
  const settings = useStore((s) => s.settings)
  const setView = useStore((s) => s.setView)
  const [showGroup, setShowGroup] = useState(false)

  const conv = conversations.find((c) => c.id === activeId)
  const isGroup = conv?.kind === 'group'
  const scroller = useRef<HTMLDivElement>(null)
  const stickToBottom = useRef(true)

  // 切换会话时收起群设置抽屉
  useEffect(() => {
    setShowGroup(false)
  }, [activeId])

  useEffect(() => {
    if (stickToBottom.current && scroller.current) {
      scroller.current.scrollTop = scroller.current.scrollHeight
    }
  }, [messages, activeId])

  const onScroll = () => {
    const el = scroller.current
    if (!el) return
    stickToBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 160
  }

  const notConfigured = providers.length === 0 || !settings.defaultProviderId || !settings.defaultModelId

  return (
    <div className="flex min-h-0 flex-1">
      <div className="flex min-w-0 flex-1 flex-col">
      <header className="flex items-baseline gap-3 border-b border-[var(--line-soft)] bg-[var(--bg-side)] px-5 py-3">
        <div className="font-semibold">{conv?.title ?? 'Agent Hub'}</div>
        <div className="truncate text-xs text-[var(--tx-mute)]">
          {conv?.members.map((m) => (m.agentId === USER_MEMBER ? '我' : m.name)).join('、')}
        </div>
        <div className="ml-auto flex shrink-0 items-center gap-2">
          {conv && <BgTasksPanel conversationId={conv.id} />}
          {conv && <SchedulesPanel conversationId={conv.id} />}
          {conv && conv.kind === 'dm' && <LanePanel conversationId={conv.id} />}
          {conv && (
            <a
              href={`/api/conversations/${conv.id}/export`}
              className="rounded-md border border-[var(--line)] px-2.5 py-1 text-xs text-[var(--tx-dim)] hover:bg-[var(--hover)]"
              title="导出为 Markdown 文件"
            >
              ⬇ 导出
            </a>
          )}
          {isGroup && conv?.group?.taskMode && (
            <span
              title="任务群：@提及驱动 + 流程闭环纪律已启用"
              className="rounded-md border border-emerald-500/40 bg-emerald-500/10 px-2 py-1 text-xs text-[var(--ok-tx)]"
            >
              📋 任务群
            </span>
          )}
          {isGroup && (
            <button
              onClick={() => setShowGroup((v) => !v)}
              title="群设置"
              className={`rounded-md border px-2.5 py-1 text-xs ${
                showGroup
                  ? 'border-indigo-500/50 bg-indigo-500/20 text-[var(--accent-tx)]'
                  : 'border-[var(--line)] text-[var(--tx-dim)] hover:bg-[var(--hover)]'
              }`}
            >
              ⚙ 群设置
            </button>
          )}
        </div>
      </header>

      {notConfigured && (
        <div className="flex items-center gap-3 border-b border-amber-500/20 bg-amber-500/10 px-5 py-2.5 text-[var(--warn-tx)]">
          <span>还没有配置模型：先添加一个 OpenAI 兼容的提供商（DeepSeek / OpenAI / Ollama 等）并设为默认。</span>
          <button
            onClick={() => setView('settings')}
            className="ml-auto shrink-0 rounded-md bg-amber-500/20 px-3 py-1 hover:bg-amber-500/30"
          >
            去设置
          </button>
        </div>
      )}

      <div ref={scroller} onScroll={onScroll} className="flex-1 overflow-y-auto px-4 py-5">
        {messages.length === 0 ? (
          <div className="mx-auto mt-24 max-w-md select-none text-center text-[var(--tx-mute)]">
            <div className="text-4xl">👋</div>
            <div className="mt-3 text-base text-[var(--tx-dim)]">开始对话吧</div>
            <div className="mt-1 text-xs">配置好模型后即可与智能体流式对话。</div>
          </div>
        ) : (
          <div className="mx-auto flex max-w-[1536px] flex-col gap-4">
            {messages.map((m) => {
              const pending = Object.values(approvals).filter((a) => a.messageId === m.id)
              return (
                <div key={m.id} className="flex flex-col gap-2">
                  <MessageItem m={m} />
                  {pending.map((a) => (
                    <ApprovalCard key={a.approvalId} a={a} />
                  ))}
                </div>
              )
            })}
          </div>
        )}
      </div>

        <Composer />
      </div>
      {conv && isGroup && showGroup && <GroupDrawer conv={conv} />}
      <FileViewerPanel />
    </div>
  )
}
