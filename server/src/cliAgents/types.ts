// CLI 编程智能体适配器：把各家 CLI 的 JSONL 事件流统一翻译成 CliParsedEvent。
// 未识别的事件一律忽略（向前兼容 CLI 版本升级），核心原则：宁可少显示，不可崩。
import type { CliBackendKind, CliPermission } from '../../../shared/protocol.ts'

/** 统一的三档权限 → 各 CLI 的沙箱/权限模式映射 */
export type { CliPermission }

export interface CliInvocation {
  cmd: string
  args: string[]
  /** 任务文本走 stdin（避免 shell 转义与参数长度限制）；不设置则任务已内嵌 args */
  stdin?: string
  env?: Record<string, string>
}

export type CliParsedEvent =
  | { type: 'session'; sessionId: string }
  | { type: 'text'; text: string }
  /** 模型的推理/思考过程（reasoning/thinking 块），展示用，不进入回复正文 */
  | { type: 'thinking'; text: string }
  /** final 里的兜底正文：只有整轮没有任何 text 事件时才被采用 */
  | { type: 'final'; text: string }
  | { type: 'tool'; callId: string; name: string; state: 'running' | 'done' | 'error'; brief?: string }
  | { type: 'usage'; promptTokens: number; completionTokens: number }
  | { type: 'error'; message: string }

export interface CliBuildOpts {
  prompt: string
  sessionId: string | null
  workspace: string
  permission: CliPermission
  /** 使用 Agent Hub 配置的模型（OpenAI/Anthropic 兼容网关）；null = CLI 自身账号 */
  model?: { baseUrl: string; apiKey: string; model: string; providerName?: string; vision?: boolean; contextWindow?: number | null } | null
}

export interface CliBackendDef {
  kind: CliBackendKind
  label: string
  bin: string
  /** 编辑器里的说明文案 */
  hint?: string
  build(opts: CliBuildOpts): CliInvocation
  parseLine(line: string): CliParsedEvent[]
}

export const briefify = (v: unknown): string => {
  try {
    return JSON.stringify(v ?? '').slice(0, 100)
  } catch {
    return String(v).slice(0, 100)
  }
}
