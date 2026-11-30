import { useState } from 'react'
import { useStore } from '../store.ts'

const inputCls =
  'w-full rounded-lg border border-white/10 bg-black/30 px-3 py-2 outline-none placeholder:text-slate-600 focus:border-indigo-500/50'
const btnPrimary = 'rounded-lg bg-indigo-600 px-3.5 py-1.5 text-white hover:bg-indigo-500 disabled:opacity-40'
const btnGhost = 'rounded-lg border border-white/10 px-3 py-1.5 text-slate-300 hover:bg-white/5'

export default function NewGroupDialog({ onClose }: { onClose: () => void }) {
  const agents = useStore((s) => s.agents)
  const createGroup = useStore((s) => s.createGroup)
  const [title, setTitle] = useState('')
  const [selected, setSelected] = useState<Set<string>>(new Set())

  const toggle = (id: string) =>
    setSelected((s) => {
      const next = new Set(s)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })

  const submit = async () => {
    if (selected.size === 0) return
    await createGroup(title, [...selected])
    onClose()
  }

  return (
    <div className="fixed inset-0 z-40 flex items-center justify-center bg-black/60 p-4" onClick={onClose}>
      <div className="w-full max-w-md rounded-xl border border-white/10 bg-[#141a23] p-5" onClick={(e) => e.stopPropagation()}>
        <h3 className="mb-4 text-base font-semibold">新建群聊</h3>
        <div className="flex flex-col gap-3">
          <div>
            <label className="mb-1 block text-xs text-slate-400">群名称</label>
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
            <label className="mb-1 block text-xs text-slate-400">
              邀请成员 *（{selected.size} 已选）— 你本人会自动在群里
            </label>
            <div className="max-h-64 overflow-y-auto rounded-lg border border-white/10">
              {agents.map((a) => (
                <label
                  key={a.id}
                  className="flex cursor-pointer items-center gap-3 border-b border-white/5 px-3 py-2 last:border-0 hover:bg-white/5"
                >
                  <input type="checkbox" checked={selected.has(a.id)} onChange={() => toggle(a.id)} />
                  <span className="select-none text-lg">{a.avatar}</span>
                  <span className="min-w-0">
                    <span className="font-medium">{a.name}</span>
                    {a.isParent && <span className="ml-1.5 rounded bg-indigo-500/20 px-1 py-0.5 text-[10px] text-indigo-300">主</span>}
                    <span className="block truncate text-xs text-slate-500">{a.tagline || '（无简介）'}</span>
                  </span>
                </label>
              ))}
            </div>
          </div>
          <div className="mt-1 flex gap-2">
            <button onClick={() => void submit()} disabled={selected.size === 0} className={btnPrimary}>
              创建群聊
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
