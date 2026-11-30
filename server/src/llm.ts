import OpenAI from 'openai'
import type { ProviderRaw } from './store.ts'

export interface UsageOut {
  promptTokens?: number
  completionTokens?: number
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
}

function clientFor(p: ProviderRaw): OpenAI {
  return new OpenAI({ baseURL: p.baseUrl.replace(/\/+$/, ''), apiKey: p.apiKey || 'EMPTY' })
}

/**
 * 流式对话。yield 文本增量；usage 通过传入对象旁路回填。
 * 部分 OpenAI 兼容服务不认识 stream_options，失败时自动去掉再试一次。
 */
export async function* streamChat(opts: {
  provider: ProviderRaw
  model: string
  messages: ChatMessage[]
  temperature?: number
  signal: AbortSignal
  usage?: UsageOut
}): AsyncGenerator<string> {
  const client = clientFor(opts.provider)
  const base: Record<string, unknown> = {
    model: opts.model,
    messages: opts.messages,
    stream: true,
  }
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

  for await (const part of stream) {
    if (part.usage && opts.usage) {
      opts.usage.promptTokens = part.usage.prompt_tokens ?? undefined
      opts.usage.completionTokens = part.usage.completion_tokens ?? undefined
    }
    const text = part.choices?.[0]?.delta?.content
    if (typeof text === 'string' && text) yield text
  }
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
