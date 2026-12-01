// OpenAI Codex CLI（codex exec --json）适配器。
// 事件（codex-rs 现行格式）：thread.started / turn.* / item.started|updated|completed，
// item.type ∈ agent_message | reasoning | command_execution | file_change | ...
import type { CliBackendDef } from './types.ts'
import { briefify } from './types.ts'

export const codexBackend: CliBackendDef = {
  kind: 'codex',
  label: 'Codex CLI',
  bin: 'codex',
  hint: 'codex exec --json，沙箱 workspace-write；需已登录或 OPENAI_API_KEY',
  build({ prompt, sessionId, permission }) {
    const sandbox = permission === 'read-only' ? 'read-only' : permission === 'full-access' ? 'danger-full-access' : 'workspace-write'
    const args = ['exec', '--json', '--sandbox', sandbox, '--ask-for-approval', 'never']
    if (sessionId) args.push('resume', sessionId)
    args.push(prompt)
    return { cmd: 'codex', args }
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
