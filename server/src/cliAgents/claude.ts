// Claude Code CLI（claude -p --output-format stream-json）适配器。
// 事件：system.init(session_id) / assistant(content[]) / user(tool_result) / result。
import { ASK_PROTOCOL_NOTE } from '../prompts.ts'
import type { CliBackendDef } from './types.ts'
import { briefify } from './types.ts'

export const claudeBackend: CliBackendDef = {
  kind: 'claude',
  label: 'Claude Code',
  bin: 'claude',
  hint: 'claude -p stream-json，工作区即 cwd；自动接入 Agent Hub 配置的模型，无需登录',
  build({ prompt, sessionId, permission, model }) {
    // 任务走 stdin：--allowedTools 是变长参数，放末尾不会吞掉位置参数
    const args = ['-p', '--output-format', 'stream-json', '--verbose', '--append-system-prompt', `始终使用中文进行思考与回答（内部推理/思考过程也必须用中文，不要用英文）。\n\n${ASK_PROTOCOL_NOTE}`]
    let env: Record<string, string> | undefined
    if (model) {
      // 走 Agent Hub 配置的 Anthropic 兼容端点（Claude Code 自己拼 /v1/messages，base 去掉尾部 /v1）
      env = {
        ANTHROPIC_BASE_URL: model.baseUrl.replace(/\/+$/, '').replace(/\/v1$/, ''),
        ANTHROPIC_AUTH_TOKEN: model.apiKey,
        ANTHROPIC_MODEL: model.model,
        ANTHROPIC_SMALL_FAST_MODEL: model.model,
      }
    }
    if (permission === 'read-only') args.push('--permission-mode', 'plan')
    else if (permission === 'full-access') args.push('--dangerously-skip-permissions')
    else args.push('--permission-mode', 'acceptEdits', '--allowedTools', 'Read', 'Grep', 'Glob', 'Write', 'Edit', 'Bash')
    // 容器内以 root 运行：Claude Code 拒绝在 root 下使用 --dangerously-skip-permissions，
    // 官方后门 IS_SANDBOX=1 声明"已在沙箱中"——本应用的工作区本身就跑在容器里，属实。
    env = { ...(env ?? {}), IS_SANDBOX: '1' }
    if (sessionId) args.push('--resume', sessionId)
    return { cmd: 'claude', args, stdin: prompt, ...(env ? { env } : {}) }
  },
  parseLine(line) {
    let e: any
    try {
      e = JSON.parse(line)
    } catch {
      return []
    }
    if (e.type === 'system' && e.subtype === 'init' && e.session_id) {
      return [{ type: 'session', sessionId: String(e.session_id) }]
    }
    if (e.type === 'assistant') {
      const content = e.message?.content
      if (!Array.isArray(content)) return []
      const out: any[] = []
      for (const block of content) {
        if (block.type === 'text' && typeof block.text === 'string' && block.text) {
          out.push({ type: 'text', text: block.text })
        } else if (block.type === 'thinking' && typeof block.thinking === 'string' && block.thinking) {
          out.push({ type: 'thinking', text: block.thinking })
        } else if (block.type === 'tool_use') {
          out.push({ type: 'tool', callId: String(block.id ?? ''), name: String(block.name ?? '工具'), state: 'running', brief: briefify(block.input) })
        }
      }
      return out
    }
    if (e.type === 'user') {
      const content = e.message?.content
      if (!Array.isArray(content)) return []
      const out: any[] = []
      for (const block of content) {
        if (block.type === 'tool_result') {
          const isErr = block.is_error ? 'error' : 'done'
          const text = typeof block.content === 'string' ? block.content : Array.isArray(block.content) ? block.content.map((c: any) => c.text ?? '').join('') : ''
          out.push({ type: 'tool', callId: String(block.tool_use_id ?? ''), name: '', state: isErr, brief: String(text).replace(/\s+/g, ' ').slice(0, 60) })
        }
      }
      return out
    }
    if (e.type === 'result') {
      const u = e.total_usage ?? e.usage ?? {}
      const events: any[] = []
      if (e.is_error || (e.subtype && e.subtype !== 'success')) {
        events.push({ type: 'error', message: String(e.result ?? e.subtype ?? 'Claude 运行失败') })
      } else if (typeof e.result === 'string' && e.result) {
        events.push({ type: 'final', text: e.result })
      }
      events.push({ type: 'usage', promptTokens: Number(u.input_tokens) || 0, completionTokens: Number(u.output_tokens) || 0 })
      return events
    }
    return []
  },
}
