import { useState } from 'react'
import { useStore } from '../store.ts'
import { useLongPress, mentionAgent } from '../useLongPress.ts'
import { USER_MEMBER } from '../../../shared/protocol.ts'
import type { ConversationDto } from '../../../shared/protocol.ts'

const inputCls =
  'w-full rounded-md border border-[var(--line)] bg-[var(--field)] px-2 py-1.5 text-xs outline-none focus:border-indigo-500/50'

function MemberAvatar({ avatar, name }: { avatar: string; name: string }) {
  const lp = useLongPress(() => mentionAgent(name))
  return (
    <span {...lp} title="长按：@ 提及 TA" className="cursor-pointer select-none text-base transition-transform active:scale-90">
      {avatar}
    </span>
  )
}

export default function GroupDrawer({ conv }: { conv: ConversationDto }) {
  const agents = useStore((s) => s.agents)
  const inviteMember = useStore((s) => s.inviteMember)
  const kickMember = useStore((s) => s.kickMember)
  const updateGroup = useStore((s) => s.updateGroup)
  const skillPool = useStore((s) => s.skills)
  const showToast = useStore((s) => s.showToast)
  const [inviteOpen, setInviteOpen] = useState(false)
  const [skillsOpen, setSkillsOpen] = useState(false)
  const [skillPick, setSkillPick] = useState<Set<string>>(new Set())
  const [picked, setPicked] = useState<Set<string>>(new Set())
  const [busy, setBusy] = useState(false)

  const memberIds = new Set(conv.members.map((m) => m.agentId))
  const candidates = agents.filter((a) => !memberIds.has(a.id))
  const settings = conv.group ?? { mode: 'mention' as const, maxRounds: 2, allowHandoff: true }

  const toggle = (id: string) =>
    setPicked((s) => {
      const next = new Set(s)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })

  const confirmInvite = async () => {
    if (!picked.size) return
    setBusy(true)
    for (const id of picked) await inviteMember(conv.id, id)
    setBusy(false)
    setPicked(new Set())
    setInviteOpen(false)
    showToast(`已邀请 ${picked.size} 位成员`, 'info')
  }

  return (
    <aside className="flex w-60 shrink-0 flex-col border-l border-[var(--line-soft)] bg-[var(--bg-side)]">
      <div className="flex items-center gap-2 border-b border-[var(--line-soft)] px-4 py-3">
        <span className="text-xs font-semibold text-[var(--tx-dim)]">群设置</span>
        <button
          onClick={() => {
            setPicked(new Set())
            setInviteOpen(true)
          }}
          disabled={candidates.length === 0}
          title={candidates.length === 0 ? '没有可邀请的智能体' : '邀请成员进群'}
          className="ml-auto rounded-md border border-[var(--line)] px-2 py-0.5 text-[11px] text-[var(--tx)] hover:bg-[var(--hover)] disabled:opacity-40"
        >
          ＋ 邀请
        </button>
        <button
          onClick={() => {
            setSkillPick(new Set(settings.skillIds ?? []))
            setSkillsOpen(true)
          }}
          title="群技能：勾选后群成员在本群免 / 直接带上这些技能"
          className="rounded-md border border-[var(--line)] px-2 py-0.5 text-[11px] text-[var(--tx)] hover:bg-[var(--hover)]"
        >
          ⚡ 技能{((settings.skillIds?.length ?? 0) > 0 && ` (${settings.skillIds!.length})`) || ''}
        </button>
      </div>
      <div className="flex-1 space-y-4 overflow-y-auto p-3 text-xs">
        <div>
          <div className="mb-1 text-[var(--tx-mute)]">群名称</div>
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
          <div className="mb-1.5 text-[var(--tx-mute)]">成员（{conv.members.length}）</div>
          <div className="space-y-1">
            {conv.members.map((m) => (
              <div key={m.agentId} className="group flex items-center gap-2 rounded-md px-1 py-1 hover:bg-[var(--hover)]">
                {m.agentId === USER_MEMBER ? (
                  <span className="select-none text-base">{m.avatar}</span>
                ) : (
                  <MemberAvatar avatar={m.avatar} name={m.name} />
                )}
                <span className="min-w-0 flex-1">
                  <span className="block truncate">{m.name}</span>
                  {m.agentId !== USER_MEMBER && (
                    <span className="block truncate text-[10px] text-[var(--tx-faint)]">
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
                    className="text-[var(--tx-mute)] hover:text-[var(--danger-tx)]"
                  >
                    ✕
                  </button>
                )}
              </div>
            ))}
          </div>
        </div>

        <div>
          <label className="mb-1.5 flex cursor-pointer items-center gap-1.5 py-0.5">
            <input
              type="checkbox"
              checked={!!settings.taskMode}
              onChange={(e) => void updateGroup(conv.id, { taskMode: e.target.checked })}
            />
            <span>
              📋 任务群
              <span className="block text-[10px] text-[var(--tx-mute)]">锁定 @提及驱动 + 内置流程闭环纪律：每条发言必须 @交接、求决策或明确收尾</span>
            </span>
          </label>
          <div className="mb-1 text-[var(--tx-mute)]">驱动模式{settings.taskMode ? '（任务群已锁定）' : ''}</div>
          <label className={`flex items-center gap-1.5 py-0.5 ${settings.taskMode ? 'opacity-50' : 'cursor-pointer'}`}>
            <input
              type="radio"
              name={`mode-${conv.id}`}
              disabled={!!settings.taskMode}
              checked={settings.mode === 'mention'}
              onChange={() => void updateGroup(conv.id, { mode: 'mention' })}
            />
            @提及（点名才回答）
          </label>
          <label className={`flex items-center gap-1.5 py-0.5 ${settings.taskMode ? 'opacity-50' : 'cursor-pointer'}`}>
            <input
              type="radio"
              name={`mode-${conv.id}`}
              disabled={!!settings.taskMode}
              checked={settings.mode === 'auto'}
              onChange={() => void updateGroup(conv.id, { mode: 'auto' })}
            />
            自动接话（成员各自决定）
          </label>
        </div>


        <p className="leading-relaxed text-[10px] text-[var(--tx-faint)]">
          提示：@提及模式下，消息里写 @成员名 才会被应答；@所有人 按名单顺序接话；不带 @ 的消息只作为群上下文保留。自动接话是自由模式：每条消息（包括群成员刚说的话）都会让所有成员重新读一遍会话、自行决定开不开口——可能多人同时接话，也会互相接龙；没人接话时自然结束。若你在找大家而无人接，最久没说话的那位会兜底回应。想叫停：把驱动模式切到 @提及，当前一轮说完后就停。生成期间你可以继续发言，消息会排队按序处理。
        </p>
      </div>

      {skillsOpen && (
        <div className="fixed inset-0 z-40 flex items-center justify-center bg-[var(--overlay)] p-4">
          <div className="w-full max-w-sm rounded-xl border border-[var(--line)] bg-[var(--bg-card)] p-4">
            <h3 className="mb-1 text-sm font-semibold">群技能</h3>
            <p className="mb-3 text-[10px] leading-relaxed text-[var(--tx-mute)]">勾选后群成员在本群发言时自动带上这些技能指令，无需输入 /。基本技能所有会话本就生效。</p>
            {skillPool.filter((sk) => !sk.isBasic).length === 0 ? (
              <p className="py-6 text-center text-xs text-[var(--tx-mute)]">还没有可勾选的技能（设置页可创建）</p>
            ) : (
              <div className="max-h-72 overflow-y-auto rounded-lg border border-[var(--line)]">
                {skillPool
                  .filter((sk) => !sk.isBasic)
                  .map((sk) => (
                    <label key={sk.id} className="flex cursor-pointer items-center gap-3 border-b border-[var(--line-soft)] px-3 py-2 last:border-0 hover:bg-[var(--hover)]">
                      <input
                        type="checkbox"
                        checked={skillPick.has(sk.id)}
                        onChange={() =>
                          setSkillPick((p0) => {
                            const n = new Set(p0)
                            if (n.has(sk.id)) n.delete(sk.id)
                            else if (n.size < 10) n.add(sk.id)
                            return n
                          })
                        }
                      />
                      <span className="select-none">{sk.emoji}</span>
                      <span className="min-w-0">
                        <span className="font-medium">/{sk.name}</span>
                        <span className="block truncate text-xs text-[var(--tx-mute)]">{sk.description || '（无简介）'}</span>
                      </span>
                    </label>
                  ))}
              </div>
            )}
            <div className="mt-3 flex gap-2">
              <button
                onClick={() => {
                  void updateGroup(conv.id, { skillIds: [...skillPick] })
                  setSkillsOpen(false)
                }}
                className="rounded-lg bg-indigo-600 px-3.5 py-1.5 text-sm text-white hover:bg-indigo-500"
              >
                确定{skillPick.size > 0 ? `（${skillPick.size}）` : '（清空）'}
              </button>
              <button onClick={() => setSkillsOpen(false)} className="rounded-lg border border-[var(--line)] px-3 py-1.5 text-sm text-[var(--tx)] hover:bg-[var(--hover)]">
                取消
              </button>
            </div>
          </div>
        </div>
      )}

      {inviteOpen && (
        <div className="fixed inset-0 z-40 flex items-center justify-center bg-[var(--overlay)] p-4">
          <div className="w-full max-w-sm rounded-xl border border-[var(--line)] bg-[var(--bg-card)] p-4">
            <h3 className="mb-3 text-sm font-semibold">邀请成员进群</h3>
            {candidates.length === 0 ? (
              <p className="py-6 text-center text-xs text-[var(--tx-mute)]">所有智能体都已在群里</p>
            ) : (
              <div className="max-h-72 overflow-y-auto rounded-lg border border-[var(--line)]">
                {candidates.map((a) => (
                  <label
                    key={a.id}
                    className="flex cursor-pointer items-center gap-3 border-b border-[var(--line-soft)] px-3 py-2 last:border-0 hover:bg-[var(--hover)]"
                  >
                    <input type="checkbox" checked={picked.has(a.id)} onChange={() => toggle(a.id)} />
                    <span className="select-none text-lg">{a.avatar}</span>
                    <span className="min-w-0">
                      <span className="font-medium">{a.name}</span>
                      {a.isParent && <span className="ml-1.5 rounded bg-indigo-500/20 px-1 py-0.5 text-[10px] text-[var(--accent-tx)]">主</span>}
                      <span className="block truncate text-xs text-[var(--tx-mute)]">{a.tagline || '（无简介）'}</span>
                    </span>
                  </label>
                ))}
              </div>
            )}
            <div className="mt-3 flex gap-2">
              <button
                onClick={() => void confirmInvite()}
                disabled={!picked.size || busy}
                className="rounded-lg bg-indigo-600 px-3.5 py-1.5 text-sm text-white hover:bg-indigo-500 disabled:opacity-40"
              >
                {busy ? '邀请中…' : picked.size ? `确认邀请（${picked.size}）` : '确认邀请'}
              </button>
              <button onClick={() => setInviteOpen(false)} className="rounded-lg border border-[var(--line)] px-3 py-1.5 text-sm text-[var(--tx)] hover:bg-[var(--hover)]">
                取消
              </button>
            </div>
          </div>
        </div>
      )}
    </aside>
  )
}
