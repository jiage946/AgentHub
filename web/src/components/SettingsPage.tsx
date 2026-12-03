import { useEffect, useState } from 'react'
import { api } from '../api.ts'
import { useStore } from '../store.ts'
import type { CliPermission, ProviderDto, TestResult } from '../../../shared/protocol.ts'
import { CLI_PERMISSION_OPTIONS } from '../../../shared/protocol.ts'

const inputCls =
  'w-full rounded-lg border border-[var(--line)] bg-[var(--field)] px-3 py-2 outline-none placeholder:text-[var(--tx-faint)] focus:border-indigo-500/50'
const labelCls = 'mb-1 block text-xs text-[var(--tx-dim)]'
const cardCls = 'rounded-xl border border-[var(--line)] bg-[var(--raise)] p-5'
const btnPrimary = 'rounded-lg bg-indigo-600 px-3.5 py-1.5 text-white hover:bg-indigo-500 disabled:opacity-40'
const btnGhost = 'rounded-lg border border-[var(--line)] px-3 py-1.5 text-[var(--tx)] hover:bg-[var(--hover)]'

interface FormState {
  name: string
  baseUrl: string
  apiKey: string
  modelsText: string
  ctxPercentText: string
  modelCtx: Record<string, string>
  vision: boolean
}

const emptyForm: FormState = { name: '', baseUrl: '', apiKey: '', modelsText: '', ctxPercentText: '90', modelCtx: {}, vision: true }

export default function SettingsPage() {
  const providers = useStore((s) => s.providers)
  const settings = useStore((s) => s.settings)
  const refresh = useStore((s) => s.refreshStatic)
  const showToast = useStore((s) => s.showToast)
  const setView = useStore((s) => s.setView)

  const [editing, setEditing] = useState<ProviderDto | 'new' | null>(null)
  const [form, setForm] = useState<FormState>(emptyForm)
  const [saving, setSaving] = useState(false)
  const [fetching, setFetching] = useState(false)
  const [testResults, setTestResults] = useState<Record<string, TestResult | 'loading'>>({})
  const [defaultDraft, setDefaultDraft] = useState({ providerId: '', model: '' })
  const [tab, setTab] = useState<'models' | 'cli' | 'skills' | 'usage' | 'appearance'>('models')

  useEffect(() => {
    setDefaultDraft({ providerId: settings.defaultProviderId ?? '', model: settings.defaultModelId ?? '' })
  }, [settings])

  const startNew = () => {
    setForm(emptyForm)
    setEditing('new')
  }
  const startEdit = (p: ProviderDto) => {
    setForm({
      name: p.name,
      baseUrl: p.baseUrl,
      apiKey: '',
      modelsText: p.models.join('\n'),
      ctxPercentText: String(p.ctxPercent ?? 90),
      vision: p.vision !== false,
      modelCtx: Object.fromEntries(Object.entries(p.modelCtx ?? {}).map(([k, v]) => [k, String(v)])),
    })
    setEditing(p)
  }

  const fetchModelsFromServer = async () => {
    if (!form.baseUrl.trim()) {
      showToast('请先填写 Base URL', 'error')
      return
    }
    setFetching(true)
    try {
      const r = await api.providers.fetchModels({
        baseUrl: form.baseUrl.trim(),
        ...(form.apiKey ? { apiKey: form.apiKey } : {}),
        ...(editing && editing !== 'new' ? { providerId: editing.id } : {}),
      })
      const ctxMap: Record<string, string> = { ...form.modelCtx }
      for (const m of r.models) if (m.context) ctxMap[m.id] = String(m.context)
      const cur = form.modelsText
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean)
      const ids = r.models.map((m) => m.id)
      const merged = [...cur, ...ids.filter((i) => !cur.includes(i))]
      setForm((f) => ({ ...f, modelsText: merged.join('\n'), modelCtx: ctxMap }))
      showToast(
        r.models.length > 0
          ? `已获取 ${r.models.length} 个模型${r.serverCtx ? '（含上下文窗口探测）' : ''}`
          : '该服务未返回模型列表',
      )
    } catch (e: any) {
      showToast(e?.message ?? '获取模型失败', 'error')
    } finally {
      setFetching(false)
    }
  }

  const saveProvider = async () => {
    setSaving(true)
    try {
      const payload = {
        name: form.name.trim(),
        baseUrl: form.baseUrl.trim(),
        models: form.modelsText
          .split(/[,\n]+/)
          .map((m) => m.trim())
          .filter(Boolean),
        ...(form.apiKey ? { apiKey: form.apiKey } : {}),
        ctxPercent: Math.min(100, Math.max(0, Math.round(Number(form.ctxPercentText) || 0))),
        vision: form.vision,
        modelCtx: Object.fromEntries(
          Object.entries(form.modelCtx)
            .map(([k, v]) => [k, Math.round(Number(v))] as const)
            .filter(([, n]) => Number.isFinite(n) && n >= 64),
        ),
      }
      if (editing === 'new') await api.providers.create(payload)
      else if (editing) await api.providers.update(editing.id, payload)
      await refresh()
      setEditing(null)
      showToast('已保存', 'info')
    } catch (e: any) {
      showToast(e?.message ?? '保存失败', 'error')
    } finally {
      setSaving(false)
    }
  }

  const removeProvider = async (p: ProviderDto) => {
    if (!window.confirm(`删除提供商「${p.name}」？引用它的配置将失效。`)) return
    try {
      await api.providers.del(p.id)
      await refresh()
    } catch (e: any) {
      showToast(e?.message ?? '删除失败', 'error')
    }
  }

  const testProvider = async (p: ProviderDto) => {
    setTestResults((r) => ({ ...r, [p.id]: 'loading' }))
    try {
      const result = await api.providers.test(p.id)
      setTestResults((r) => ({ ...r, [p.id]: result }))
    } catch (e: any) {
      setTestResults((r) => ({ ...r, [p.id]: { ok: false, error: e?.message ?? '测试失败' } }))
    }
  }

  const saveDefault = async () => {
    try {
      await api.settings.set({
        defaultProviderId: defaultDraft.providerId || null,
        defaultModelId: defaultDraft.model || null,
      })
      await refresh()
      showToast('默认模型已设置', 'info')
    } catch (e: any) {
      showToast(e?.message ?? '设置失败', 'error')
    }
  }

  const draftProvider = providers.find((p) => p.id === defaultDraft.providerId)

  const saveCliPerm = async (p: CliPermission) => {
    try {
      await api.settings.set({ defaultCliPermission: p })
      await refresh()
      showToast(`默认工作区权限已设为「${CLI_PERMISSION_OPTIONS.find((o) => o.v === p)?.label}」`, 'info')
    } catch (e: any) {
      showToast(e?.message ?? '设置失败', 'error')
    }
  }

  return (
    <div className="flex h-full flex-col">
      <header className="flex items-center gap-3 border-b border-[var(--line-soft)] bg-[var(--bg-side)] px-5 py-3">
        <div className="font-semibold">设置</div>
        <button onClick={() => setView('chat')} className={`${btnGhost} ml-auto text-xs`}>
          ← 返回聊天
        </button>
      </header>

      <div className="flex gap-1 border-b border-[var(--line-soft)] bg-[var(--bg-side)] px-3">
        {([['models', '🧠 模型'], ['cli', '⚙️ 工作区'], ['skills', '⚡ 技能'], ['usage', '📊 用量'], ['appearance', '🎨 外观']] as const).map(([k, label]) => (
          <button
            key={k}
            onClick={() => setTab(k)}
            className={`relative px-4 py-2.5 text-xs transition ${tab === k ? 'font-medium text-[var(--tx)]' : 'text-[var(--tx-mute)] hover:text-[var(--tx)]'}`}
          >
            {label}
            {tab === k && <span className="absolute inset-x-3 -bottom-px h-0.5 rounded-full bg-indigo-500" />}
          </button>
        ))}
      </div>

      <div className="flex-1 overflow-y-auto p-6">
        <div className={`mx-auto flex flex-col gap-6 ${tab === 'skills' ? 'max-w-6xl' : 'max-w-3xl'}`}>
          {/* 全局默认模型 */}
{tab === 'models' && (<>
          <section className={cardCls}>
            <h2 className="mb-1 font-semibold">全局默认模型</h2>
            <p className="mb-4 text-xs text-[var(--tx-mute)]">
              主智能体与所有「继承模型」的子智能体都使用这里的配置。
            </p>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className={labelCls}>提供商</label>
                <select
                  className={inputCls}
                  value={defaultDraft.providerId}
                  onChange={(e) => setDefaultDraft({ providerId: e.target.value, model: '' })}
                >
                  <option value="">（未设置）</option>
                  {providers.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className={labelCls}>模型</label>
                {draftProvider && draftProvider.models.length === 0 ? (
                  <input
                    className={inputCls}
                    placeholder="手动输入模型名"
                    value={defaultDraft.model}
                    onChange={(e) => setDefaultDraft((d) => ({ ...d, model: e.target.value }))}
                  />
                ) : (
                  <select
                    className={inputCls}
                    value={defaultDraft.model}
                    onChange={(e) => setDefaultDraft((d) => ({ ...d, model: e.target.value }))}
                  >
                    <option value="">（选择模型）</option>
                    {(draftProvider?.models ?? []).map((m) => (
                      <option key={m} value={m}>
                        {m}
                      </option>
                    ))}
                  </select>
                )}
              </div>
            </div>
            <div className="mt-3 flex items-center gap-3">
              <button
                onClick={() => void saveDefault()}
                disabled={!defaultDraft.providerId || !defaultDraft.model}
                className={btnPrimary}
              >
                保存默认模型
              </button>
              {settings.defaultModelId && (
                <span className="text-xs text-[var(--tx-mute)]">
                  当前：{providers.find((p) => p.id === settings.defaultProviderId)?.name ?? '?'} /{' '}
                  {settings.defaultModelId}
                </span>
              )}
            </div>
          </section>
          </>)}

          {/* CLI 工作区默认权限 */}
{tab === 'cli' && (<>
          <section className={cardCls}>
            <h2 className="mb-1 font-semibold">CLI 工作区默认权限</h2>
            <p className="mb-4 text-xs text-[var(--tx-mute)]">
              CLI 智能体与主智能体 CLI 模式在工作区里的默认权限。单个智能体 / 单个会话可各自覆盖这里的设置。
            </p>
            <div className="grid grid-cols-3 gap-2">
              {CLI_PERMISSION_OPTIONS.map((o) => {
                const on = (settings.defaultCliPermission ?? 'full-access') === o.v
                return (
                  <button
                    key={o.v}
                    onClick={() => void saveCliPerm(o.v)}
                    className={`rounded-lg border p-3 text-left text-xs transition ${on ? 'border-emerald-500 bg-emerald-500/10' : 'border-[var(--line)] hover:bg-[var(--hover)]'}`}
                  >
                    <div className="font-medium text-[var(--tx)]">
                      {o.v === 'read-only' ? '🔒' : o.v === 'workspace-write' ? '✏️' : '🌐'} {o.label}
                    </div>
                    <div className="mt-1 leading-relaxed text-[var(--tx-mute)]">{o.desc}</div>
                    {on && <div className="mt-1 text-[10px] text-[var(--ok-tx)]">✓ 当前默认</div>}
                  </button>
                )
              })}
            </div>
            <p className="mt-3 text-[10px] leading-relaxed text-[var(--tx-faint)]">
              说明：不同 CLI 的隔离强度不同——DeepSeek Harness 与 Codex 由自身沙箱强制（越界写/危险命令会被拒绝）；Claude Code
              的「工作区可写」通过权限模式与工具白名单实现。注意：受限模式是**自动拒绝**而非弹窗询问（CLI 无头通道没有人工审批）——主智能体容器本身就是隔离环境，日常建议用「完全访问」；受限档位适合你有意收紧时使用。
            </p>
          </section>
          </>)}

{tab === 'cli' && (<>
          <section className="rounded-xl border border-[var(--line-soft)] bg-[var(--raise)] p-5">
            <h2 className="mb-1 font-semibold">工具审批</h2>
            <p className="mb-3 text-xs text-[var(--tx-mute)]">
              智能体使用敏感工具（联网抓取、读写工作区、创建智能体/群、后台任务）前会先请你批准——消息里出现 🔐 审批卡片，允许后才会执行，5 分钟未处理自动拒绝。另：当工作区权限不是「完全访问」时，后台任务命令若引用了本会话工作区之外的路径，无论此开关是否开启都会先请你审批。开启时，CLI 智能体经平台接口<b>创建定时任务、提交后台任务</b>同样会出审批卡（查看、删除、停用不需要批准）；CLI 的文件与 shell 操作仍只受工作区权限档位约束，不经过此项。**会话运行权限为「完全访问」时视为已预先授权，不再弹审批卡**——只有受限（只读/工作区可写）会话才需要。
            </p>
            <label className="flex w-fit cursor-pointer items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={settings.requireToolApproval !== false}
                onChange={async (e) => {
                  try {
                    await api.settings.set({ requireToolApproval: e.target.checked })
                    await refresh()
                    showToast(e.target.checked ? '已开启工具审批' : '已关闭工具审批', 'info')
                  } catch (err: any) {
                    showToast(err?.message ?? '设置失败', 'error')
                  }
                }}
              />
              工具调用需要我批准
            </label>
          </section>
          </>)}

          {/* 提供商 */}
{tab === 'models' && (<>
          <section className={cardCls}>
            <div className="mb-1 flex items-center">
              <h2 className="font-semibold">提供商</h2>
              {editing === null && (
                <button onClick={startNew} className={`${btnPrimary} ml-auto text-xs`}>
                  ＋ 添加提供商
                </button>
              )}
            </div>
            <p className="mb-4 text-xs text-[var(--tx-mute)]">
              任何 OpenAI 兼容服务：DeepSeek（https://api.deepseek.com/v1）、OpenAI、Moonshot、SiliconFlow、Ollama（
              http://127.0.0.1:11434/v1）等。API Key 仅存本机（加密）。
            </p>

            {providers.length === 0 && editing === null && (
              <div className="rounded-lg border border-dashed border-[var(--line)] p-6 text-center text-xs text-[var(--tx-mute)]">
                还没有提供商，点右上角添加一个。
              </div>
            )}

            <div className="flex flex-col gap-2">
              {providers.map((p) => {
                const tr = testResults[p.id]
                return (
                  <div key={p.id} className="rounded-lg border border-[var(--line-soft)] bg-[var(--sunk)] p-3">
                    <div className="flex items-center gap-3">
                      <span className="font-medium">{p.name}</span>
                      <span className="truncate text-xs text-[var(--tx-mute)]">{p.baseUrl}</span>
                      <span className="text-[10px] text-[var(--tx-mute)]">
                        {p.models.length} 个模型{p.hasKey ? '' : ' · 未填 Key'}
                      </span>
                      <div className="ml-auto flex shrink-0 gap-2">
                        <button onClick={() => void testProvider(p)} className={`${btnGhost} text-xs`} disabled={tr === 'loading'}>
                          {tr === 'loading' ? '测试中…' : '测试'}
                        </button>
                        <button onClick={() => startEdit(p)} className={`${btnGhost} text-xs`}>
                          编辑
                        </button>
                        <button onClick={() => void removeProvider(p)} className={`${btnGhost} text-xs text-[var(--danger-tx)]`}>
                          删除
                        </button>
                      </div>
                    </div>
                    {tr && tr !== 'loading' && (
                      <div className={`mt-2 text-xs ${tr.ok ? 'text-[var(--ok-tx)]' : 'text-[var(--danger-tx)]'}`}>
                        {tr.ok ? `✓ 连通（${tr.latencyMs}ms）回复：${tr.reply}` : `✗ ${tr.error}`}
                      </div>
                    )}
                  </div>
                )
              })}
            </div>

            {editing !== null && (
              <div className="mt-4 rounded-lg border border-indigo-500/30 bg-indigo-500/5 p-4">
                <h3 className="mb-3 text-sm font-semibold">{editing === 'new' ? '添加提供商' : `编辑「${editing.name}」`}</h3>
                <div className="flex flex-col gap-3">
                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className={labelCls}>名称</label>
                      <input
                        className={inputCls}
                        placeholder="例如 DeepSeek"
                        value={form.name}
                        onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
                      />
                    </div>
                    <div>
                      <label className={labelCls}>API Key</label>
                      <input
                        className={inputCls}
                        type="password"
                        placeholder={editing === 'new' ? 'sk-…' : '留空保持不变'}
                        value={form.apiKey}
                        onChange={(e) => setForm((f) => ({ ...f, apiKey: e.target.value }))}
                      />
                    </div>
                  </div>
                  <div>
                    <label className={labelCls}>Base URL</label>
                    <input
                      className={inputCls}
                      placeholder="https://api.deepseek.com/v1"
                      value={form.baseUrl}
                      onChange={(e) => setForm((f) => ({ ...f, baseUrl: e.target.value }))}
                    />
                  </div>
                  <div>
                    <div className="mb-1 flex items-center justify-between">
                      <label className={labelCls}>模型列表（每行一个）</label>
                      <button
                        type="button"
                        onClick={() => void fetchModelsFromServer()}
                        disabled={fetching}
                        className="rounded-lg border border-[var(--line)] px-2.5 py-1 text-xs text-[var(--accent-tx)] hover:bg-[var(--hover)] disabled:opacity-40"
                      >
                        {fetching ? '获取中…' : '↓ 获取模型'}
                      </button>
                    </div>
                    <textarea
                      className={`${inputCls} min-h-20 font-mono text-xs`}
                      placeholder={'deepseek-chat\ndeepseek-reasoner'}
                      value={form.modelsText}
                      onChange={(e) => setForm((f) => ({ ...f, modelsText: e.target.value }))}
                    />
                  </div>
                  <div>
                    <label className={labelCls}>自动压缩：上下文达到模型窗口的百分比（0 = 关闭）</label>
                    <div className="flex items-center gap-2">
                      <input
                        className={`${inputCls} w-28`}
                        type="number"
                        min={0}
                        max={100}
                        value={form.ctxPercentText}
                        onChange={(e) => setForm((f) => ({ ...f, ctxPercentText: e.target.value }))}
                      />
                      <span className="text-xs text-[var(--tx-mute)]">%（默认 90）</span>
                    </div>
                    <label className="mt-2 flex cursor-pointer items-center gap-2 text-xs text-[var(--tx-dim)]">
                      <input type="checkbox" checked={form.vision} onChange={(e) => setForm((f) => ({ ...f, vision: e.target.checked }))} />
                      📷 模型支持图片（看图）
                      <span className="text-[var(--tx-faint)]">— 关闭后图片只作附件链接，不会传给模型</span>
                    </label>
                    {form.modelsText
                      .split(/\r?\n/)
                      .map((s) => s.trim())
                      .filter(Boolean)
                      .map((m) => (
                        <div key={m} className="mt-1.5 flex items-center gap-2 text-xs">
                          <span className="w-44 truncate font-mono text-[var(--tx-dim)]" title={m}>
                            {m}
                          </span>
                          <input
                            className={`${inputCls} h-7 w-32 font-mono`}
                            placeholder="上下文 tokens"
                            value={form.modelCtx[m] ?? ''}
                            onChange={(e) => setForm((f) => ({ ...f, modelCtx: { ...f.modelCtx, [m]: e.target.value } }))}
                          />
                          {form.modelCtx[m] ? (
                            <span className="text-[var(--tx-faint)]">
                              → 约 {Math.round((Number(form.modelCtx[m]) * (Number(form.ctxPercentText) || 0)) / 1000)}k token 时自动折叠
                            </span>
                          ) : (
                            <span className="text-[var(--tx-faint)]">未知则不自动压缩</span>
                          )}
                        </div>
                      ))}
                    <p className="mt-1.5 text-[10px] leading-relaxed text-[var(--tx-mute)]">
                      「↓ 获取模型」会拉取该服务的模型列表并尽力探测各模型最大上下文（OpenAI /models 标准字段与
                      llama.cpp 的 /props）。达到 窗口 × 百分比 时，系统自动把最近窗口以外的旧对话折叠成"前情提要"；数据库原始消息不受影响。
                    </p>
                  </div>
                  <div className="flex gap-2">
                    <button
                      onClick={() => void saveProvider()}
                      disabled={saving || !form.name.trim() || !form.baseUrl.trim()}
                      className={btnPrimary}
                    >
                      {saving ? '保存中…' : '保存'}
                    </button>
                    <button onClick={() => setEditing(null)} className={btnGhost}>
                      取消
                    </button>
                  </div>
                </div>
              </div>
            )}
          </section>
          </>)}

{tab === 'skills' && <SkillsSection />}


{tab === 'usage' && <UsageCard />}

{tab === 'appearance' && <AppearanceSection />}
        </div>
      </div>
    </div>
  )
}

function fmtNum(n: number): string {
  if (n >= 10000) return (n / 1000).toFixed(1) + 'k'
  return String(n)
}

function AppearanceSection() {
  const themePref = useStore((s) => s.themePref)
  const setThemePref = useStore((s) => s.setThemePref)
  const options = [
    { k: 'auto' as const, icon: '🌗', title: '跟随系统', desc: '自动匹配设备的浅色/深色外观，随时切换' },
    { k: 'light' as const, icon: '☀️', title: '白天', desc: '浅色界面，适合明亮环境' },
    { k: 'dark' as const, icon: '🌙', title: '黑夜', desc: '深色界面，适合暗光环境、更护眼' },
  ]
  return (
    <section className={cardCls}>
      <h2 className="mb-1 font-semibold">主题</h2>
      <p className="mb-4 text-xs text-[var(--tx-mute)]">界面配色方案，立即生效并保存在本机（各设备可分别设置）。</p>
      <div className="grid gap-2 [grid-template-columns:repeat(auto-fill,minmax(200px,1fr))]">
        {options.map((o) => (
          <button
            key={o.k}
            type="button"
            onClick={() => setThemePref(o.k)}
            className={`rounded-lg border p-3 text-left transition ${themePref === o.k ? 'border-indigo-500 bg-indigo-500/10' : 'border-[var(--line)] hover:bg-[var(--hover)]'}`}
          >
            <div className="flex items-center gap-2">
              <span className="text-lg">{o.icon}</span>
              <span className="font-medium text-[var(--tx)]">{o.title}</span>
              {themePref === o.k && <span className="ml-auto text-xs text-[var(--accent-tx)]">✓ 当前</span>}
            </div>
            <div className="mt-1 text-[10px] leading-relaxed text-[var(--tx-mute)]">{o.desc}</div>
          </button>
        ))}
      </div>
    </section>
  )
}

function UsageCard() {
  const [usage, setUsage] = useState<import('../../../shared/protocol.ts').UsageSummary | null>(null)
  const [loading, setLoading] = useState(false)

  const load = async () => {
    setLoading(true)
    try {
      setUsage(await api.usage.get())
    } catch (e: any) {
      useStore.getState().showToast(e?.message ?? '加载用量失败', 'error')
    } finally {
      setLoading(false)
    }
  }

  if (!usage) {
    return (
      <section className={cardCls}>
        <h2 className="mb-1 font-semibold">用量统计</h2>
        <p className="mb-3 text-xs text-[var(--tx-mute)]">各模型的调用次数与 token 消耗。</p>
        <button onClick={() => void load()} disabled={loading} className={btnPrimary}>
          {loading ? '加载中…' : '查看用量'}
        </button>
      </section>
    )
  }

  const maxDay = Math.max(1, ...usage.byDay.map((d) => d.tokens))
  return (
    <section className={cardCls}>
      <div className="mb-3 flex items-center">
        <h2 className="font-semibold">用量统计</h2>
        <button onClick={() => void load()} className={`${btnGhost} ml-auto text-xs`}>
          刷新
        </button>
      </div>
      <div className="mb-4 grid grid-cols-3 gap-3 text-center">
        {[
          ['调用次数', usage.totals.calls],
          ['输入 tokens', usage.totals.promptTokens],
          ['输出 tokens', usage.totals.completionTokens],
        ].map(([label, val]) => (
          <div key={label} className="rounded-lg bg-[var(--sunk)] py-3">
            <div className="text-lg font-semibold text-[var(--accent-tx)]">{fmtNum(val as number)}</div>
            <div className="text-[10px] text-[var(--tx-mute)]">{label}</div>
          </div>
        ))}
      </div>

      {usage.byModel.length > 0 && (
        <table className="mb-4 w-full text-left text-xs">
          <thead className="text-[var(--tx-mute)]">
            <tr>
              <th className="py-1 font-normal">提供商 / 模型</th>
              <th className="py-1 text-right font-normal">次数</th>
              <th className="py-1 text-right font-normal">输入</th>
              <th className="py-1 text-right font-normal">输出</th>
            </tr>
          </thead>
          <tbody>
            {usage.byModel.map((m, i) => (
              <tr key={i} className="border-t border-[var(--line-soft)]">
                <td className="py-1.5">
                  <span className="text-[var(--tx-dim)]">{m.provider}/</span>
                  {m.model}
                </td>
                <td className="py-1.5 text-right tabular-nums">{m.calls}</td>
                <td className="py-1.5 text-right tabular-nums text-[var(--tx-dim)]">{fmtNum(m.promptTokens)}</td>
                <td className="py-1.5 text-right tabular-nums text-[var(--tx-dim)]">{fmtNum(m.completionTokens)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {usage.byDay.length > 0 && (
        <div>
          <div className="mb-1.5 text-xs text-[var(--tx-mute)]">近期按天 token</div>
          <div className="flex h-20 items-end gap-1">
            {usage.byDay.map((d) => (
              <div
                key={d.day}
                className="group relative flex-1 rounded-t bg-indigo-500/40 hover:bg-indigo-500/70"
                style={{ height: `${Math.max(3, (d.tokens / maxDay) * 100)}%` }}
                title={`${d.day}：${d.calls} 次 / ${d.tokens} tokens`}
              />
            ))}
          </div>
        </div>
      )}
    </section>
  )
}

function SkillsSection() {
  const skills = useStore((s) => s.skills)
  const settings = useStore((s) => s.settings)
  const refresh = useStore((s) => s.refreshStatic)
  const showToast = useStore((s) => s.showToast)
  const toggleSkillFavorite = useStore((s) => s.toggleSkillFavorite)
  const [editing, setEditing] = useState<{ id: string | null; name: string; emoji: string; description: string; content: string } | null>(null)
  const [saving, setSaving] = useState(false)

  const openNew = () => setEditing({ id: null, name: '', emoji: '⚡', description: '', content: '' })
  const openEdit = (sk: (typeof skills)[number]) =>
    setEditing({ id: sk.id, name: sk.name, emoji: sk.emoji, description: sk.description, content: sk.content })

  const save = async () => {
    if (!editing) return
    setSaving(true)
    try {
      if (editing.id) await api.skills.update(editing.id, { name: editing.name, emoji: editing.emoji, description: editing.description, content: editing.content })
      else await api.skills.create({ name: editing.name, emoji: editing.emoji, description: editing.description, content: editing.content })
      await refresh()
      setEditing(null)
      showToast('技能已保存', 'info')
    } catch (e: any) {
      showToast(e?.message ?? '保存失败', 'error')
    } finally {
      setSaving(false)
    }
  }

  const del = async (id: string, name: string) => {
    if (!window.confirm(`删除技能「${name}」？不可恢复。`)) return
    try {
      await api.skills.del(id)
      await refresh()
    } catch (e: any) {
      showToast(e?.message ?? '删除失败', 'error')
    }
  }

  const set = (patch: Partial<NonNullable<typeof editing>>) => setEditing((e) => (e ? { ...e, ...patch } : e))
  const valid = editing && editing.name.trim() && editing.content.trim()

  const otherSkills = skills.filter((sk) => !sk.isBasic)

  return (
    <section className={cardCls}>
      <div className="mb-1 flex items-center">
        <h2 className="font-semibold">技能</h2>
      </div>
      <p className="mb-4 text-xs text-[var(--tx-mute)]">
        在聊天输入框输入 <code className="rounded bg-[var(--hover2)] px-1">/</code> 唤起技能；也可在群设置勾选为群技能，群成员免 / 直接生效。另有 5 条
        <b className="text-[var(--tx-dim)]">基本技能</b>（后台任务、计划、澄清、诚实、交付规范）在所有会话自动生效，不在此列出。
      </p>

      {!editing && otherSkills.length > 0 && (
        <div className="mb-3 rounded-lg border border-[var(--line-soft)] bg-[var(--hover)] p-3">
          <div className="mb-1 text-xs font-medium text-[var(--tx-dim)]">📌 默认群技能</div>
          <div className="mb-2 text-[10px] leading-relaxed text-[var(--tx-mute)]">勾选后，新建群（包括主智能体建的群）会自动带上这些技能；单个群仍可在群设置里增减。</div>
          <div className="flex flex-wrap gap-1.5">
            {otherSkills.map((sk) => {
              const on = (settings.defaultGroupSkillIds ?? []).includes(sk.id)
              return (
                <button
                  key={sk.id}
                  onClick={async () => {
                    const cur = settings.defaultGroupSkillIds ?? []
                    const next = on ? cur.filter((x) => x !== sk.id) : [...cur, sk.id]
                    try {
                      await api.settings.set({ defaultGroupSkillIds: next })
                      await refresh()
                    } catch (e: any) {
                      showToast(e?.message ?? '设置失败', 'error')
                    }
                  }}
                  className={`rounded-full border px-2.5 py-1 text-xs transition ${on ? 'border-indigo-500 bg-indigo-500/15 text-[var(--accent-tx)]' : 'border-[var(--line)] text-[var(--tx-mute)] hover:bg-[var(--hover)]'}`}
                >
                  {on ? '✓ ' : ''}{sk.emoji} /{sk.name}
                </button>
              )
            })}
          </div>
        </div>
      )}

      {!editing && (
        <div className="flex flex-col gap-2">
          <div className="mt-2 flex items-center">
            <span className="text-xs font-medium text-[var(--tx-dim)]">其他技能（/ 调用）</span>
            {!editing && (
              <button onClick={openNew} className={`${btnPrimary} ml-auto text-xs`}>
                ＋ 新建技能
              </button>
            )}
          </div>
          {otherSkills.length === 0 && <div className="text-xs text-[var(--tx-mute)]">还没有其他技能。</div>}
          {otherSkills.length > 0 && (
            <div className="grid gap-2 [grid-template-columns:repeat(auto-fill,minmax(320px,1fr))]">
              {otherSkills.map((sk) => (
                <div key={sk.id} className="flex flex-col rounded-lg border border-[var(--line)] bg-[var(--sunk)] p-3">
                  <div className="flex items-start gap-2.5">
                    <span className="select-none text-lg">{sk.emoji}</span>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="truncate font-mono text-sm font-medium">/{sk.name}</span>
                        {sk.builtin && <span className="shrink-0 rounded bg-[var(--hover2)] px-1.5 py-0.5 text-[10px] text-[var(--tx-dim)]">内置</span>}
                        <button
                          onClick={() => void toggleSkillFavorite(sk)}
                          title={sk.favorite ? '取消收藏' : '收藏（/ 菜单与列表置顶）'}
                          className={`ml-auto shrink-0 px-1 text-lg leading-none transition-colors ${sk.favorite ? 'text-[var(--warn-tx)]' : 'text-[var(--tx-faint)] hover:text-[var(--warn-tx)]'}`}
                        >
                          {sk.favorite ? '★' : '☆'}
                        </button>
                      </div>
                      <div className="mt-0.5 line-clamp-2 text-xs text-[var(--tx-mute)]">{sk.description || '（无简介）'}</div>
                    </div>
                  </div>
                  <div className="mt-1.5 line-clamp-2 min-h-7 whitespace-pre-wrap text-[10px] text-[var(--tx-faint)]">{sk.content}</div>
                  <div className="mt-2 flex justify-end gap-1 border-t border-[var(--line-soft)] pt-2">
                    <button onClick={() => openEdit(sk)} className={`${btnGhost} text-xs`}>编辑</button>
                    <button onClick={() => void del(sk.id, sk.name)} className={`${btnGhost} text-xs text-[var(--danger-tx)]`}>删除</button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {editing && (
        <div className="flex flex-col gap-3">
          <div className="grid grid-cols-[1fr_5rem] gap-3">
            <div>
              <label className={labelCls}>技能名（唯一，用于 /命令，中英文数字）*</label>
              <input className={`${inputCls} font-mono`} value={editing.name} onChange={(e) => set({ name: e.target.value })} placeholder="例如：commit-msg" />
            </div>
            <div>
              <label className={labelCls}>emoji</label>
              <input className={`${inputCls} text-center`} value={editing.emoji} maxLength={4} onChange={(e) => set({ emoji: e.target.value })} />
            </div>
          </div>
          <div>
            <label className={labelCls}>一句话简介（列表里展示，帮自己想起来它是干嘛的）</label>
            <input className={inputCls} value={editing.description} onChange={(e) => set({ description: e.target.value })} placeholder="例如：按 Conventional Commits 生成提交信息" />
          </div>
          <div>
            <label className={labelCls}>技能指令（注入本轮的提示词）*</label>
            <textarea className={`${inputCls} min-h-32 font-mono text-xs leading-relaxed`} value={editing.content} onChange={(e) => set({ content: e.target.value })} placeholder="当用户使用该技能时，你应当……" />
          </div>
          <div className="flex gap-2">
            <button onClick={() => void save()} disabled={saving || !valid} className={btnPrimary}>
              {saving ? '保存中…' : '保存'}
            </button>
            <button onClick={() => setEditing(null)} className={btnGhost}>取消</button>
          </div>
        </div>
      )}
    </section>
  )
}
