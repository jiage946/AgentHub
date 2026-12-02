// OpenAI Codex CLI（codex exec --json）适配器。
// 事件（codex-rs 现行格式）：thread.started / turn.* / item.started|updated|completed，
// item.type ∈ agent_message | reasoning | command_execution | file_change | ...
import type { CliBackendDef } from './types.ts'
import { briefify } from './types.ts'

export const codexBackend: CliBackendDef = {
  kind: 'codex',
  label: 'Codex CLI',
  bin: 'codex',
  hint: 'codex exec --json，沙箱 workspace-write；自动接入 Agent Hub 配置的模型，无需登录',
  build({ prompt, sessionId, permission, model }) {
    const sandbox = permission === 'read-only' ? 'read-only' : permission === 'full-access' ? 'danger-full-access' : 'workspace-write'
    // 沙箱默认断网，但 $AH_API（本容器 127.0.0.1:8787）是平台能力的入口：
    // 定时任务/后台任务等基本技能全靠它，受限沙箱也须放行网络（仅本机回环可用，技能层面自行约束）。
    const args = [
      'exec',
      '--json',
      '--sandbox',
      sandbox,
      '--skip-git-repo-check',
      '-c',
      'approval_policy="never"',
      '-c',
      'sandbox_workspace_write.network_access=true',
      '-c',
      'sandbox_read_only.network_access=true',
    ]
    let env: Record<string, string> | undefined
    if (model) {
      // 走 Agent Hub 配置的 OpenAI 兼容网关：注入临时 provider（key 经 env_key 传递，不落命令行）
      args.push(
        '-c', 'model_provider="ah"',
        '-c', 'model_providers.ah.name="Agent Hub"',
        '-c', `model_providers.ah.base_url="${model.baseUrl}"`,
        '-c', 'model_providers.ah.env_key="AH_CLI_API_KEY"',
        '-c', `model="${model.model}"`,
      )
      env = { AH_CLI_API_KEY: model.apiKey }
    }
    if (sessionId) args.push('resume', sessionId)
    args.push(prompt)
    return { cmd: 'codex', args, ...(env ? { env } : {}) }
  },
  parseLine(line) {
    let e: any
    try {
      e = JSON.parse(line)
    } catch {
      return []
    }
    const item = e.item ?? {}
    switch (e.type) {
      case 'thread.started':
        return e.thread_id || e.id ? [{ type: 'session', sessionId: String(e.thread_id ?? e.id) }] : []
      case 'item.started': {
        if (item.type === 'command_execution') {
          return [{ type: 'tool', callId: String(item.id ?? ''), name: 'shell', state: 'running', brief: String(item.command ?? '').slice(0, 100) }]
        }
        if (item.type === 'file_change') {
          return [{ type: 'tool', callId: String(item.id ?? ''), name: 'file_change', state: 'running', brief: briefify(item.changes ?? item) }]
        }
        return []
      }
      case 'item.completed': {
        if (item.type === 'error') return [] // 非致命告警（如模型元数据缺失），不影响后续输出
        if (item.type === 'reasoning') {
          const t =
            typeof item.text === 'string'
              ? item.text
              : Array.isArray(item.summary)
                ? item.summary.map((x: any) => (typeof x === 'string' ? x : String(x?.text ?? ''))).join('\n')
                : ''
          return t.trim() ? [{ type: 'thinking', text: t.trim() }] : []
        }
        if (item.type === 'agent_message' && typeof item.text === 'string' && item.text) {
          return [{ type: 'text', text: item.text }]
        }
        if (item.type === 'command_execution' || item.type === 'file_change') {
          const st = item.exit_code !== undefined && item.exit_code !== 0 ? 'error' : 'done'
          const brief = typeof item.aggregated_output === 'string' ? item.aggregated_output.replace(/\s+/g, ' ').slice(0, 60) : undefined
          return [{ type: 'tool', callId: String(item.id ?? ''), name: '', state: st, brief }]
        }
        return []
      }
      case 'turn.completed': {
        const u = e.usage ?? {}
        return [{ type: 'usage', promptTokens: Number(u.input_tokens) || 0, completionTokens: Number(u.output_tokens) || 0 }]
      }
      case 'turn.failed': {
        const msg = e.error?.message ?? e.message ?? 'Codex 运行失败'
        return [{ type: 'error', message: String(msg) }]
      }
      case 'error':
        return [{ type: 'error', message: String(e.message ?? 'Codex 错误') }]
      default:
        return []
    }
  },
}
