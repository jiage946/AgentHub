// DeepSeek Harness CLI（dsh headless --json）适配器。
// 事件实测：session / status(phase,usage) / thinking / tool_call / tool_result / text / final。
import type { CliBackendDef } from './types.ts'
import { briefify } from './types.ts'

export const dshBackend: CliBackendDef = {
  kind: 'dsh',
  label: 'DeepSeek Harness',
  bin: 'dsh',
  hint: 'dsh headless —— 工作区即会话目录，支持续接同一会话',
  build({ prompt, sessionId, permission }) {
    // 任务文本走 stdin（'-'），避免转义问题；工作区由进程 cwd 决定（见 cliRunner）
    const mode = permission === 'read-only' ? 'read-only' : permission === 'full-access' ? 'danger-full-access' : 'workspace-write'
    const args = ['headless', '--json', '--approval-policy', 'never', '--permission-mode', mode]
    if (sessionId) args.push('--session-id', sessionId)
    args.push('-')
    return { cmd: 'dsh', args, stdin: prompt }
  },
  parseLine(line) {
    let e: any
    try {
      e = JSON.parse(line)
    } catch {
      return []
    }
    switch (e.type) {
      case 'session':
        return e.sessionId ? [{ type: 'session', sessionId: String(e.sessionId) }] : []
      case 'thinking': {
        const t = typeof e.text === 'string' ? e.text : typeof e.thinking === 'string' ? e.thinking : ''
        return t ? [{ type: 'thinking', text: t }] : []
      }
      case 'text':
        return typeof e.text === 'string' && e.text ? [{ type: 'text', text: e.text }] : []
      case 'tool_call':
        return [{ type: 'tool', callId: String(e.callId ?? ''), name: String(e.tool ?? '工具'), state: 'running', brief: briefify(e.input) }]
      case 'tool_result': {
        const st = e.status === 'completed' || e.status == null ? 'done' : 'error'
        const brief = typeof e.result === 'string' ? e.result.replace(/\s+/g, ' ').slice(0, 60) : undefined
        return [{ type: 'tool', callId: String(e.callId ?? ''), name: '', state: st, brief }]
      }
      case 'status': {
        if (e.phase === 'step_end' && e.usage) {
          return [{ type: 'usage', promptTokens: Number(e.usage.inputTokens) || 0, completionTokens: Number(e.usage.outputTokens) || 0 }]
        }
        return []
      }
      case 'final': {
        if (e.reason?.kind && e.reason.kind !== 'completed') {
          const msg = e.reason?.error?.message || e.reason?.kind || '运行未正常结束'
          return [{ type: 'error', message: String(msg) }]
        }
        return typeof e.text === 'string' && e.text ? [{ type: 'final', text: e.text }] : []
      }
      default:
        return []
    }
  },
}
