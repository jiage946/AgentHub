import { useEffect, useState } from 'react'
import { useStore } from '../store.ts'
import WorkspacePicker from './WorkspacePicker.tsx'
import { api } from '../api.ts'
import type { AgentDto, CliBackendInfo, CliBackendKind, CliPermission } from '../../../shared/protocol.ts'
import { CLI_PERMISSION_OPTIONS } from '../../../shared/protocol.ts'

const AVATAR_CHOICES = ['🤖', '🕷️', '🌦️', '🐟', '🌐', '📝', '🔬', '📊', '🎨', '🍳', '💊', '📚', '🧑‍💻', '🕵️', '🎧', '🐱']

const inputCls =
  'w-full rounded-lg border border-[var(--line)] bg-[var(--field)] px-3 py-2 outline-none placeholder:text-[var(--tx-faint)] focus:border-indigo-500/50'
const labelCls = 'mb-1 block text-xs text-[var(--tx-dim)]'
const btnPrimary = 'rounded-lg bg-indigo-600 px-3.5 py-1.5 text-white hover:bg-indigo-500 disabled:opacity-40'
const btnGhost = 'rounded-lg border border-[var(--line)] px-3 py-1.5 text-[var(--tx)] hover:bg-[var(--hover)]'

interface Draft {
  id: string | null // null = 新建
  name: string
  avatar: string
  tagline: string
  kind: 'role' | 'tool'
  systemPrompt: string
  modelMode: 'inherit' | 'custom'
  providerId: string
  modelId: string
  temperature: string
  backend: 'provider' | 'cli'
  cliKind: CliBackendKind | ''
  workspace: string
  cliPermission: CliPermission | ''
  cliModel: string
}

const emptyDraft: Draft = {
  id: null,
  name: '',
  avatar: '🤖',
  tagline: '',
  kind: 'role',
  systemPrompt: '',
  modelMode: 'inherit',
  providerId: '',
  modelId: '',
  temperature: '',
  backend: 'provider',
  cliKind: '',
  workspace: '',
  cliPermission: '',
  cliModel: '',
}

const draftOf = (a: AgentDto): Draft => ({
  id: a.id,
  name: a.name,
  avatar: a.avatar,
  tagline: a.tagline,
  kind: a.kind ?? 'role',
  systemPrompt: a.systemPrompt,
  modelMode: a.isParent ? 'inherit' : a.modelMode,
  providerId: a.providerId ?? '',
  modelId: a.modelId ?? '',
  temperature: '',
  backend: a.backend ?? 'provider',
  cliKind: a.cliKind ?? '',
  workspace: a.workspace ?? '',
  cliPermission: a.cliPermission ?? '',
  cliModel: a.cliModel ?? '',
})

const cliLabel = (k: CliBackendKind | null | undefined): string =>
  k === 'dsh' ? 'DeepSeek Harness CLI' : k === 'codex' ? 'Codex CLI' : k === 'claude' ? 'Claude Code CLI' : 'CLI'

export default function AgentsPage() {
  const agents = useStore((s) => s.agents)
  const toggleAgentFavorite = useStore((s) => s.toggleAgentFavorite)
  const providers = useStore((s) => s.providers)
  const createAgent = useStore((s) => s.createAgent)
  const updateAgent = useStore((s) => s.updateAgent)
  const deleteAgent = useStore((s) => s.deleteAgent)
  const newDm = useStore((s) => s.newDm)
  const showToast = useStore((s) => s.showToast)

  const [draft, setDraft] = useState<Draft | null>(null)
  const [saving, setSaving] = useState(false)
  const [tab, setTab] = useState<'all' | 'role' | 'tool'>('all')
  const [cliBackends, setCliBackends] = useState<CliBackendInfo[] | null>(null)

  // 打开编辑器时探测一次本机 CLI 可用性
  useEffect(() => {
    if (draft && cliBackends === null) {
      api.cliBackends().then(setCliBackends).catch(() => setCliBackends([]))
    }
  }, [draft, cliBackends])

  const set = (patch: Partial<Draft>) => setDraft((d) => (d ? { ...d, ...patch } : d))

  const openNew = () => setDraft({ ...emptyDraft })
  const openEdit = (a: AgentDto) => setDraft(draftOf(a))

  const save = async () => {
    if (!draft) return
    setSaving(true)
    try {
      const payload: any = {
        name: draft.name.trim(),
        avatar: draft.avatar,
        tagline: draft.tagline.trim(),
        systemPrompt: draft.systemPrompt,
      }
      const target = draft.id ? agents.find((a) => a.id === draft.id) : null
      if (!target?.isParent) payload.kind = draft.kind
      payload.backend = draft.backend
      if (draft.backend === 'cli') {
        payload.cliKind = draft.cliKind || null
        payload.workspace = draft.workspace.trim() || null
        payload.cliPermission = draft.cliPermission || null
        payload.cliModel = draft.cliModel || null
      } else if (!target?.isParent) {
          payload.modelMode = draft.modelMode
          if (draft.modelMode === 'custom') {
            payload.providerId = draft.providerId
            payload.modelId = draft.modelId
          }
        }
      const t = Number(draft.temperature)
      if (draft.temperature !== '' && Number.isFinite(t)) payload.params = { temperature: t }

      if (draft.id) {
        const ok = await updateAgent(draft.id, payload)
        if (ok) setDraft(null)
      } else {
        const created = await createAgent(payload)
        if (created) {
          setDraft(null)
          showToast(`已创建「${created.name}」`, 'info')
        }
      }
    } finally {
      setSaving(false)
    }
  }

  const chatWith = async (a: AgentDto) => {
    await newDm(a.id)
  }

  const modelLabel = (a: AgentDto) => {
    if (a.isParent) return a.backend === 'cli' ? `新单聊默认：${cliLabel(a.cliKind)} · ${a.workspace ?? '（工作区未设置）'}` : '全局默认模型'
    if (a.backend === 'cli') return `${cliLabel(a.cliKind)} · ${a.workspace ?? '（工作区未设置）'}${a.cliModel && a.cliModel !== 'self' ? ` · 🧩 ${a.cliModel.split('::')[1]}` : ''}`
    if (a.modelMode === 'inherit') return '继承主智能体'
    const p = providers.find((x) => x.id === a.providerId)
    return `${p?.name ?? '?'}/${a.modelId ?? '?'}`
  }

  const draftTarget = draft?.id ? agents.find((a) => a.id === draft.id) : null
  const isParentEdit = Boolean(draftTarget?.isParent)

  return (
    <div className="flex h-full flex-col">
      <header className="flex items-center gap-3 border-b border-[var(--line-soft)] bg-[var(--bg-side)] px-5 py-3">
        <div className="font-semibold">智能体</div>
        <button onClick={() => openNew()} className={`${btnPrimary} ml-auto text-xs`}>
          ＋ 新建智能体
        </button>
      </header>

      <div className="flex-1 overflow-y-auto p-6">
        <div className="mx-auto max-w-[1440px]">
          {/* 分类 tab */}
          {(() => {
            const visible = agents
            const counts = {
              all: visible.length,
              role: visible.filter((a) => !a.archived && a.kind !== 'tool').length,
              tool: visible.filter((a) => !a.archived && a.kind === 'tool').length,
            }
            const tabs: Array<[typeof tab, string]> = [
              ['all', '全部'],
              ['role', '🎭 角色'],
              ['tool', '🔧 工具'],
            ]
            return (
              <div className="mb-4 flex gap-1 rounded-lg border border-[var(--line)] bg-[var(--sunk)] p-1">
                {tabs.map(([k, label]) => (
                  <button
                    key={k}
                    onClick={() => setTab(k)}
                    className={`flex-1 rounded-md px-2 py-1.5 text-xs transition ${tab === k ? 'bg-[var(--hover2)] font-medium text-[var(--tx)]' : 'text-[var(--tx-mute)] hover:text-[var(--tx)]'}`}
                  >
                    {label} <span className="text-[var(--tx-faint)]">{counts[k]}</span>
                  </button>
                ))}
              </div>
            )
          })()}
          {/* 列表 */}
          <div className="grid gap-3 [grid-template-columns:repeat(auto-fill,minmax(290px,1fr))]">
            {agents
              .filter((a) =>
                tab === 'all' ? true : !a.archived && (tab === 'tool' ? a.kind === 'tool' : a.kind !== 'tool'),
              )
              .map((a) => (
              <div
                key={a.id}
                className="group rounded-xl border border-[var(--line)] bg-[var(--raise)] p-4 transition-colors hover:border-[var(--line)]"
              >
                <div className="flex items-start gap-3">
                  <span className="flex h-10 w-10 shrink-0 select-none items-center justify-center rounded-full bg-[var(--hover2)] text-xl">
                    {a.avatar}
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="truncate font-medium">{a.name}</span>
                      {a.isParent && (
                        <span className="shrink-0 rounded bg-indigo-500/15 px-1.5 py-0.5 text-[10px] text-[var(--accent-tx)]" title="会话中默认应答的主智能体：模型跟随全局默认，可编辑、不可删除">
                          主
                        </span>
                      )}
                      {a.kind === 'tool' && !a.isParent && (
                        <span className="shrink-0 rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] text-[var(--warn-tx)]" title="只在被 @ 时回应，不主动参与自动接话">
                          🛠 工具
                        </span>
                      )}
                      {a.backend === 'cli' && (
                        <span className="shrink-0 rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] text-[var(--ok-tx)]" title={`本机 CLI 编程智能体，工作区：${a.workspace ?? '未设置'}`}>
                          ⌨ {cliLabel(a.cliKind)}
                        </span>
                      )}
                      {!a.isParent && (
                        <button
                          type="button"
                          title={a.favorite ? '取消收藏' : '收藏（列表置顶）'}
                          onClick={(e) => {
                            e.stopPropagation()
                            void toggleAgentFavorite(a)
                          }}
                          className={`ml-auto shrink-0 px-1 text-lg leading-none transition-colors ${a.favorite ? 'text-[var(--warn-tx)]' : 'text-[var(--tx-faint)] hover:text-[var(--warn-tx)]'}`}
                        >
                          {a.favorite ? '★' : '☆'}
                        </button>
                      )}
                    </div>
                    <div className="mt-0.5 line-clamp-2 text-xs text-[var(--tx-mute)]">{a.tagline || '（无简介）'}</div>
                    <div className="mt-1.5 text-[10px] text-[var(--tx-faint)]">
                      模型：{modelLabel(a)}
                      {a.tools.length > 0 && <span className="ml-2">🔧 {a.tools.join(', ')}</span>}
                    </div>
                  </div>
                </div>
                <div className="mt-3 flex gap-2">
                  <button onClick={() => void chatWith(a)} className={`${btnPrimary} flex-1 text-xs`}>
                    💬 聊天
                  </button>
                  <button onClick={() => openEdit(a)} className={`${btnGhost} text-xs`}>
                    编辑
                  </button>
                  {!a.isParent && (
                    <button
                      onClick={() => {
                        if (window.confirm(`删除「${a.name}」？\n该智能体将彻底删除：与它的单聊会话（含消息）、群成员身份一并移除，不可恢复。`)) void deleteAgent(a.id)
                      }}
                      className={`${btnGhost} text-xs text-[var(--danger-tx)]`}
                    >
                      删除
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
          <p className="pb-8 pt-4 text-[10px] leading-relaxed text-[var(--tx-faint)]">
            说明：「继承主智能体」= 使用设置中的全局默认模型；选择「自定义」可换到其他已配置的提供商。需要给智能体挂能力工具（网页抓取/天气等）时，直接对主智能体说"给××挂上天气工具"。
          </p>
        </div>
      </div>

      {/* 编辑器弹窗 */}
      {/* 编辑器弹窗：仅「取消/保存」可关闭，点遮罩不关（防误触丢失填写内容） */}
      {draft && (
        <div className="fixed inset-0 z-40 flex items-center justify-center bg-[var(--overlay)] p-4">
          <div className="flex max-h-[92dvh] w-full max-w-2xl flex-col overflow-hidden rounded-xl border border-[var(--line)] bg-[var(--bg-card)]">
            <h3 className="shrink-0 px-5 pb-3 pt-5 text-base font-semibold">
              {draft.id ? `编辑「${draftTarget?.name ?? ''}」` : '新建智能体'}
            </h3>

            <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-5 pb-4">
              <div className="grid grid-cols-[1fr_1fr] gap-3">
                <div>
                  <label className={labelCls}>名称 *</label>
                  <input className={inputCls} value={draft.name} onChange={(e) => set({ name: e.target.value })} placeholder="例如：菜谱翻译官" />
                </div>
                <div>
                  <label className={labelCls}>头像（emoji）</label>
                  <div className="flex gap-2">
                    <input
                      className={`${inputCls} w-16 text-center text-lg`}
                      value={draft.avatar}
                      maxLength={4}
                      onChange={(e) => set({ avatar: e.target.value })}
                    />
                    <div className="flex flex-wrap gap-1 overflow-hidden">
                      {AVATAR_CHOICES.map((e0) => (
                        <button
                          key={e0}
                          onClick={() => set({ avatar: e0 })}
                          className={`rounded px-1 py-0.5 text-base hover:bg-[var(--hover2)] ${draft.avatar === e0 ? 'bg-indigo-500/30' : ''}`}
                        >
                          {e0}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>
              </div>

              <div>
                <label className={labelCls}>一句话简介（群成员名单会展示，也供调度参考）</label>
                <input className={inputCls} value={draft.tagline} onChange={(e) => set({ tagline: e.target.value })} placeholder="例如：专注读取网页并总结要点" />
              </div>

              {!isParentEdit && (
                <div>
                  <label className={labelCls}>类型</label>
                  <div className="grid grid-cols-2 gap-2">
                    <button
                      type="button"
                      onClick={() => set({ kind: 'role' })}
                      className={`rounded-lg border p-2.5 text-left text-xs transition ${draft.kind === 'role' ? 'border-indigo-500 bg-indigo-500/10' : 'border-[var(--line)] hover:bg-[var(--hover)]'}`}
                    >
                      <div className="font-medium text-[var(--tx)]">👤 角色</div>
                      <div className="mt-0.5 text-[10px] leading-relaxed text-[var(--tx-mute)]">群自动接话时能自由搭话</div>
                    </button>
                    <button
                      type="button"
                      onClick={() => set({ kind: 'tool' })}
                      className={`rounded-lg border p-2.5 text-left text-xs transition ${draft.kind === 'tool' ? 'border-amber-500 bg-amber-500/10' : 'border-[var(--line)] hover:bg-[var(--hover)]'}`}
                    >
                      <div className="font-medium text-[var(--tx)]">🛠 工具</div>
                      <div className="mt-0.5 text-[10px] leading-relaxed text-[var(--tx-mute)]">只在被 @ 时回应，不主动接话</div>
                    </button>
                  </div>
                </div>
              )}

              <div>
                  <label className={labelCls}>后端</label>
                  <div className="grid grid-cols-2 gap-2">
                    <button
                      type="button"
                      onClick={() => set({ backend: 'provider' })}
                      className={`rounded-lg border p-2.5 text-left text-xs transition ${draft.backend === 'provider' ? 'border-indigo-500 bg-indigo-500/10' : 'border-[var(--line)] hover:bg-[var(--hover)]'}`}
                    >
                      <div className="font-medium text-[var(--tx)]">💬 模型 API</div>
                      <div className="mt-0.5 text-[10px] leading-relaxed text-[var(--tx-mute)]">OpenAI 兼容接口，纯对话智能体</div>
                    </button>
                    <button
                      type="button"
                      onClick={() => set({ backend: 'cli', cliKind: draft.cliKind || (cliBackends ?? []).find((b) => b.available)?.kind || 'dsh' })}
                      className={`rounded-lg border p-2.5 text-left text-xs transition ${draft.backend === 'cli' ? 'border-emerald-500 bg-emerald-500/10' : 'border-[var(--line)] hover:bg-[var(--hover)]'}`}
                    >
                      <div className="font-medium text-[var(--tx)]">⌨ CLI 编程智能体</div>
                      <div className="mt-0.5 text-[10px] leading-relaxed text-[var(--tx-mute)]">连接本机 Codex / Claude Code / DSH CLI，带独立工作区</div>
                    </button>
                  </div>
                </div>

              {draft.backend === 'cli' && (
                <div className="rounded-lg border border-emerald-500/20 bg-emerald-500/[0.04] p-3">
                  <label className={labelCls}>CLI 后端 *</label>
                  <div className="grid grid-cols-3 gap-2">
                    {(cliBackends ?? (['dsh', 'codex', 'claude'] as CliBackendKind[]).map((k) => ({ kind: k, label: cliLabel(k), bin: k, available: false }))).map((b) => (
                      <button
                        key={b.kind}
                        type="button"
                        onClick={() => set({ cliKind: b.kind })}
                        className={`rounded-lg border p-2 text-left text-xs transition ${draft.cliKind === b.kind ? 'border-emerald-500 bg-emerald-500/10' : 'border-[var(--line)] hover:bg-[var(--hover)]'}`}
                      >
                        <div className="font-medium text-[var(--tx)]">{b.label}</div>
                        <div className={`mt-0.5 text-[10px] ${b.available ? 'text-[var(--ok-tx)]' : 'text-[var(--tx-mute)]'}`}>
                          {cliBackends === null ? '检测中…' : b.available ? `✓ ${b.version ?? '可用'}` : `✗ 未找到 ${b.bin}`}
                        </div>
                      </button>
                    ))}
                  </div>
                  <p className="mt-2 text-[10px] leading-relaxed text-[var(--tx-mute)]">
                    {cliBackends?.find((b) => b.kind === draft.cliKind)?.hint ?? '工作区是一个本机目录：CLI 在其中读写文件、执行命令；每个会话自动续接同一个 CLI 任务。'}
                  </p>
                  <div className="mt-2">
                    <label className={labelCls}>工作区路径 *（如 /workspaces/项目）</label>
                    <input
                      className={`${inputCls} font-mono text-xs`}
                      value={draft.workspace}
                      onChange={(e) => set({ workspace: e.target.value })}
                      placeholder="/"
                    />
                    <WorkspacePicker value={draft.workspace} onPick={(w) => set({ workspace: w })} />
                  </div>
                  <div className="mt-3">
                    <label className={labelCls}>工作区权限</label>
                    <div className="grid grid-cols-4 gap-1.5">
                      <button
                        type="button"
                        onClick={() => set({ cliPermission: '' })}
                        className={`rounded-lg border p-2 text-left text-[11px] transition ${draft.cliPermission === '' ? 'border-emerald-500 bg-emerald-500/10' : 'border-[var(--line)] hover:bg-[var(--hover)]'}`}
                      >
                        <div className="font-medium text-[var(--tx)]">继承默认</div>
                        <div className="mt-0.5 text-[10px] text-[var(--tx-mute)]">用设置页的全局档位</div>
                      </button>
                      {CLI_PERMISSION_OPTIONS.map((o) => (
                        <button
                          key={o.v}
                          type="button"
                          onClick={() => set({ cliPermission: o.v })}
                          className={`rounded-lg border p-2 text-left text-[11px] transition ${draft.cliPermission === o.v ? 'border-emerald-500 bg-emerald-500/10' : 'border-[var(--line)] hover:bg-[var(--hover)]'}`}
                        >
                          <div className="font-medium text-[var(--tx)]">{o.label}</div>
                          <div className="mt-0.5 text-[10px] text-[var(--tx-mute)]">{o.desc}</div>
                        </button>
                      ))}
                    </div>
                  </div>
                  {draft.cliKind && (
                    <div className="mt-3">
                      <label className={labelCls}>模型</label>
                      <select
                        className={inputCls}
                        value={draft.cliModel}
                        onChange={(e) => set({ cliModel: e.target.value })}
                      >
                        <option value="">🌐 跟随全局默认模型（设置页配置的那个）</option>
                        {providers.flatMap((pv) =>
                          (pv.models ?? []).map((m) => (
                            <option key={`${pv.id}::${m}`} value={`${pv.id}::${m}`}>
                              🧩 Agent Hub · {pv.name} / {m}
                            </option>
                          )),
                        )}
                        <option value="self">🔑 {cliLabel(draft.cliKind)} 自身账号（需本机已登录/配置该 CLI）</option>
                      </select>
                      <p className="mt-1 text-[10px] text-[var(--tx-mute)]">选「Agent Hub」即用设置页配置好的供应商与密钥驱动该 CLI（Codex 走 OpenAI 兼容、Claude Code 走 Anthropic 兼容端点）。</p>
                    </div>
                  )}
                  <p className="mt-2 text-[10px] text-[var(--tx-mute)]">
                    系统设定将作为角色说明注入首轮任务；修改 CLI 或工作区会重置各会话与该 CLI 的续接关系。
                  </p>
                </div>
              )}

              <div>
                <label className={labelCls}>系统设定 {draft.backend === 'cli' ? '（可选，注入首轮）' : '*'}</label>
                <textarea
                  className={`${inputCls} min-h-24 font-mono text-xs leading-relaxed`}
                  value={draft.systemPrompt}
                  onChange={(e) => set({ systemPrompt: e.target.value })}
                  placeholder="这个角色是谁、擅长什么、怎么说话、有什么边界……"
                />
              </div>

              {!isParentEdit && draft.backend === 'provider' && (
                <div className="rounded-lg border border-[var(--line)] bg-[var(--sunk)] p-3">
                  <label className={labelCls}>模型</label>
                  <div className="flex items-center gap-4 text-xs">
                    <label className="flex cursor-pointer items-center gap-1.5">
                      <input
                        type="radio"
                        name="modelMode"
                        checked={draft.modelMode === 'inherit'}
                        onChange={() => set({ modelMode: 'inherit' })}
                      />
                      继承主智能体（推荐）
                    </label>
                    <label className="flex cursor-pointer items-center gap-1.5">
                      <input
                        type="radio"
                        name="modelMode"
                        checked={draft.modelMode === 'custom'}
                        onChange={() => set({ modelMode: 'custom' })}
                      />
                      自定义
                    </label>
                  </div>
                  {draft.modelMode === 'custom' && (
                    <div className="mt-3 grid grid-cols-2 gap-3">
                      <select
                        className={inputCls}
                        value={draft.providerId}
                        onChange={(e) => set({ providerId: e.target.value, modelId: '' })}
                      >
                        <option value="">（选择提供商）</option>
                        {providers.map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.name}
                          </option>
                        ))}
                      </select>
                      <select className={inputCls} value={draft.modelId} onChange={(e) => set({ modelId: e.target.value })}>
                        <option value="">（选择模型）</option>
                        {(providers.find((p) => p.id === draft.providerId)?.models ?? []).map((m) => (
                          <option key={m} value={m}>
                            {m}
                          </option>
                        ))}
                      </select>
                    </div>
                  )}
                </div>
              )}
              {isParentEdit && (
                <p className="text-[10px] leading-relaxed text-[var(--tx-mute)]">主智能体：模型 API 模式使用「设置 → 全局默认模型」；选择 ⌨ CLI 后端将作为<b className="text-[var(--tx-dim)]">与主智能体新建单聊</b>的默认运行方式（每个会话内仍可更改运行模式，已有会话不受影响）。</p>
              )}

              <details className="text-xs text-[var(--tx-dim)]">
                <summary className="cursor-pointer select-none">高级参数</summary>
                <div className="mt-2 max-w-48">
                  <label className={labelCls}>Temperature（0~2，留空用默认）</label>
                  <input
                    className={inputCls}
                    type="number"
                    min={0}
                    max={2}
                    step={0.1}
                    value={draft.temperature}
                    onChange={(e) => set({ temperature: e.target.value })}
                  />
                </div>
              </details>

            </div>
            <div className="flex shrink-0 flex-wrap items-center gap-2 border-t border-[var(--line-soft)] px-5 py-3">
                <button
                  onClick={() => void save()}
                  disabled={
                    saving ||
                    !draft.name.trim() ||
                    (draft.backend === 'cli'
                      ? !draft.cliKind || !draft.workspace.trim()
                      : !draft.systemPrompt.trim())
                  }
                  className={btnPrimary}
                >
                  {saving ? '保存中…' : '保存'}
                </button>
                <button onClick={() => setDraft(null)} className={btnGhost}>
                  取消
                </button>
                {!saving &&
                  (!draft.name.trim()
                    ? <span className="self-center text-[10px] text-[var(--warn-tx)]">请先填写名称</span>
                    : draft.backend === 'cli' && !draft.cliKind
                      ? <span className="self-center text-[10px] text-[var(--warn-tx)]">请先选择 CLI 后端</span>
                      : draft.backend === 'cli' && !draft.workspace.trim()
                        ? <span className="self-center text-[10px] text-[var(--warn-tx)]">请填写或浏览选择工作区路径</span>
                        : draft.backend !== 'cli' && !draft.systemPrompt.trim()
                          ? <span className="self-center text-[10px] text-[var(--warn-tx)]">请填写系统设定</span>
                          : null)}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
