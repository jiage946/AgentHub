// 主智能体 DM 的运行模式切换：模型 API ⇄ 本机 CLI + 工作区（按会话生效）
import { useEffect, useRef, useState } from 'react'
import { useStore } from '../store.ts'
import { api } from '../api.ts'
import type { CliBackendInfo, CliBackendKind, CliPermission, ConversationDto } from '../../../shared/protocol.ts'
import { CLI_PERMISSION_OPTIONS } from '../../../shared/protocol.ts'

const LABEL: Record<CliBackendKind, string> = { dsh: 'DeepSeek Harness', codex: 'Codex CLI', claude: 'Claude Code' }
const EMOJI: Record<CliBackendKind, string> = { dsh: '🐳', codex: '🟢', claude: '🟠' }

const short = (p: string) => (p.length <= 28 ? p : '…' + p.slice(-27))

export default function RunModeChip({ conv }: { conv: ConversationDto }) {
  const setCliMode = useStore((s) => s.setCliMode)
  const showToast = useStore((s) => s.showToast)
  const msgs = useStore((s) => s.messages[conv.id])
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [backends, setBackends] = useState<CliBackendInfo[] | null>(null)
  const [pending, setPending] = useState<CliBackendKind | null>(conv.cliKind ?? null)
  const [ws, setWs] = useState(conv.cliWorkspace ?? '/workspaces/')
  const [perm, setPerm] = useState<CliPermission | null>(conv.cliPermission ?? null)
  const [browse, setBrowse] = useState<{ path: string; parent: string | null; dirs: { name: string; path: string }[] } | null>(null)
  const rootRef = useRef<HTMLDivElement>(null)

  const active = conv.cliKind ?? null

  useEffect(() => {
    setPending(conv.cliKind ?? null)
    setWs(conv.cliWorkspace ?? '/workspaces/')
    setPerm(conv.cliPermission ?? null)
  }, [conv.id, conv.cliKind, conv.cliWorkspace, conv.cliPermission])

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

  const apply = async (kind: CliBackendKind | null, workspace?: string, permission?: CliPermission | null) => {
    setBusy(true)
    const ok = await setCliMode(conv.id, kind, kind ? workspace ?? ws : null, kind ? permission ?? perm : null)
    setBusy(false)
    if (ok) showToast(kind ? `已切换：${LABEL[kind]} · ${workspace ?? ws}` : '已切回模型 API', 'info')
    if (ok && kind === null) setOpen(false)
  }

  const createAndUse = async () => {
    const p = ws.trim()
    if (!p.startsWith('/')) return showToast('请填写绝对路径', 'error')
    setBusy(true)
    try {
      await api.mkdirWorkspace(p)
      setPending('dsh')
      if (await setCliMode(conv.id, pending ?? 'dsh', p)) showToast(`已创建并切换：${p}`, 'info')
    } finally {
      setBusy(false)
    }
  }

  // 第一条消息后模式锁定：普通聊天不再显示芯片；工作区会话只显示静态标识。要改请新建对话。
  const started = !!msgs && msgs.length > 0
  if (started) {
    if (!active) return null
    return (
      <div
        title={`本对话运行模式已锁定：${LABEL[active]} · ${conv.cliWorkspace ?? ''}\n如需更换模式或工作区，请新建对话`}
        className="flex cursor-default items-center gap-1.5 rounded-lg border border-emerald-500/25 bg-emerald-500/[0.06] px-2 py-1 text-[11px] text-emerald-300/70"
      >
        <span>🔒 ⌨ {LABEL[active]}</span>
        <span className="max-w-40 truncate font-mono text-[10px] text-emerald-400/50">{short(conv.cliWorkspace ?? '')}</span>
      </div>
    )
  }

  return (
    <div ref={rootRef} className="relative">
      <button
        onClick={() => setOpen((v) => !v)}
        title={active ? `本会话主智能体经 ${LABEL[active]} 回答，工作区：${conv.cliWorkspace}` : '主智能体运行模式：模型 API 或本机 CLI（带工作区）'}
        className={`flex items-center gap-1.5 rounded-lg border px-2 py-1 text-[11px] transition ${
          active
            ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300 hover:bg-emerald-500/20'
            : 'border-white/10 text-slate-400 hover:bg-white/5'
        }`}
      >
        {active ? (
          <>
            <span>⌨ {LABEL[active]}</span>
            <span className="max-w-40 truncate font-mono text-[10px] text-emerald-400/70">{short(conv.cliWorkspace ?? '')}</span>
          </>
        ) : (
          <span>💬 模型 API</span>
        )}
        <span className="text-[9px] opacity-60">▾</span>
      </button>

      {open && (
        <div className="absolute bottom-full left-0 z-40 mb-2 w-96 rounded-xl border border-white/10 bg-[#161b24] p-3 text-xs shadow-2xl">
          <div className="mb-1.5 font-medium text-slate-300">主智能体运行模式（本对话第一条消息后锁定，要改请新建对话）</div>
          <div className="grid grid-cols-2 gap-1.5">
            <button
              disabled={busy}
              onClick={() => void apply(null)}
              className={`rounded-lg border p-2 text-left transition ${!active ? 'border-indigo-500 bg-indigo-500/10' : 'border-white/10 hover:bg-white/5'}`}
            >
              💬 模型 API
              <div className="mt-0.5 text-[10px] text-slate-500">普通对话，可建智能体/拉群</div>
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
                    if (conv.cliWorkspace) void apply(k, conv.cliWorkspace)
                  }}
                  className={`rounded-lg border p-2 text-left transition ${on ? 'border-emerald-500 bg-emerald-500/10' : 'border-white/10 hover:bg-white/5'}`}
                >
                  {EMOJI[k]} {LABEL[k]}
                  <div className={`mt-0.5 text-[10px] ${info === null || info?.available ? 'text-emerald-400/80' : 'text-slate-500'}`}>
                    {backends === null ? '检测中…' : info?.available ? `✓ ${info.version ?? '可用'}` : '✗ 本机未安装'}
                  </div>
                </button>
              )
            })}
          </div>

          {(pending ?? active) && (
            <div className="mt-2 border-t border-white/5 pt-2">
              <div className="mb-1 text-[10px] text-slate-500">工作区权限（默认继承「设置」里的全局档位）</div>
              <div className="mb-2 grid grid-cols-4 gap-1">
                <button
                  disabled={busy}
                  onClick={() => {
                    setPerm(null)
                    if (active) void apply(active, undefined, null)
                  }}
                  className={`rounded-lg border px-1.5 py-1.5 text-[10px] transition ${perm === null ? 'border-emerald-500 bg-emerald-500/10 text-emerald-300' : 'border-white/10 text-slate-400 hover:bg-white/5'}`}
                >
                  继承默认
                </button>
                {CLI_PERMISSION_OPTIONS.map((o) => (
                  <button
                    key={o.v}
                    disabled={busy}
                    title={o.desc}
                    onClick={() => {
                      setPerm(o.v)
                      if (active) void apply(active, undefined, o.v)
                    }}
                    className={`rounded-lg border px-1.5 py-1.5 text-[10px] transition ${perm === o.v ? 'border-emerald-500 bg-emerald-500/10 text-emerald-300' : 'border-white/10 text-slate-400 hover:bg-white/5'}`}
                  >
                    {o.label}
                  </button>
                ))}
              </div>
              <div className="mb-1 text-[10px] text-slate-500">
                工作区绝对路径（CLI 在其中读写文件、执行命令；改目录会重开该 CLI 会话）
              </div>
              <div className="flex gap-1.5">
                <input
                  value={ws}
                  onChange={(e) => setWs(e.target.value)}
                  className="min-w-0 flex-1 rounded-lg border border-white/10 bg-black/30 px-2 py-1.5 font-mono text-[11px] outline-none focus:border-emerald-500/50"
                />
                <button
                  disabled={busy}
                  onClick={() => void apply(pending ?? active, ws.trim())}
                  className="rounded-lg bg-emerald-600 px-2.5 py-1.5 text-[11px] font-medium text-white hover:bg-emerald-500 disabled:opacity-40"
                >
                  应用
                </button>
                <button disabled={busy} onClick={() => void createAndUse()} title="创建该目录并切换过去" className="rounded-lg border border-white/10 px-2 py-1.5 text-[11px] text-slate-300 hover:bg-white/5 disabled:opacity-40">
                  新建
                </button>
              </div>
              {browse && (
                <div className="mt-1.5 max-h-40 overflow-y-auto rounded-lg border border-white/5 bg-black/20">
                  <div className="flex items-center gap-1 border-b border-white/5 px-2 py-1 text-[10px] text-slate-500">
                    {browse.parent !== null && (
                      <button className="hover:text-slate-300" onClick={() => void loadDir(browse.parent!)}>
                        ↩ {browse.parent}
                      </button>
                    )}
                    <span className="ml-auto font-mono">{browse.path}</span>
                  </div>
                  {browse.dirs.map((d) => (
                    <button
                      key={d.path}
                      className="flex w-full items-center gap-1.5 px-2 py-1 text-left font-mono text-[11px] text-slate-400 hover:bg-white/5"
                      onClick={() => void loadDir(d.path)}
                      onDoubleClick={() => setWs(d.path)}
                    >
                      📁 {d.name}
                      <span className="ml-auto text-[10px] text-slate-600">进入</span>
                    </button>
                  ))}
                  {browse.dirs.length === 0 && <div className="px-2 py-1.5 text-[10px] text-slate-600">（无子目录，可点「新建」）</div>}
                  <button className="w-full border-t border-white/5 px-2 py-1 text-left text-[10px] text-emerald-400/80 hover:bg-white/5" onClick={() => setWs(browse.path)}>
                    ⤴ 把工作区设为当前浏览的目录
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  )
}
