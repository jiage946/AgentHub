// 主智能体 DM 的运行模式与权限控制：
//  - 模式（模型 API ⇄ CLI+工作区）：本对话第一条消息后锁定，要改请新建对话
//  - 工作区权限：独立控件，随时可调（下一轮生效）
import { useEffect, useMemo, useRef, useState } from 'react'
import { useStore } from '../store.ts'
import { api } from '../api.ts'
import type { CliBackendInfo, CliBackendKind, CliPermission, ConversationDto } from '../../../shared/protocol.ts'
import { CLI_PERMISSION_OPTIONS } from '../../../shared/protocol.ts'

const LABEL: Record<CliBackendKind, string> = { dsh: 'DeepSeek Harness', codex: 'Codex CLI', claude: 'Claude Code' }
const EMOJI: Record<CliBackendKind, string> = { dsh: '🐳', codex: '🟢', claude: '🟠' }

const short = (p: string) => (p.length <= 28 ? p : '…' + p.slice(-27))
const permLabel = (p: CliPermission) => CLI_PERMISSION_OPTIONS.find((o) => o.v === p)?.label ?? p

/** 工作区权限选择器：独立于模式锁定，随时可改 */
function PermChip({ conv }: { conv: ConversationDto }) {
  const setCliMode = useStore((s) => s.setCliMode)
  const settings = useStore((s) => s.settings)
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const ref = useRef<HTMLDivElement>(null)

  const current = conv.cliPermission ?? null
  const effective = current ?? settings.defaultCliPermission ?? 'full-access'

  useEffect(() => {
    if (!open) return
    const onDoc = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', onDoc)
    return () => document.removeEventListener('mousedown', onDoc)
  }, [open])

  const pick = async (v: CliPermission | null) => {
    setBusy(true)
    await setCliMode(conv.id, conv.cliKind ?? null, conv.cliWorkspace ?? null, v, conv.cliModel ?? null)
    setBusy(false)
    setOpen(false)
  }

  return (
    <div ref={ref} className="relative">
      <button
        onClick={() => setOpen((v) => !v)}
        disabled={busy}
        title={`工作区权限：${permLabel(effective)}（${current ? '本会话设定' : '继承设置页默认'}）\n权限可随时调整，下一条消息生效`}
        className="flex items-center gap-1 rounded-lg border border-[var(--line)] px-2 py-1 text-[11px] text-[var(--tx-dim)] transition hover:bg-[var(--hover)] disabled:opacity-50"
      >
        <span>🛡 {permLabel(effective)}</span>
        {!current && <span className="text-[9px] text-[var(--tx-faint)]">(默认)</span>}
        <span className="text-[9px] opacity-60">▾</span>
      </button>
      {open && (
        <div className="absolute bottom-full left-0 z-40 mb-2 w-56 rounded-xl border border-[var(--line)] bg-[var(--bg-pop)] p-1.5 text-xs shadow-2xl">
          <div className="px-2 py-1 text-[10px] text-[var(--tx-mute)]">工作区权限（随时可改，下一条消息生效）</div>
          <button
            onClick={() => void pick(null)}
            className={`flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left transition ${current === null ? 'bg-emerald-500/10 text-[var(--ok-tx)]' : 'hover:bg-[var(--hover)]'}`}
          >
            继承默认
            <span className="ml-auto text-[10px] text-[var(--tx-mute)]">{permLabel(effective)}</span>
            {current === null && <span>✓</span>}
          </button>
          {CLI_PERMISSION_OPTIONS.map((o) => (
            <button
              key={o.v}
              onClick={() => void pick(o.v)}
              className={`flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left transition ${current === o.v ? 'bg-emerald-500/10 text-[var(--ok-tx)]' : 'hover:bg-[var(--hover)]'}`}
              title={o.desc}
            >
              {o.label}
              {current === o.v && <span className="ml-auto">✓</span>}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

export default function RunModeChip({ conv }: { conv: ConversationDto }) {
  const setCliMode = useStore((s) => s.setCliMode)
  const showToast = useStore((s) => s.showToast)
  const providers = useStore((s) => s.providers)
  const settings = useStore((s) => s.settings)
  const msgs = useStore((s) => s.messages[conv.id])
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [backends, setBackends] = useState<CliBackendInfo[] | null>(null)
  const conversations = useStore((s) => s.conversations)
  const agents = useStore((s) => s.agents)
  const [ws, setWs] = useState(conv.cliWorkspace ?? '/workspaces/')
  const [browse, setBrowse] = useState<{ path: string; parent: string | null; dirs: { name: string; path: string }[] } | null>(null)
  // 已有工作区：其他会话 / CLI 智能体用过的目录，一键复用
  const recentWorkspaces = useMemo(() => {
    const set = new Set<string>()
    for (const c of conversations) if (c.cliWorkspace) set.add(c.cliWorkspace)
    for (const a of agents) if (a.backend === 'cli' && a.workspace) set.add(a.workspace)
    set.delete(ws.trim())
    return [...set].slice(0, 6)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conversations, agents])
  const [pending, setPending] = useState<CliBackendKind | null>(null)
  const rootRef = useRef<HTMLDivElement>(null)

  const active = conv.cliKind ?? null
  // 与后端锁一致：系统消息（建群/成员进出）不算"已开始"
  const started = !!msgs && msgs.some((m) => m.senderType !== "system" && m.kind !== "system")
  const defProvider = providers.find((x) => x.id === settings.defaultProviderId)
  const defaultModelLabel = defProvider && settings.defaultModelId ? `${defProvider.name} / ${settings.defaultModelId}` : ''

  useEffect(() => {
    setWs(conv.cliWorkspace ?? '/workspaces/')
    setPending(null)
  }, [conv.id])

  useEffect(() => {
    if (!open) return
    if (backends === null) api.cliBackends().then(setBackends).catch(() => setBackends([]))
    void loadDir(ws && ws !== '/' ? ws.replace(/\/+$/, '').slice(0, ws.lastIndexOf('/')) || '/' : '/workspaces')
    const onDoc = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', onDoc)
    return () => document.removeEventListener('mousedown', onDoc)
  }, [open])

  const loadDir = async (p: string) => {
    try {
      const r = await api.cliWorkspaces(p)
      setBrowse(r.error ? null : { path: r.path, parent: r.parent ?? null, dirs: r.dirs })
    } catch {
      setBrowse(null)
    }
  }

  const apply = async (kind: CliBackendKind | null, workspace?: string) => {
    setBusy(true)
    const ok = await setCliMode(conv.id, kind, kind ? workspace ?? ws : null, kind ? conv.cliPermission ?? null : null, kind ? conv.cliModel ?? null : null)
    setBusy(false)
    if (ok) showToast(kind ? `已切换：${LABEL[kind]} · ${workspace ?? ws}` : '已切回模型 API', 'info')
    if (ok && kind === null) setOpen(false)
  }

  const applyModel = async (ref: string | null) => {
    if (!active) return
    setBusy(true)
    const ok = await setCliMode(conv.id, active, conv.cliWorkspace, conv.cliPermission ?? null, ref)
    setBusy(false)
    if (ok) showToast(ref ? `模型已切换：${ref.split('::')[1]}` : '已改回 CLI 自身账号', 'info')
  }

  const createAndUse = async () => {
    const p = ws.trim()
    if (!p.startsWith('/')) return showToast('请填写绝对路径', 'error')
    setBusy(true)
    try {
      await api.mkdirWorkspace(p)
      if (await setCliMode(conv.id, pending ?? active ?? 'dsh', p, conv.cliPermission ?? null, conv.cliModel ?? null)) showToast(`已创建并切换：${p}`, 'info')
    } finally {
      setBusy(false)
    }
  }

  // —— 渲染 ——
  // 已开始的普通聊天：什么都不显示
  if (started && !active) return null

  // 已开始的工作区会话：模式锁定为静态标识，权限独立可调
  if (started && active) {
    return (
      <div className="flex items-center gap-1.5">
        <div
          title={`本对话运行模式已锁定：${LABEL[active]} · ${conv.cliWorkspace ?? ''}\n模型：${conv.cliModel === 'self' ? 'CLI 自身账号' : conv.cliModel ? `Agent Hub 配置（${conv.cliModel.split('::')[1]}）` : `跟随全局默认${defaultModelLabel ? '（' + defaultModelLabel + '）' : ''}`}\n如需更换模式或工作区，请新建对话`}
          className="flex cursor-default items-center gap-1.5 rounded-lg border border-emerald-500/25 bg-emerald-500/[0.06] px-2 py-1 text-[11px] text-[var(--ok-tx)]/70"
        >
          <span>🔒 ⌨ {LABEL[active]}</span>
          <span className="max-w-40 truncate font-mono text-[10px] text-[var(--ok-tx)]/50">{short(conv.cliWorkspace ?? '')}</span>
        </div>
        <PermChip conv={conv} />
      </div>
    )
  }

  // 未开始：模式选择器 + 权限（选了 CLI 时）
  return (
    <div ref={rootRef} className="relative flex items-center gap-1.5">
      <button
        onClick={() => setOpen((v) => !v)}
        title={active ? `本会话主智能体经 ${LABEL[active]} 回答，工作区：${conv.cliWorkspace}` : '主智能体运行模式：模型 API 或本机 CLI（带工作区）'}
        className={`flex items-center gap-1.5 rounded-lg border px-2 py-1 text-[11px] transition ${
          active
            ? 'border-emerald-500/40 bg-emerald-500/10 text-[var(--ok-tx)] hover:bg-emerald-500/20'
            : 'border-[var(--line)] text-[var(--tx-dim)] hover:bg-[var(--hover)]'
        }`}
      >
        {active ? (
          <>
            <span>⌨ {LABEL[active]}</span>
            <span className="max-w-40 truncate font-mono text-[10px] text-[var(--ok-tx)]/70">{short(conv.cliWorkspace ?? '')}</span>
          </>
        ) : (
          <span>💬 模型 API</span>
        )}
        <span className="text-[9px] opacity-60">▾</span>
      </button>
      {active && <PermChip conv={conv} />}

      {open && (
        <div className="absolute bottom-full left-0 z-40 mb-2 w-96 rounded-xl border border-[var(--line)] bg-[var(--bg-pop)] p-3 text-xs shadow-2xl">
          <div className="mb-1.5 font-medium text-[var(--tx)]">主智能体运行模式（本对话第一条消息后锁定，要改请新建对话）</div>
          <div className="grid grid-cols-2 gap-1.5">
            <button
              disabled={busy}
              onClick={() => void apply(null)}
              className={`rounded-lg border p-2 text-left transition ${!active ? 'border-indigo-500 bg-indigo-500/10' : 'border-[var(--line)] hover:bg-[var(--hover)]'}`}
            >
              💬 模型 API
              <div className="mt-0.5 text-[10px] text-[var(--tx-mute)]">普通对话，可建智能体/拉群</div>
            </button>
            {(['dsh', 'codex', 'claude'] as CliBackendKind[]).map((k) => {
              const info = backends?.find((b) => b.kind === k)
              const on = active === k
              return (
                <button
                  key={k}
                  disabled={busy}
                  onClick={() => {
                    setPending(k)
                    if (on) return
                    const typed = ws.trim()
                    const target = conv.cliWorkspace || (typed.startsWith('/') && typed.length > 1 ? typed : null)
                    if (target) void apply(k, target)
                  }}
                  className={`rounded-lg border p-2 text-left transition ${on ? 'border-emerald-500 bg-emerald-500/10' : 'border-[var(--line)] hover:bg-[var(--hover)]'}`}
                >
                  {EMOJI[k]} {LABEL[k]}
                  <div className={`mt-0.5 text-[10px] ${info === null || info?.available ? 'text-[var(--ok-tx)]/80' : 'text-[var(--tx-mute)]'}`}>
                    {backends === null ? '检测中…' : info?.available ? `✓ ${info.version ?? '可用'}` : `✗ 未找到`}
                  </div>
                </button>
              )
            })}
          </div>

          <div className="mt-2 border-t border-[var(--line-soft)] pt-2">
            <div className="mb-1 text-[10px] text-[var(--tx-mute)]">
              工作区绝对路径（CLI 在其中读写文件、执行命令；改目录会重开该 CLI 会话）
            </div>
            <div className="flex gap-1.5">
              <input
                value={ws}
                onChange={(e) => setWs(e.target.value)}
                className="min-w-0 flex-1 rounded-lg border border-[var(--line)] bg-[var(--overlay)] px-2 py-1.5 font-mono text-[11px] outline-none focus:border-emerald-500/50"
              />
              <button
                disabled={busy}
                onClick={() => void apply(pending ?? active ?? 'dsh', ws.trim())}
                className="rounded-lg bg-emerald-600 px-2.5 py-1.5 text-[11px] font-medium text-white hover:bg-emerald-500 disabled:opacity-40"
              >
                应用
              </button>
              <button disabled={busy} onClick={() => void createAndUse()} title="创建该目录并切换过去" className="rounded-lg border border-[var(--line)] px-2 py-1.5 text-[11px] text-[var(--tx)] hover:bg-[var(--hover)] disabled:opacity-40">
                新建
              </button>
            </div>
            {recentWorkspaces.length > 0 && (
              <div className="mt-1.5 flex flex-wrap items-center gap-1">
                <span className="text-[10px] text-[var(--tx-mute)]">已有：</span>
                {recentWorkspaces.map((w) => (
                  <button
                    key={w}
                    type="button"
                    disabled={busy}
                    onClick={() => setWs(w)}
                    className={`rounded border px-1.5 py-0.5 font-mono text-[10px] transition ${ws.trim() === w ? 'border-emerald-500 text-[var(--ok-tx)]' : 'border-[var(--line)] text-[var(--tx-dim)] hover:bg-[var(--hover)]'}`}
                  >
                    {w}
                  </button>
                ))}
              </div>
            )}
            {browse && (
              <div className="mt-1.5 max-h-40 overflow-y-auto rounded-lg border border-[var(--line-soft)] bg-[var(--sunk)]">
                <div className="flex items-center gap-1 border-b border-[var(--line-soft)] px-2 py-1 text-[10px] text-[var(--tx-mute)]">
                  {browse.parent !== null && (
                    <button className="hover:text-[var(--tx)]" onClick={() => void loadDir(browse.parent!)}>
                      ↩ {browse.parent}
                    </button>
                  )}
                  <span className="ml-auto font-mono">{browse.path}</span>
                </div>
                {browse.dirs.map((d) => (
                  <button
                    key={d.path}
                    className="flex w-full items-center gap-1.5 px-2 py-1 text-left font-mono text-[11px] text-[var(--tx-dim)] hover:bg-[var(--hover)]"
                    onClick={() => void loadDir(d.path)}
                    onDoubleClick={() => setWs(d.path)}
                  >
                    📁 {d.name}
                    <span className="ml-auto text-[10px] text-[var(--tx-faint)]">进入</span>
                  </button>
                ))}
                {browse.dirs.length === 0 && <div className="px-2 py-1.5 text-[10px] text-[var(--tx-faint)]">（无子目录，可点「新建」）</div>}
                <button className="w-full border-t border-[var(--line-soft)] px-2 py-1 text-left text-[10px] text-[var(--ok-tx)]/80 hover:bg-[var(--hover)]" onClick={() => setWs(browse.path)}>
                  ⤴ 把工作区设为当前浏览的目录
                </button>
              </div>
            )}
          </div>

          {false && active === 'dsh' && (
            <div className="mt-2 border-t border-[var(--line-soft)] pt-2 text-[10px] text-[var(--tx-mute)]">
              DeepSeek Harness 使用它自己的配置（凭据与模型都在 dsh 配置里），不跟随此处选择。
            </div>
          )}
          {active && (
            <div className="mt-2 border-t border-[var(--line-soft)] pt-2">
              <div className="mb-1 text-[10px] text-[var(--tx-mute)]">
                模型（默认跟随设置页的全局默认模型；也可指定其他供应商，或用 CLI 自身账号。对话开始后随模式一起锁定）
              </div>
              <select
                disabled={busy}
                value={conv.cliModel ?? ''}
                onChange={(e) => void applyModel(e.target.value || null)}
                className="w-full rounded-lg border border-[var(--line)] bg-[var(--overlay)] px-2 py-1.5 text-[11px] outline-none focus:border-emerald-500/50"
              >
                <option value="">🌐 跟随全局默认{defaultModelLabel ? `（${defaultModelLabel}）` : '（未配置）'}</option>
                {providers.flatMap((pv) =>
                  (pv.models ?? []).map((m) => (
                    <option key={`${pv.id}::${m}`} value={`${pv.id}::${m}`}>
                      🧩 Agent Hub · {pv.name} / {m}
                    </option>
                  )),
                )}
                <option value="self">🔑 {LABEL[active]} 自身账号（需本机已登录/配置该 CLI）</option>
              </select>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
