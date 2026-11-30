import OpenAI from 'openai'
import type { ProviderRaw } from './store.ts'

export interface UsageOut {
  promptTokens?: number
  completionTokens?: number
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string | null
  tool_calls?: unknown[]
  tool_call_id?: string
}

export interface AccumulatedToolCall {
  id: string
  name: string
  args: string
}

export type LlmStreamEvent =
  | { type: 'text'; text: string }
  | { type: 'finish'; toolCalls: AccumulatedToolCall[] }

function clientFor(p: ProviderRaw): OpenAI {
  // 超时 120s、重试 1 次（设计 §6）；再失败就明确报错，配合界面的"重试"按钮使用
  return new OpenAI({ baseURL: p.baseUrl.replace(/\/+$/, ''), apiKey: p.apiKey || 'EMPTY', timeout: 120_000, maxRetries: 1 })
}

/**
 * 流式对话。事件流：若干 text，最后一个 finish（携带累计的 tool_calls）。
 * 部分 OpenAI 兼容服务不认识 stream_options，失败时自动去掉再试一次。
 */
export async function* streamChat(opts: {
  provider: ProviderRaw
  model: string
  messages: ChatMessage[]
  tools?: unknown[]
  temperature?: number
  signal: AbortSignal
  usage?: UsageOut
}): AsyncGenerator<LlmStreamEvent> {
  const client = clientFor(opts.provider)
  const base: Record<string, unknown> = {
    model: opts.model,
    messages: opts.messages,
    stream: true,
  }
  if (opts.tools?.length) base.tools = opts.tools
  if (opts.temperature !== undefined) base.temperature = opts.temperature
  if (opts.signal) base.signal = opts.signal

  let stream: AsyncIterable<any>
  try {
    stream = (await client.chat.completions.create({
      ...base,
      stream_options: { include_usage: true },
    } as any)) as unknown as AsyncIterable<any>
  } catch (err: any) {
    const status = err?.status ?? 0
    if (status >= 400 && status < 500) {
      stream = (await client.chat.completions.create(base as any)) as unknown as AsyncIterable<any>
    } else {
      throw err
    }
  }

  const calls: AccumulatedToolCall[] = []
  for await (const part of stream) {
    if (part.usage && opts.usage) {
      opts.usage.promptTokens = (opts.usage.promptTokens ?? 0) + (part.usage.prompt_tokens ?? 0)
      opts.usage.completionTokens = (opts.usage.completionTokens ?? 0) + (part.usage.completion_tokens ?? 0)
    }
    const delta = part.choices?.[0]?.delta
    if (!delta) continue
    if (typeof delta.content === 'string' && delta.content) {
      yield { type: 'text', text: delta.content }
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        const idx = tc.index ?? 0
        let acc = calls[idx]
        if (!acc) {
          acc = { id: '', name: '', args: '' }
          calls[idx] = acc
        }
        if (tc.id) acc.id = tc.id
        if (tc.function?.name) acc.name = tc.function.name
        if (tc.function?.arguments) acc.args += tc.function.arguments
      }
    }
  }
  yield { type: 'finish', toolCalls: calls.filter(Boolean).filter((c) => c.name) }
}

/** 连通性测试：一次极小请求 */
export async function testChat(provider: ProviderRaw, model: string) {
  const t0 = Date.now()
  const client = clientFor(provider)
  const r: any = await client.chat.completions.create({
    model,
    messages: [{ role: 'user', content: 'ping' }],
    max_tokens: 16,
  } as any)
  return {
    latencyMs: Date.now() - t0,
    reply: String(r.choices?.[0]?.message?.content ?? '（空回复）').slice(0, 80),
  }
}

/** 一次性非流式补全（调度器用），返回文本 */
export async function completeOnce(opts: {
  provider: ProviderRaw
  model: string
  messages: ChatMessage[]
  maxTokens: number
  temperature?: number
  signal?: AbortSignal
}): Promise<{ text: string; usage: UsageOut }> {
  const client = clientFor(opts.provider)
  const r: any = await client.chat.completions.create({
    model: opts.model,
    messages: opts.messages,
    max_tokens: opts.maxTokens,
    temperature: opts.temperature ?? 0,
    signal: opts.signal,
  } as any)
  return {
    text: String(r.choices?.[0]?.message?.content ?? ''),
    usage: {
      promptTokens: r.usage?.prompt_tokens ?? undefined,
      completionTokens: r.usage?.completion_tokens ?? undefined,
    },
  }
}

/** 把 OpenAI SDK 错误映射成人话 */
export function mapLlmError(err: any): string {
  const status: number | undefined = err?.status
  const raw = String(err?.message ?? err ?? '未知错误')
  if (status === 401 || status === 403) return `API Key 未通过认证（${status}）。请在设置中检查该提供商的 Key。`
  if (status === 404) return '模型或接口路径不存在（404）。请检查 Base URL（通常需要带 /v1）与模型名是否正确。'
  if (status === 429) return '触发限流或余额不足（429），稍后再试或检查账户。'
  if (/ECONNREFUSED|ENOTFOUND|fetch failed|network/i.test(raw)) return `无法连接到 ${raw.length > 120 ? raw.slice(0, 120) + '…' : raw}`
  return raw.length > 300 ? raw.slice(0, 300) + '…' : raw
}
