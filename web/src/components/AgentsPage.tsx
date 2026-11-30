import { useState } from 'react'
import { useStore } from '../store.ts'
import { AGENT_TEMPLATES, AVATAR_CHOICES } from '../templates.ts'
import type { AgentDto } from '../../../shared/protocol.ts'

const inputCls =
  'w-full rounded-lg border border-white/10 bg-black/30 px-3 py-2 outline-none placeholder:text-slate-600 focus:border-indigo-500/50'
const labelCls = 'mb-1 block text-xs text-slate-400'
const btnPrimary = 'rounded-lg bg-indigo-600 px-3.5 py-1.5 text-white hover:bg-indigo-500 disabled:opacity-40'
const btnGhost = 'rounded-lg border border-white/10 px-3 py-1.5 text-slate-300 hover:bg-white/5'

interface Draft {
  id: string | null // null = 新建
  name: string
  avatar: string
  tagline: string
  systemPrompt: string
  modelMode: 'inherit' | 'custom'
  providerId: string
  modelId: string
  temperature: string
  tools: string[]
}

const emptyDraft: Draft = {
  id: null,
  name: '',
  avatar: '🤖',
  tagline: '',
  systemPrompt: '',
  modelMode: 'inherit',
  providerId: '',
  modelId: '',
  temperature: '',
  tools: [],
}

function draftOf(a: AgentDto): Draft {
  return {
    id: a.id,
    name: a.name,
    avatar: a.avatar,
    tagline: a.tagline,
    systemPrompt: a.systemPrompt,
    modelMode: a.isParent ? 'inherit' : a.modelMode,
    providerId: a.providerId ?? '',
    modelId: a.modelId ?? '',
    temperature: '',
    tools: a.tools ?? [],
  }
}

export default function AgentsPage() {
  const agents = useStore((s) => s.agents)
  const providers = useStore((s) => s.providers)
  const availableTools = useStore((s) => s.tools)
  const createAgent = useStore((s) => s.createAgent)
  const updateAgent = useStore((s) => s.updateAgent)
  const archiveAgent = useStore((s) => s.archiveAgent)
  const newDm = useStore((s) => s.newDm)
  const showToast = useStore((s) => s.showToast)

  const [draft, setDraft] = useState<Draft | null>(null)
  const [saving, setSaving] = useState(false)

  const set = (patch: Partial<Draft>) => setDraft((d) => (d ? { ...d, ...patch } : d))

  const openNew = (templateId?: string) => {
    const t = templateId ? AGENT_TEMPLATES.find((x) => x.id === templateId) : undefined
    if (!t) {
      setDraft({ ...emptyDraft })
      return
    }
    setDraft({
      ...emptyDraft,
      name: t.preset.name ?? '',
      avatar: t.preset.avatar ?? '🤖',
      tagline: t.preset.tagline ?? '',
      systemPrompt: t.preset.systemPrompt ?? '',
    })
  }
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
      if (!target?.isParent) {
        payload.modelMode = draft.modelMode
        if (draft.modelMode === 'custom') {
          payload.providerId = draft.providerId
          payload.modelId = draft.modelId
        }
      }
      payload.tools = draft.tools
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
    if (a.isParent) return '全局默认模型'
    if (a.modelMode === 'inherit') return '继承父智能体'
    const p = providers.find((x) => x.id === a.providerId)
    return `${p?.name ?? '?'}/${a.modelId ?? '?'}`
  }

  const draftTarget = draft?.id ? agents.find((a) => a.id === draft.id) : null
  const isParentEdit = Boolean(draftTarget?.isParent)

  return (
    <div className="flex h-full flex-col">
      <header className="flex items-center gap-3 border-b border-white/5 bg-[#0d1117] px-5 py-3">
        <div className="font-semibold">智能体</div>
        <button onClick={() => openNew()} className={`${btnPrimary} ml-auto text-xs`}>
          ＋ 新建智能体
        </button>
      </header>

      <div className="flex-1 overflow-y-auto p-6">
        <div className="mx-auto max-w-3xl">
          {/* 模板 */}
          <div className="mb-6">
            <h2 className="mb-2 text-xs text-slate-500">从模板快速创建（内容可任意修改）</h2>
            <div className="flex flex-wrap gap-2">
              {AGENT_TEMPLATES.map((t) => (
                <button
                  key={t.id}
                  onClick={() => openNew(t.id)}
                  title={t.hint}
                  className="rounded-lg border border-white/10 bg-white/[0.03] px-3 py-2 text-left transition-colors hover:border-indigo-500/40 hover:bg-indigo-500/10"
                >
                  <span className="mr-1.5">{t.avatar}</span>
                  {t.label}
                </button>
              ))}
            </div>
          </div>

          {/* 列表 */}
          <div className="grid grid-cols-2 gap-3">
            {agents.map((a) => (
              <div
                key={a.id}
                className="group rounded-xl border border-white/10 bg-white/[0.03] p-4 transition-colors hover:border-white/20"
              >
                <div className="flex items-start gap-3">
                  <span className="flex h-10 w-10 shrink-0 select-none items-center justify-center rounded-full bg-white/10 text-xl">
                    {a.avatar}
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="truncate font-medium">{a.name}</span>
                      {a.isParent && (
                        <span className="shrink-0 rounded bg-indigo-500/20 px-1.5 py-0.5 text-[10px] text-indigo-300">
                          父
                        </span>
                      )}
                    </div>
                    <div className="mt-0.5 line-clamp-2 text-xs text-slate-500">{a.tagline || '（无简介）'}</div>
                    <div className="mt-1.5 text-[10px] text-slate-600">
                      模型：{modelLabel(a)}
                      {a.tools.length > 0 && <span className="ml-2">🔧 {a.tools.join(', ')}</span>}
                    </div>
                  </div>
                </div>
                <div className="mt-3 flex gap-2 opacity-0 transition-opacity group-hover:opacity-100">
                  <button onClick={() => void chatWith(a)} className={`${btnPrimary} flex-1 text-xs`}>
                    💬 聊天
                  </button>
                  <button onClick={() => openEdit(a)} className={`${btnGhost} text-xs`}>
                    编辑
                  </button>
                  {!a.isParent && (
                    <button
                      onClick={() => {
                        if (window.confirm(`归档「${a.name}」？历史消息保留，可用同名重建。`)) void archiveAgent(a.id)
                      }}
                      className={`${btnGhost} text-xs text-red-400`}
                    >
                      归档
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
          <p className="pb-8 pt-4 text-[10px] leading-relaxed text-slate-600">
            说明：「继承父智能体」= 使用设置中的全局默认模型；选择「自定义」可换到其他已配置的提供商。勾选的能力工具会在被点名干活、自动接话时由模型自主调用。
          </p>
        </div>
      </div>

      {/* 编辑器弹窗 */}
      {draft && (
        <div
          className="fixed inset-0 z-40 flex items-center justify-center bg-black/60 p-4"
          onClick={() => setDraft(null)}
        >
          <div
            className="max-h-[90vh] w-full max-w-2xl overflow-y-auto rounded-xl border border-white/10 bg-[#141a23] p-5"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="mb-4 text-base font-semibold">
              {draft.id ? `编辑「${draftTarget?.name ?? ''}」` : '新建智能体'}
            </h3>

            <div className="flex flex-col gap-3">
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
                          className={`rounded px-1 py-0.5 text-base hover:bg-white/10 ${draft.avatar === e0 ? 'bg-indigo-500/30' : ''}`}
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

              <div>
                <label className={labelCls}>系统设定 *</label>
                <textarea
                  className={`${inputCls} min-h-44 font-mono text-xs leading-relaxed`}
                  value={draft.systemPrompt}
                  onChange={(e) => set({ systemPrompt: e.target.value })}
                  placeholder="这个角色是谁、擅长什么、怎么说话、有什么边界……"
                />
              </div>

              {!isParentEdit && (
                <div className="rounded-lg border border-white/10 bg-black/20 p-3">
                  <label className={labelCls}>模型</label>
                  <div className="flex items-center gap-4 text-xs">
                    <label className="flex cursor-pointer items-center gap-1.5">
                      <input
                        type="radio"
                        name="modelMode"
                        checked={draft.modelMode === 'inherit'}
                        onChange={() => set({ modelMode: 'inherit' })}
                      />
                      继承父智能体（推荐）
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
                <p className="text-[10px] text-slate-500">父智能体使用「设置 → 全局默认模型」，此处不可改。</p>
              )}

              {availableTools.length > 0 && (
                <div className="rounded-lg border border-white/10 bg-black/20 p-3">
                  <label className={labelCls}>能力工具（被点名干活或自动接话时可调用，过程显示为任务卡片）</label>
                  <div className="flex flex-col gap-1.5">
                    {availableTools.map((t) => (
                      <label key={t.id} className="flex cursor-pointer items-start gap-2 text-xs" title={t.description}>
                        <input
                          type="checkbox"
                          className="mt-0.5"
                          checked={draft.tools.includes(t.id)}
                          onChange={(e) =>
                            set({
                              tools: e.target.checked ? [...draft.tools, t.id] : draft.tools.filter((x) => x !== t.id),
                            })
                          }
                        />
                        <span>
                          <span className="font-medium text-slate-300">{t.name}</span>
                          <span className="ml-1.5 font-mono text-[10px] text-slate-600">{t.id}</span>
                          <span className="block text-[10px] leading-relaxed text-slate-500">{t.description}</span>
                        </span>
                      </label>
                    ))}
                  </div>
                </div>
              )}

              <details className="text-xs text-slate-400">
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

              <div className="mt-1 flex gap-2">
                <button
                  onClick={() => void save()}
                  disabled={saving || !draft.name.trim() || !draft.systemPrompt.trim()}
                  className={btnPrimary}
                >
                  {saving ? '保存中…' : '保存'}
                </button>
                <button onClick={() => setDraft(null)} className={btnGhost}>
                  取消
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
