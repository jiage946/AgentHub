// 探针：验证"关思考"能否拿到有效判定词（对找人消息应判"要接话"）
import * as store from '../src/store.ts'
import { completeOnce } from '../src/llm.ts'

const { provider, model } = store.resolveModelForAgent(store.getParentAgent())
console.log('probe model:', provider.name, model)

for (const [persona, lastMsg] of [
  ['一只傲娇的猫娘，嘴硬心软，喜欢被叫到人时回应', '用户：你们在干什么呢'],
  ['一个只关心天气的播报员', '用户：你们在干什么呢'],
] as [string, string][]) {
  const prompt = `你是"群聊自动接话器"。判断成员「喵」对下面群聊的最新一条消息是否应该主动接话。

「喵」的角色设定：
${persona}

群聊记录（旧→新，最后一行是最新消息）：
${lastMsg}

规则：
- 用户在找群里的人或打招呼（如"人呢""有人吗""在吗""你们"）时，被点名的或轮到你的角色就该回应
- 只有当内容与你明显无关时才忽略

只输出一个词：要接话 或 忽略`
  try {
    const r = await completeOnce({
      provider,
      model,
      messages: [{ role: 'user', content: prompt }],
      maxTokens: 24,
      extraBody: { chat_template_kwargs: { enable_thinking: false } },
    })
    console.log(`\n[${persona.slice(0, 12)}…] → content=${JSON.stringify(r.text)} finish=${r.finishReason} completion=${r.usage.completionTokens}`)
  } catch (e: any) {
    console.log(`\n[${persona.slice(0, 12)}…] 失败:`, e?.message?.slice(0, 160))
  }
}
process.exit(0)

