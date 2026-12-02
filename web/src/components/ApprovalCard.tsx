import { useStore } from '../store.ts'

type Approval = ReturnType<typeof useStore.getState>['approvals'][string]

const LABELS: Record<string, string> = {
  web_fetch: '抓取网页',
  ws_list: '查看工作区目录',
  ws_read: '读取工作区文件',
  ws_search: '搜索工作区内容',
  create_agent: '创建智能体',
  create_group: '创建群聊',
  invite_member: '邀请成员进群',
}

export default function ApprovalCard({ a }: { a: Approval }) {
  const respondApproval = useStore((s) => s.respondApproval)
  const tools = useStore((s) => s.tools)
  const label = LABELS[a.tool] || tools.find((t) => t.id === a.tool)?.name || a.tool
  return (
    <div className="ml-11 max-w-md rounded-xl border border-amber-500/40 bg-amber-500/[0.06] p-3 text-sm">
      <div className="mb-1 flex items-center gap-1.5 text-xs font-semibold text-[var(--warn-tx)]">
        🔐 工具审批
        <span className="font-normal text-[var(--warn-tx)]/60">5 分钟内未处理将自动拒绝</span>
      </div>
      <div className="text-[var(--tx)]">
        <b>{a.agentName}</b> 想要使用「{label}」
      </div>
      {a.argsBrief && <div className="mt-1 truncate rounded bg-[var(--overlay)] px-2 py-1 font-mono text-[11px] text-[var(--tx-dim)]" title={a.argsBrief}>{a.argsBrief}</div>}
      <div className="mt-2.5 flex gap-2">
        <button
          onClick={() => respondApproval(a.approvalId, 'allow')}
          className="rounded-lg bg-emerald-600 px-3 py-1 text-xs text-white hover:bg-emerald-500"
        >
          ✓ 允许
        </button>
        <button
          onClick={() => respondApproval(a.approvalId, 'always')}
          className="rounded-lg border border-[var(--line)] px-3 py-1 text-xs text-[var(--tx)] hover:bg-[var(--hover)]"
          title="本会话内此工具不再询问（重启服务后失效）"
        >
          本会话总是允许
        </button>
        <button
          onClick={() => respondApproval(a.approvalId, 'deny')}
          className="rounded-lg border border-red-500/30 px-3 py-1 text-xs text-[var(--danger-tx)] hover:bg-red-500/10"
        >
          ✕ 拒绝
        </button>
      </div>
    </div>
  )
}
