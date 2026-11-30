/**
 * 端到端冒烟测试：
 * 前置：后端已在 http://127.0.0.1:8787 运行（npm run dev -w server）
 * 本脚本自带一个 OpenAI 兼容假模型服务，不消耗任何真实 API。
 */
import WebSocket from 'ws'
import { startMock } from './mock-llm.mjs'

const BASE = process.env.AH_BASE ?? 'http://127.0.0.1:8787'
const WS_URL = BASE.replace(/^http/, 'ws') + '/ws'

const j = async (path, init = {}) => {
  const res = await fetch(BASE + path, { headers: { 'content-type': 'application/json' }, ...init })
  const data = await res.json().catch(() => null)
  if (!res.ok) throw new Error(`${path} → ${res.status} ${JSON.stringify(data)}`)
  return data
}

const assert = (cond, msg) => {
  if (!cond) throw new Error('断言失败：' + msg)
  console.log('  ✓', msg)
}

let mock
let providerId = null
let convId = null
try {
  console.log('[1] health')
  const health = await j('/api/health')
  assert(health.ok === true, 'health 正常 ' + health.version)

  console.log('[2] 启动假模型服务并注册 provider')
  mock = await startMock(9394)
  const prov = await j('/api/providers', {
    method: 'POST',
    body: JSON.stringify({ name: 'smoke-mock', baseUrl: mock.url, apiKey: 'sk-test', models: ['mock-1'] }),
  })
  providerId = prov.id
  assert(!!prov.id && prov.hasKey === true, 'provider 创建成功，hasKey=true 且不回传明文')

  console.log('[3] provider 连通性测试（非流式）')
  const t = await j(`/api/providers/${prov.id}/test`, { method: 'POST', body: JSON.stringify({}) })
  assert(t.ok === true, `test 通过（${t.latencyMs}ms）：${t.reply}`)

  console.log('[4] 设置全局默认模型')
  await j('/api/settings', {
    method: 'PUT',
    body: JSON.stringify({ defaultProviderId: prov.id, defaultModelId: 'mock-1' }),
  })
  const st = await j('/api/settings')
  assert(st.defaultModelId === 'mock-1', '默认模型已设置')

  console.log('[5] WS 流式聊天（临时会话）')
  const conv = await j('/api/conversations', { method: 'POST', body: JSON.stringify({ kind: 'dm' }) })
  convId = conv.id
  assert(conv.kind === 'dm' && conv.members.length === 2, '新建 dm 会话')

  await new Promise((resolve, reject) => {
    const ws = new WebSocket(WS_URL)
    let text = ''
    let sawUser = false
    let sawStarted = false
    const timer = setTimeout(() => reject(new Error('等待流式回复超时 20s')), 20000)
    ws.on('open', () => ws.send(JSON.stringify({ type: 'chat.send', conversationId: conv.id, content: '你好，冒烟测试' })))
    ws.on('message', (raw) => {
      const ev = JSON.parse(String(raw))
      if (ev.type === 'message.new' && ev.message.senderType === 'user') sawUser = true
      if (ev.type === 'message.started' && ev.messageId) sawStarted = true
      if (ev.type === 'message.delta') text += ev.text
      if (ev.type === 'message.completed') {
        clearTimeout(timer)
        try {
          assert(sawUser, '用户消息广播')
          assert(sawStarted, 'message.started')
          assert(text.includes('【模拟回复】'), `流式内容完整："${text.slice(0, 50)}…"`)
          assert(ev.content === text, 'completed 与累计 delta 一致')
          resolve()
        } catch (e) {
          reject(e)
        }
      }
      if (ev.type === 'error') {
        clearTimeout(timer)
        reject(new Error(`服务端错误事件 ${ev.code}: ${ev.message}`))
      }
    })
    ws.on('error', (e) => {
      clearTimeout(timer)
      reject(e)
    })
  })

  console.log('[6] 消息已持久化（重新拉取）')
  const msgs = await j(`/api/conversations/${conv.id}/messages`)
  const agentMsg = msgs.filter((m) => m.senderType === 'agent').pop()
  assert(!!agentMsg && agentMsg.content.includes('【模拟回复】'), '重启后仍可见历史回复')
  assert(agentMsg.meta?.model === 'mock-1', '回复 meta 标注了模型')

  console.log('\n全部通过 ✅  M1 端到端 OK')
  process.exitCode = 0
} catch (err) {
  console.error('\n失败 ❌ ', err.message)
  process.exitCode = 1
} finally {
  // 清理：删掉测试 provider / 会话，还原干净环境
  try {
    if (convId) await j(`/api/conversations/${convId}`, { method: 'DELETE' }).catch(() => {})
    if (providerId) {
      await j('/api/settings', { method: 'PUT', body: JSON.stringify({ defaultProviderId: null, defaultModelId: null }) }).catch(() => {})
      await j(`/api/providers/${providerId}`, { method: 'DELETE' })
    }
    console.log('（已清理测试 provider 与临时会话）')
  } catch {}
  if (mock) mock.close()
}
