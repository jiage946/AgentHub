/**
 * 端到端冒烟测试（M1 + M2）：
 * 前置：后端已在 http://127.0.0.1:8787 运行（npm run dev:server）
 * 本脚本自带一个 OpenAI 兼容假模型服务，不消耗任何真实 API。
 */
import WebSocket from 'ws'
import { startMock } from './mock-llm.mjs'

const BASE = process.env.AH_BASE ?? 'http://127.0.0.1:8787'
const WS_URL = BASE.replace(/^http/, 'ws') + '/ws'

const j = async (path, init = {}) => {
  const res = await fetch(BASE + path, {
    ...init,
    headers: { ...(init.body ? { 'content-type': 'application/json' } : {}) },
  })
  const data = await res.json().catch(() => null)
  if (!res.ok) throw new Error(`${path} → ${res.status} ${JSON.stringify(data)}`)
  return data
}

const assert = (cond, msg) => {
  if (!cond) throw new Error('断言失败：' + msg)
  console.log('  ✓', msg)
}

/** 在指定会话发一条消息，返回 { text, events, errorEvent } */
function chatOnce(conversationId, content) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(WS_URL)
    let text = ''
    let sawUser = false
    let sawStarted = false
    let resolved = false
    const taskProgress = []
    const timer = setTimeout(() => reject(new Error('等待流式回复超时 20s')), 20000)
    const done = (v) => {
      if (resolved) return
      resolved = true
      clearTimeout(timer)
      try {
        ws.close()
      } catch {}
      resolve(v)
    }
    ws.on('open', () => ws.send(JSON.stringify({ type: 'chat.send', conversationId, content })))
    ws.on('message', (raw) => {
      const ev = JSON.parse(String(raw))
      if (ev.type === 'message.new' && ev.message.senderType === 'user') sawUser = true
      if (ev.type === 'message.started') sawStarted = true
      if (ev.type === 'message.delta') text += ev.text
      if (ev.type === 'task.progress') taskProgress.push({ step: ev.step, tool: ev.tool, state: ev.state })
      if (ev.type === 'message.completed') done({ text, sawUser, sawStarted, meta: ev.meta, taskProgress })
      if (ev.type === 'message.error') done({ text, sawUser, sawStarted, errorText: ev.error, taskProgress })
      if (ev.type === 'error') done({ text, sawUser, sawStarted, errorEvent: ev, taskProgress })
    })
    ws.on('error', (e) => {
      clearTimeout(timer)
      reject(e)
    })
  })
}

/** 群聊/重试用：收集 expect 条回复（或等待 waitMs 收满为止），返回完成事件与发送者映射 */
function chatMulti(conversationId, content, expect, waitMs = 12000, sendEvent = null) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(WS_URL)
    const senderOf = new Map()
    const completions = []
    const errors = []
    let gotIdle = false
    let done = false
    let quietTimer = null
    const finish = () => {
      if (done) return
      done = true
      clearTimeout(timer)
      if (quietTimer) clearTimeout(quietTimer)
      try {
        ws.close()
      } catch {}
      resolve({ completions, errors, gotIdle })
    }
    const timer = setTimeout(finish, waitMs)
    ws.on('open', () => ws.send(JSON.stringify(sendEvent ?? { type: 'chat.send', conversationId, content })))
    ws.on('message', (raw) => {
      const ev = JSON.parse(String(raw))
      if (ev.type === 'message.started') senderOf.set(ev.messageId, ev.senderAgentId)
      if (ev.type === 'message.completed') {
        completions.push({ id: ev.messageId, sender: senderOf.get(ev.messageId) })
        if (completions.length >= expect) finish()
      }
      if (ev.type === 'error') errors.push(ev)
      if (ev.type === 'message.error') errors.push({ code: 'MESSAGE_ERROR', message: ev.error })
      if (ev.type === 'chat.idle') {
        gotIdle = true
        if (expect === 0) finish() // 服务端明确结束且无人接话
      }
      if (expect === 0 && ev.type === 'message.new' && ev.message.senderType === 'user' && !quietTimer) {
        quietTimer = setTimeout(finish, 1500) // 没点名：兜底等待
      }
    })
    ws.on('error', (e) => {
      clearTimeout(timer)
      reject(e)
    })
  })
}

let mock
const cleanup = []
let originalSettings = null
try {
  console.log('[1] health')
  const health = await j('/api/health')
  assert(health.ok === true, `health 正常 ${health.version}`)
  originalSettings = await j('/api/settings') // 测完还原，不破坏用户已有配置

  console.log('[2] 启动假模型服务并注册 provider')
  mock = await startMock(9394)
  const prov = await j('/api/providers', {
    method: 'POST',
    body: JSON.stringify({ name: 'smoke-mock', baseUrl: mock.url, apiKey: 'sk-test', models: ['mock-1'] }),
  })
  cleanup.push(async () => {
    await j(`/api/providers/${prov.id}`, { method: 'DELETE' }).catch(() => {})
  })
  assert(!!prov.id && prov.hasKey === true, 'provider 创建成功，hasKey=true 且不回传明文')

  console.log('[3] provider 连通性测试（非流式）')
  const t = await j(`/api/providers/${prov.id}/test`, { method: 'POST', body: JSON.stringify({}) })
  assert(t.ok === true, `test 通过（${t.latencyMs}ms）：${t.reply}`)

  console.log('[4] 设置全局默认模型')
  await j('/api/settings', { method: 'PUT', body: JSON.stringify({ defaultProviderId: prov.id, defaultModelId: 'mock-1' }) })
  const st = await j('/api/settings')
  assert(st.defaultModelId === 'mock-1', '默认模型已设置')

  console.log('[5] 父智能体 WS 流式聊天（自建临时会话，不碰用户数据）')
  const parentConv = await j('/api/conversations', { method: 'POST', body: JSON.stringify({ kind: 'dm' }) })
  cleanup.push(async () => j(`/api/conversations/${parentConv.id}`, { method: 'DELETE' }).catch(() => {}))
  assert(parentConv.kind === 'dm' && parentConv.members.some((m) => m.agentId === 'agent-parent'), '与父智能体的临时会话就绪')
  const r1 = await chatOnce(parentConv.id, '你好，冒烟测试')
  assert(r1.sawUser && r1.sawStarted, '用户消息广播 + message.started')
  assert(r1.text.includes('【模拟回复】'), `流式内容完整："${r1.text.slice(0, 40)}…"`)

  console.log('[6] 消息已持久化（重新拉取）')
  const msgs = await j(`/api/conversations/${parentConv.id}/messages`)
  const agentMsg = msgs.filter((m) => m.senderType === 'agent').pop()
  assert(!!agentMsg && agentMsg.content.includes('【模拟回复】'), '重启后仍可见历史回复')
  assert(agentMsg.meta?.model === 'mock-1', '回复 meta 标注了模型')

  console.log('[7] M2：创建继承模型的子智能体并对话')
  const child = await j('/api/agents', {
    method: 'POST',
    body: JSON.stringify({ name: 'smoke-继承子', tagline: '测试', systemPrompt: '你是一个测试子智能体。' }),
  })
  cleanup.push(async () => j(`/api/agents/${child.id}`, { method: 'DELETE' }).catch(() => {}))
  assert(child.modelMode === 'inherit', '子智能体默认继承父模型')
  const convChild = await j('/api/conversations', { method: 'POST', body: JSON.stringify({ kind: 'dm', agentId: child.id }) })
  cleanup.push(async () => j(`/api/conversations/${convChild.id}`, { method: 'DELETE' }).catch(() => {}))
  const r2 = await chatOnce(convChild.id, '子智能体测试')
  assert(r2.text.includes('【模拟回复】') && r2.text.includes('子智能体测试'), '子智能体可流式对话')

  console.log('[8] M2：自定义模型 + 模型解析隔离')
  // 清掉全局默认：custom 应仍可用，inherit 应报 MODEL_NOT_CONFIGURED
  await j('/api/settings', { method: 'PUT', body: JSON.stringify({ defaultProviderId: null, defaultModelId: null }) })
  const customAgent = await j('/api/agents', {
    method: 'POST',
    body: JSON.stringify({
      name: 'smoke-自定义子',
      systemPrompt: '测试',
      modelMode: 'custom',
      providerId: prov.id,
      modelId: 'mock-1',
    }),
  })
  cleanup.push(async () => j(`/api/agents/${customAgent.id}`, { method: 'DELETE' }).catch(() => {}))
  const convCustom = await j('/api/conversations', { method: 'POST', body: JSON.stringify({ kind: 'dm', agentId: customAgent.id }) })
  cleanup.push(async () => j(`/api/conversations/${convCustom.id}`, { method: 'DELETE' }).catch(() => {}))
  const r3 = await chatOnce(convCustom.id, '自定义模型测试')
  assert(r3.text.includes('【模拟回复】'), '自定义模型子智能体在无全局默认时仍可对话')
  const r4 = await chatOnce(convChild.id, '继承智能体在无默认时')
  assert(r4.errorEvent?.code === 'MODEL_NOT_CONFIGURED', '继承型在无全局默认时明确报 MODEL_NOT_CONFIGURED')

  console.log('[9] M2：归档')
  await j(`/api/agents/${child.id}`, { method: 'DELETE' })
  const list = await j('/api/agents')
  assert(!list.some((a) => a.id === child.id), '归档后不在列表')
  assert(list.some((a) => a.isParent), '父智能体仍在')
  console.log('[10] M3：建群 + @提及模式')
  // 恢复默认模型供群成员使用
  await j('/api/settings', { method: 'PUT', body: JSON.stringify({ defaultProviderId: prov.id, defaultModelId: 'mock-1' }) })
  const gA = await j('/api/agents', { method: 'POST', body: JSON.stringify({ name: 'smoke-甲', tagline: '测试甲', systemPrompt: '甲' }) })
  const gB = await j('/api/agents', { method: 'POST', body: JSON.stringify({ name: 'smoke-乙', tagline: '测试乙', systemPrompt: '乙' }) })
  cleanup.push(async () => j(`/api/agents/${gA.id}`, { method: 'DELETE' }).catch(() => {}))
  cleanup.push(async () => j(`/api/agents/${gB.id}`, { method: 'DELETE' }).catch(() => {}))
  const group = await j('/api/conversations', {
    method: 'POST',
    body: JSON.stringify({ kind: 'group', title: 'smoke群', agentIds: [gA.id, gB.id] }),
  })
  cleanup.push(async () => j(`/api/conversations/${group.id}`, { method: 'DELETE' }).catch(() => {}))
  assert(group.kind === 'group' && group.members.length === 3, '建群成功：1 用户 + 2 智能体')
  assert(group.group?.mode === 'mention' && group.group?.maxRounds === 2, '群默认 mention / 2 轮')

  console.log('[11] M3：@单人 / 无人名 / @所有人')
  const m1 = await chatMulti(group.id, '@smoke-甲 在吗', 1)
  assert(m1.errors.length === 0 && m1.completions.length === 1 && m1.completions[0].sender === gA.id, '@甲 → 仅甲应答')
  const m2 = await chatMulti(group.id, '随便说一句（没人被点名）', 0)
  assert(m2.errors.length === 0 && m2.completions.length === 0, '未点名 → 无人应答（只入群上下文）')
  assert(m2.gotIdle, '未点名也收到 chat.idle（按钮不会卡在"停止"）')
  const m3 = await chatMulti(group.id, '@所有人 各自报到', 2)
  assert(
    m3.completions.length === 2 && m3.completions[0].sender === gA.id && m3.completions[1].sender === gB.id,
    '@所有人 → 按名单顺序甲、乙应答',
  )
  const gmsgs = await j(`/api/conversations/${group.id}/messages`)
  assert(
    gmsgs.some((m) => m.senderAgentId === gA.id && m.content.includes('【模拟回复】')),
    '群消息落库且带发送者',
  )

  console.log('[12] M3：群成员管理与设置')
  const parent = (await j('/api/agents')).find((a) => a.isParent)
  const withParent = await j(`/api/conversations/${group.id}/members`, { method: 'POST', body: JSON.stringify({ agentId: parent.id }) })
  assert(withParent.members.length === 4, '邀请父智能体入群')
  const kicked = await j(`/api/conversations/${group.id}/members/${parent.id}`, { method: 'DELETE' })
  assert(kicked.members.length === 3, '移出成员')
  const renamed = await j(`/api/conversations/${group.id}`, { method: 'PATCH', body: JSON.stringify({ title: 'smoke群2', maxRounds: 3 }) })
  assert(renamed.title === 'smoke群2' && renamed.group.maxRounds === 3, '改名 + 改轮次上限')
  console.log('[13] M4：工具任务（web 工具循环）')
  const toolAgent = await j('/api/agents', {
    method: 'POST',
    body: JSON.stringify({ name: 'smoke-工具子', systemPrompt: '测试', tools: ['now', 'calculator'] }),
  })
  cleanup.push(async () => j(`/api/agents/${toolAgent.id}`, { method: 'DELETE' }).catch(() => {}))
  const convTool = await j('/api/conversations', { method: 'POST', body: JSON.stringify({ kind: 'dm', agentId: toolAgent.id }) })
  cleanup.push(async () => j(`/api/conversations/${convTool.id}`, { method: 'DELETE' }).catch(() => {}))
  const rTool = await chatOnce(convTool.id, '[[tool]] 现在几点了')
  assert(rTool.taskProgress.some((p) => p.tool === 'now' && p.state === 'running'), 'task.progress running 事件')
  assert(rTool.taskProgress.some((p) => p.tool === 'now' && p.state === 'done'), 'task.progress done 事件')
  assert(rTool.text.includes('【工具结果已收到】'), '工具结果回喂模型后生成最终回复')
  assert(
    Array.isArray(rTool.meta?.toolCalls) && rTool.meta.toolCalls[0]?.tool === 'now',
    '消息 meta 记录 toolCalls',
  )

  console.log('[14] M4：自动模式（调度器逐轮接话 + 轮次上限）')
  const autoA = await j('/api/agents', { method: 'POST', body: JSON.stringify({ name: 'smoke-自动A', tagline: '接话测试', systemPrompt: '自动成员A' }) })
  cleanup.push(async () => j(`/api/agents/${autoA.id}`, { method: 'DELETE' }).catch(() => {}))
  const gAuto = await j('/api/conversations', { method: 'POST', body: JSON.stringify({ kind: 'group', title: 'smoke自动群', agentIds: [autoA.id] }) })
  cleanup.push(async () => j(`/api/conversations/${gAuto.id}`, { method: 'DELETE' }).catch(() => {}))
  await j(`/api/conversations/${gAuto.id}`, { method: 'PATCH', body: JSON.stringify({ mode: 'auto', maxRounds: 2 }) })
  const autoRes = await chatMulti(gAuto.id, '自动模式测试消息', 2, 20000)
  assert(autoRes.errors.length === 0, '自动模式无错误')
  assert(autoRes.completions.length === 2 && autoRes.completions.every((c) => c.sender === autoA.id), 'mock调度器两轮接话，第二轮后受 maxRounds 截断')
  {
    const gmsgs2 = await j(`/api/conversations/${gAuto.id}/messages`)
    const disp = gmsgs2.filter((m) => m.kind === 'system' && m.meta?.dispatch)
    assert(disp.length >= 2, '调度决策以系统行展示（meta.dispatch）')
  }
  // 轮次上限=1：只应有一轮接话
  await j(`/api/conversations/${gAuto.id}`, { method: 'PATCH', body: JSON.stringify({ maxRounds: 1 }) })
  const beforeCount = (await j(`/api/conversations/${gAuto.id}/messages`)).filter((m) => m.senderAgentId === autoA.id).length
  await chatMulti(gAuto.id, '轮次上限1测试', 1, 20000)
  await new Promise((r3) => setTimeout(r3, 1500))
  const afterCount = (await j(`/api/conversations/${gAuto.id}/messages`)).filter((m) => m.senderAgentId === autoA.id).length
  assert(afterCount - beforeCount === 1, `maxRounds=1 只接话一轮（实际 ${afterCount - beforeCount}）`)

  // 调度器返回"名字"而非 id 也要能路由（真实模型常这样）
  const viaName = await chatMulti(gAuto.id, '[[vianame]] 按名字调度', 1, 20000)
  assert(viaName.completions.length === 1 && viaName.completions[0].sender === autoA.id, '调度器返回名字也能正确路由')
  await new Promise((r3) => setTimeout(r3, 300))

  // 调度器返回散文（非 JSON）→ 名字扫描兜底
  const viaGarbage = await chatMulti(gAuto.id, '[[garbage]] 这个能路由吗', 1, 20000)
  assert(viaGarbage.completions.length === 1 && viaGarbage.completions[0].sender === autoA.id, '调度器返回非JSON散文也能按名字兜底路由')
  await new Promise((r3) => setTimeout(r3, 300))

  // 调度器返回空 → 简单提示重试 → "无" → 明示无人接话且不卡住
  const emptyRes = await chatMulti(gAuto.id, '[[empty]] 该无人接话', 0, 20000)
  assert(emptyRes.gotIdle && emptyRes.completions.length === 0, '空输出重试后判定无人接话，且收到 idle（按钮不卡）')
  {
    const gmsgs3 = await j(`/api/conversations/${gAuto.id}/messages`)
    assert(gmsgs3.some((m) => m.kind === 'system' && String(m.content).includes('无人接话')), '明示"无人接话"系统行')
  }
  await new Promise((r3) => setTimeout(r3, 300))

  console.log('[15] M4：接力 handoff')
  const hB = (await j('/api/agents', { method: 'POST', body: JSON.stringify({ name: 'smoke-乙', tagline: '接力乙方', systemPrompt: '乙' }) }))
  cleanup.push(async () => j(`/api/agents/${hB.id}`, { method: 'DELETE' }).catch(() => {}))
  const hA = (await j('/api/agents', { method: 'POST', body: JSON.stringify({ name: 'smoke-甲', tagline: '接力甲方', systemPrompt: '甲' }) }))
  cleanup.push(async () => j(`/api/agents/${hA.id}`, { method: 'DELETE' }).catch(() => {}))
  const gH = await j('/api/conversations', { method: 'POST', body: JSON.stringify({ kind: 'group', title: 'smoke接力群', agentIds: [hA.id, hB.id] }) })
  cleanup.push(async () => j(`/api/conversations/${gH.id}`, { method: 'DELETE' }).catch(() => {}))
  const hRes = await chatMulti(gH.id, '@smoke-甲 [[handoff]] 协作测试', 2, 20000)
  assert(hRes.completions.length === 2, '甲、乙各完成一次')
  assert(hRes.completions[0].sender === hA.id && hRes.completions[1].sender === hB.id, '转交顺序 甲→乙')
  {
    const hmsgs = await j(`/api/conversations/${gH.id}/messages`)
    assert(hmsgs.some((m) => m.kind === 'system' && m.meta?.handoff), '转交以系统消息留痕')
  }
  console.log('[16] M5：父智能体管理工具（一句话建智能体）')
  const rAdm = await chatOnce(parentConv.id, '[[createagent]] 帮我建个智能体')
  assert(rAdm.meta?.toolCalls?.[0]?.tool === 'create_agent' && rAdm.meta.toolCalls[0].state === 'done', 'create_agent 工具执行完成')
  {
    const list = await j('/api/agents')
    const created = list.find((a) => a.name === 'smoke-工具建')
    assert(!!created, '工具创建的子智能体出现在列表')
    cleanup.push(async () => j(`/api/agents/${created.id}`, { method: 'DELETE' }).catch(() => {}))
  }

  console.log('[17] M5：用量统计')
  const usage = await j('/api/usage')
  assert(usage.totals.calls > 0, `调用次数 ${usage.totals.calls} 已记录`)
  assert(usage.byModel.some((m) => m.model === 'mock-1'), '按模型汇总含 mock-1')
  assert(usage.byDay.length >= 1, `按天统计 ${usage.byDay.length} 天`)

  console.log('[18] M5：会话导出')
  const exp = await fetch(`${BASE}/api/conversations/${parentConv.id}/export`)
  const expText = await exp.text()
  assert(exp.ok && exp.headers.get('content-type')?.includes('markdown'), '导出为 markdown 附件')
  assert(expText.includes('帮我建个智能体') && expText.includes('模拟回复'), '导出内容含对话记录')

  console.log('[19] M5：失败重试（chat.retry 清除失败消息并续上）')
  const failAgent = await j('/api/agents', { method: 'POST', body: JSON.stringify({ name: 'smoke-重试', systemPrompt: '测试' }) })
  cleanup.push(async () => j(`/api/agents/${failAgent.id}`, { method: 'DELETE' }).catch(() => {}))
  const convFail = await j('/api/conversations', { method: 'POST', body: JSON.stringify({ kind: 'dm', agentId: failAgent.id }) })
  cleanup.push(async () => j(`/api/conversations/${convFail.id}`, { method: 'DELETE' }).catch(() => {}))
  const rFail = await chatOnce(convFail.id, '[[failonce]] 先失败一次')
  assert(!!rFail.errorText, `首次生成失败并提示：${String(rFail.errorText).slice(0, 40)}…`)
  const rRetry = await chatMulti(convFail.id, null, 1, 20000, { type: 'chat.retry', conversationId: convFail.id })
  assert(rRetry.completions.length === 1, '重试后收到一条完整回复')
  {
    const fm = await j(`/api/conversations/${convFail.id}/messages`)
    const agentsMsgs = fm.filter((m) => m.senderType === 'agent')
    assert(agentsMsgs.length === 1 && !agentsMsgs[0].meta?.error, '失败消息已清除，历史里只有成功的回复')
  }
  await new Promise((res2) => setTimeout(res2, 200))

  console.log('\n全部通过 ✅  M1–M5 端到端 OK')
  process.exitCode = 0
} catch (err) {
  console.error('\n失败 ❌ ', err.message)
  process.exitCode = 1
} finally {
  if (originalSettings) {
    await j('/api/settings', { method: 'PUT', body: JSON.stringify(originalSettings) }).catch(() => {})
  }
  for (const fn of cleanup.reverse()) await fn().catch(() => {})
  console.log('（已清理测试资源）')
  if (mock) mock.close()
  // mock 服务已关，确保进程退出
  setTimeout(() => process.exit(process.exitCode ?? 0), 300)
}
