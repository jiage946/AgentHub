import { useMemo, useState } from 'react'
import { api } from '../api.ts'
import { useStore } from '../store.ts'
import type { CliBackendKind, CliPermission } from '../../../shared/protocol.ts'
import { CLI_PERMISSION_OPTIONS } from '../../../shared/protocol.ts'

const inputCls =
  'w-full rounded-lg border border-[var(--line)] bg-[var(--field)] px-3 py-2 outline-none placeholder:text-[var(--tx-faint)] focus:border-indigo-500/50'
const btnPrimary = 'rounded-lg bg-indigo-600 px-3.5 py-1.5 text-white hover:bg-indigo-500 disabled:opacity-40'
const btnGhost = 'rounded-lg border border-[var(--line)] px-3 py-1.5 text-[var(--tx)] hover:bg-[var(--hover)]'

const CLI_LABEL: Record<CliBackendKind, string> = { dsh: 'DeepSeek Harness', codex: 'Codex CLI', claude: 'Claude Code' }

export default function NewGroupDialog({ onClose }: { onClose: () => void }) {
  const agents = useStore((s) => s.agents)
  const conversations = useStore((s) => s.conversations)
  const wsKnown = useStore((s) => s.wsKnown)
  const createGroup = useStore((s) => s.createGroup)
  const setCliMode = useStore((s) => s.setCliMode)
  const [title, setTitle] = useState('')
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [work, setWork] = useState(false)
  const [task, setTask] = useState(false)
  const [cliKind, setCliKind] = useState<CliBackendKind>('dsh')
  const [workspace, setWorkspace] = useState('/workspaces/')
  const [permission, setPermission] = useState<CliPermission | ''>('')
  const [browse, setBrowse] = useState<{ path: string; parent: string | null; dirs: { name: string; path: string }[] } | null>(null)

  // 已有工作区：其他会话/CLI 智能体用过的目录 + 常驻目录清单，一键复用
  const recentWorkspaces = useMemo(() => {
    const set = new Set<string>()
    for (const p of wsKnown) set.add(p)
    for (const c of conversations) if (c.cliWorkspace) set.add(c.cliWorkspace)
    for (const a of agents) if (a.backend === 'cli' && a.workspace) set.add(a.workspace)
    set.delete(workspace.trim())
    return [...set].slice(0, 6)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conversations, agents, workspace])

  const loadDir = async (p: string) => {
    try {
      const r = await api.cliWorkspaces(p)
      setBrowse(r.error ? null : { path: r.path, parent: r.parent ?? null, dirs: r.dirs })
    } catch {
      setBrowse(null)
    }
  }

  const toggle = (id: string) =>
    setSelected((s) => {
      const next = new Set(s)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })

  const parent = agents.find((a) => a.isParent)
  const wsValid = workspace.trim().startsWith('/') && workspace.trim().length > 1

  const parentSelected = !!parent && selected.has(parent.id)
  /** 工作群实际工作区 = 所选路径/群名称（每群独立子目录，互不混文件；不存在时 CLI 启动自动创建） */
  const finalWs = (() => {
    const base = workspace.trim().replace(/\/+$/, '')
    const name = title.trim().replace(/[\\/\u0000-\u001f]/g, '-').replace(/^\.+$/, '')
    if (!base.startsWith('/') || base.length < 2 || !name) return ''
    if (base === '/' + name || base.endsWith('/' + name)) return base // 已手动带上了，不重复拼
    return base + '/' + name
  })()
  const submit = async () => {
    if (selected.size === 0) return
    const conv = await createGroup(title, [...selected], task)
    if (conv && work) await setCliMode(conv.id, cliKind, finalWs || workspace.trim(), permission || null)
    onClose()
  }

  const canSubmit = selected.size > 0 && (!work || (parentSelected && wsValid))

  return (
    <div className="fixed inset-0 z-40 flex items-center justify-center bg-[var(--overlay)] p-4">
      <div className="max-h-[92vh] w-full max-w-md overflow-y-auto rounded-xl border border-[var(--line)] bg-[var(--bg-card)] p-5">
        <h3 className="mb-4 text-base font-semibold">新建群聊</h3>
        <div className="flex flex-col gap-3">
          <div>
            <label className="mb-1 block text-xs text-[var(--tx-dim)]">群名称</label>
            <input
              className={inputCls}
              placeholder="例如：项目冲刺群"
              value={title}
              maxLength={40}
              onChange={(e) => setTitle(e.target.value)}
              autoFocus
            />
          </div>

          <div>
            <label className="mb-1 block text-xs text-[var(--tx-dim)]">群类型</label>
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => setWork(false)}
                className={`rounded-lg border p-2.5 text-left text-sm transition ${!work ? 'border-indigo-500 bg-indigo-500/10' : 'border-[var(--line)] hover:bg-[var(--hover)]'}`}
              >
                💬 普通群聊
                <div className="mt-0.5 text-[10px] text-[var(--tx-mute)]">纯讨论，成员用模型 API 发言</div>
              </button>
              <button
                type="button"
                onClick={() => {
                  setWork(true)
                  if (parent) setSelected((prev) => new Set([...prev, parent.id])) // 工作群必须包含主智能体（工作区的手）
                }}
                className={`rounded-lg border p-2.5 text-left text-sm transition ${work ? 'border-emerald-500 bg-emerald-500/10' : 'border-[var(--line)] hover:bg-[var(--hover)]'}`}
              >
                ⌨️ 工作群聊
                <div className="mt-0.5 text-[10px] text-[var(--tx-mute)]">主智能体带工作区进群，@ 它就能动手改文件</div>
              </button>
            </div>
          </div>

          <label className="flex cursor-pointer items-start gap-2 rounded-lg border border-[var(--line)] p-2.5 hover:bg-[var(--hover)]">
            <input type="checkbox" className="mt-0.5" checked={task} onChange={(e) => setTask(e.target.checked)} />
            <span className="text-sm">
              📋 任务群（协作交付）
              <span className="block text-[10px] text-[var(--tx-mute)]">锁定 @提及驱动 + 内置流程闭环纪律：每条发言必须 @交接下一步、求决策或明确收尾——适合多智能体把活跑完整。闲聊群不要开。</span>
            </span>
          </label>

          {work && (
            <div className="rounded-lg border border-emerald-500/20 bg-emerald-500/[0.04] p-3">
              <div className="mb-2 flex items-center gap-2 text-[11px] text-[var(--tx-mute)]">
                <span>主智能体的执行引擎：<span className="text-[var(--ok-tx)]">{CLI_LABEL[cliKind]}</span></span>
                <details className="relative">
                  <summary className="cursor-pointer list-none rounded border border-[var(--line)] px-1.5 py-0.5 text-[10px] text-[var(--tx-dim)] hover:bg-[var(--hover)]">
                    更换 ▾
                  </summary>
                  <div className="absolute left-0 top-full z-10 mt-1 w-44 rounded-lg border border-[var(--line)] bg-[var(--bg-pop)] p-1 shadow-xl">
                    {(['dsh', 'codex', 'claude'] as CliBackendKind[]).map((k) => (
                      <button
                        key={k}
                        type="button"
                        onClick={() => setCliKind(k)}
                        className={`flex w-full items-center gap-1.5 rounded px-2 py-1.5 text-left text-[11px] transition ${cliKind === k ? 'bg-emerald-500/10 text-[var(--ok-tx)]' : 'text-[var(--tx)] hover:bg-[var(--hover)]'}`}
                      >
                        {CLI_LABEL[k]}
                        {cliKind === k && <span className="ml-auto">✓</span>}
                      </button>
                    ))}
                  </div>
                </details>
              </div>
              <label className="mb-1 block text-xs text-[var(--tx-dim)]">工作区绝对路径 *</label>
              <div className="flex gap-1.5">
                <input
                  className={`${inputCls} font-mono text-xs`}
                  value={workspace}
                  onChange={(e) => setWorkspace(e.target.value)}
                  placeholder="/"
                />
                <button
                  type="button"
                  onClick={() => (browse ? setBrowse(null) : void loadDir(workspace.trim().startsWith('/') ? workspace.trim().replace(/\/+$/, '').slice(0, workspace.trim().lastIndexOf('/')) || '/workspaces' : '/workspaces'))}
                  className="shrink-0 rounded-lg border border-[var(--line)] px-2.5 text-xs text-[var(--tx)] hover:bg-[var(--hover)]"
                >
                  📁 {browse ? '收起' : '浏览'}
                </button>
              </div>
              {recentWorkspaces.length > 0 && (
                <div className="mt-1.5 flex flex-wrap items-center gap-1">
                  <span className="text-[10px] text-[var(--tx-mute)]">已有：</span>
                  {recentWorkspaces.map((w) => (
                    <button
                      key={w}
                      type="button"
                      onClick={() => setWorkspace(w)}
                      className={`rounded border px-1.5 py-0.5 font-mono text-[10px] transition ${workspace.trim() === w ? 'border-emerald-500 text-[var(--ok-tx)]' : 'border-[var(--line)] text-[var(--tx-dim)] hover:bg-[var(--hover)]'}`}
                    >
                      {w}
                    </button>
                  ))}
                </div>
              )}
              {work && (
                <div className="mt-1.5 text-[10px] text-[var(--tx-mute)]">
                  保存后实际使用的工作区：<span className={`font-mono ${finalWs ? 'text-[var(--ok-tx)]/90' : 'text-[var(--tx-faint)]'}`}>{finalWs || '（请先填写群名称与路径）'}</span>
                  <span className="text-[var(--tx-faint)]"> · 自动按群名建子目录，各群文件互不干扰</span>
                </div>
              )}
              {browse && (
                <div className="mt-1.5 max-h-36 overflow-y-auto rounded-lg border border-[var(--line-soft)] bg-[var(--sunk)]">
                  <div className="flex items-center gap-1 border-b border-[var(--line-soft)] px-2 py-1 text-[10px] text-[var(--tx-mute)]">
                    {browse.parent !== null && (
                      <button type="button" className="hover:text-[var(--tx)]" onClick={() => void loadDir(browse.parent!)}>
                        ↩ {browse.parent}
                      </button>
                    )}
                    <span className="ml-auto font-mono">{browse.path}</span>
                  </div>
                  {browse.dirs.map((d) => (
                    <button
                      key={d.path}
                      type="button"
                      className="flex w-full items-center gap-1.5 px-2 py-1 text-left font-mono text-[11px] text-[var(--tx-dim)] hover:bg-[var(--hover)]"
                      onClick={() => void loadDir(d.path)}
                      onDoubleClick={() => setWorkspace(d.path)}
                    >
                      📁 {d.name}
                      <span className="ml-auto text-[10px] text-[var(--tx-faint)]">进入 / 双击选中</span>
                    </button>
                  ))}
                  {browse.dirs.length === 0 && <div className="px-2 py-1.5 text-[10px] text-[var(--tx-faint)]">（无子目录）</div>}
                  <button
                    type="button"
                    className="w-full border-t border-[var(--line-soft)] px-2 py-1 text-left text-[10px] text-[var(--ok-tx)]/80 hover:bg-[var(--hover)]"
                    onClick={() => setWorkspace(browse.path)}
                  >
                    ⤴ 选择当前浏览的目录
                  </button>
                </div>
              )}
              <label className="mb-1 mt-2 block text-xs text-[var(--tx-dim)]">工作区权限</label>
              <select
                className={inputCls}
                value={permission}
                onChange={(e) => setPermission(e.target.value as CliPermission | '')}
              >
                <option value="">继承默认（设置页档位）</option>
                {CLI_PERMISSION_OPTIONS.map((o) => (
                  <option key={o.v} value={o.v}>
                    {o.label}
                  </option>
                ))}
              </select>
              <p className="mt-2 text-[10px] leading-relaxed text-[var(--tx-mute)]">
                其他成员都用各自配置发言（模型 API 或各自的 CLI+目录），这里只给主智能体配手。群里 <b className="text-[var(--tx-dim)]">@主智能体</b> 时它经该引擎在工作区干活；
                不 @ 就不动手（避免每条闲聊都起进程）。其他成员照常讨论，看得到它做了什么、可以点评。
                创建后可在输入框的模式芯片里改目录浏览选择；首条消息后模式锁定。
              </p>
            </div>
          )}

          <div>
            <label className="mb-1 block text-xs text-[var(--tx-dim)]">
              邀请成员 *（{selected.size} 已选）— 你本人会自动在群里
            </label>
            <div className="max-h-64 overflow-y-auto rounded-lg border border-[var(--line)]">
              {agents.map((a) => (
                <label
                  key={a.id}
                  className="flex cursor-pointer items-center gap-3 border-b border-[var(--line-soft)] px-3 py-2 last:border-0 hover:bg-[var(--hover)]"
                >
                  <input type="checkbox" checked={selected.has(a.id)} disabled={work && a.isParent} onChange={() => toggle(a.id)} />
                  <span className="select-none text-lg">{a.avatar}</span>
                  <span className="min-w-0">
                    <span className="font-medium">{a.name}</span>
                    {a.isParent && <span className="ml-1.5 rounded bg-indigo-500/20 px-1 py-0.5 text-[10px] text-[var(--accent-tx)]">主</span>}
                    {work && a.isParent && <span className="ml-1 text-[10px] text-[var(--ok-tx)]">工作群必含·已自动加入</span>}
                    <span className="block truncate text-xs text-[var(--tx-mute)]">{a.tagline || '（无简介）'}</span>
                  </span>
                </label>
              ))}
            </div>
          </div>

          <div className="mt-1 flex gap-2">
            <button onClick={() => void submit()} disabled={!canSubmit} className={btnPrimary}>
              {work ? '创建工作群' : '创建群聊'}
            </button>
            <button onClick={onClose} className={btnGhost}>
              取消
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
