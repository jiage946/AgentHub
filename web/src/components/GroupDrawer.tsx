import { useState } from 'react'
import { useStore } from '../store.ts'
import { USER_MEMBER } from '../../../shared/protocol.ts'
import type { ConversationDto } from '../../../shared/protocol.ts'

const btnGhost = 'rounded-lg border border-white/10 px-2.5 py-1 text-xs text-slate-300 hover:bg-white/5'
const inputCls =
  'w-full rounded-md border border-white/10 bg-black/30 px-2 py-1.5 text-xs outline-none focus:border-indigo-500/50'

export default function GroupDrawer({ conv }: { conv: ConversationDto }) {
  const agents = useStore((s) => s.agents)
  const inviteMember = useStore((s) => s.inviteMember)
  const kickMember = useStore((s) => s.kickMember)
  const updateGroup = useStore((s) => s.updateGroup)
  const stop = useStore((s) => s.stop)
  const [invitePick, setInvitePick] = useState('')

  const memberIds = new Set(conv.members.map((m) => m.agentId))
  const candidates = agents.filter((a) => !memberIds.has(a.id))
  const settings = conv.group ?? { mode: 'mention' as const, maxRounds: 2, allowHandoff: true }

  return (
    <aside className="flex w-60 shrink-0 flex-col border-l border-white/5 bg-[#0e1218]">
      <div className="border-b border-white/5 px-4 py-3 font-semibold text-xs text-slate-400">群设置</div>
      <div className="flex-1 space-y-4 overflow-y-auto p-3 text-xs">
        <div>
          <div className="mb-1 text-slate-500">群名称</div>
          <input
            className={inputCls}
            defaultValue={conv.title ?? ''}
            maxLength={40}
            onBlur={(e) => {
              const v = e.target.value.trim()
              if (v && v !== conv.title) void updateGroup(conv.id, { title: v })
            }}
          />
        </div>

        <div>
          <div className="mb-1.5 text-slate-500">成员（{conv.members.length}）</div>
          <div className="space-y-1">
            {conv.members.map((m) => (
              <div key={m.agentId} className="group flex items-center gap-2 rounded-md px-1 py-1 hover:bg-white/5">
                <span className="select-none text-base">{m.avatar}</span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate">{m.name}</span>
                  {m.agentId !== USER_MEMBER && (
                    <span className="block truncate text-[10px] text-slate-600">
                      {agents.find((a) => a.id === m.agentId)?.tagline}
                    </span>
                  )}
                </span>
                {m.agentId !== USER_MEMBER && (
                  <button
                    title="移出群聊"
                    onClick={() => {
                      if (window.confirm(`把「${m.name}」移出群聊？`)) void kickMember(conv.id, m.agentId)
                    }}
                    className="hidden text-slate-500 hover:text-red-400 group-hover:block"
                  >
                    ✕
                  </button>
                )}
              </div>
            ))}
          </div>
        </div>

        <div>
          <div className="mb-1 text-slate-500">邀请智能体</div>
          <div className="flex gap-1.5">
            <select className={`${inputCls} flex-1`} value={invitePick} onChange={(e) => setInvitePick(e.target.value)}>
              <option value="">（选择）</option>
              {candidates.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.avatar} {a.name}
                </option>
              ))}
            </select>
            <button
              className={btnGhost}
              disabled={!invitePick}
              onClick={() => {
                if (invitePick) void inviteMember(conv.id, invitePick)
                setInvitePick('')
              }}
            >
              邀请
            </button>
          </div>
        </div>

        <div>
          <div className="mb-1 text-slate-500">驱动模式</div>
          <label className="flex cursor-pointer items-center gap-1.5 py-0.5">
            <input
              type="radio"
              name={`mode-${conv.id}`}
              checked={settings.mode === 'mention'}
              onChange={() => {
                void updateGroup(conv.id, { mode: 'mention' })
                stop() // 立即打断进行中的自动接话链
              }}
            />
            @提及（点名才回答）
          </label>
          <label className="flex cursor-pointer items-center gap-1.5 py-0.5">
            <input
              type="radio"
              name={`mode-${conv.id}`}
              checked={settings.mode === 'auto'}
              onChange={() => void updateGroup(conv.id, { mode: 'auto' })}
            />
            自动接话（成员各自决定）
          </label>
        </div>

        <div>
          <div className="mb-1 text-slate-500">连锁轮次上限</div>
          <label className="flex cursor-pointer items-center gap-1.5 py-0.5 text-xs">
            <input
              type="checkbox"
              checked={settings.maxRounds <= 0}
              onChange={(e) => void updateGroup(conv.id, { maxRounds: e.target.checked ? 0 : 2 })}
            />
            无限（可一直聊，随时点"停止"或切 @提及终止）
          </label>
          {settings.maxRounds > 0 && (
            <input
              key={settings.maxRounds}
              className={`${inputCls} mt-1.5`}
              type="number"
              min={1}
              max={5}
              defaultValue={settings.maxRounds}
              onBlur={(e) => {
                const v = Number(e.target.value)
                if (Number.isFinite(v) && v !== settings.maxRounds) void updateGroup(conv.id, { maxRounds: v })
              }}
            />
          )}
        </div>

        <p className="leading-relaxed text-[10px] text-slate-600">
          提示：@提及模式下，消息里写 @成员名 才会被应答；@所有人 按名单顺序接话；不带 @ 的消息只作为群上下文保留。自动接话模式下，每条消息（包括群成员的发言）都会让各成员自行判断是否搭话——与自身角色无关的会保持沉默；若你在找大家（如"人呢""你们在干什么"或带问号）而无人主动接，最久没说话的那位会兜底回应，不会没人理你。连锁有轮次上限（防失控），随时可切回 @提及或点"停止"中断。生成期间你可以继续发言，消息会排队按序处理。
        </p>
      </div>
    </aside>
  )
}
