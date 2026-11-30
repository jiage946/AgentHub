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
  {
    const gmsgs0 = await j(`/api/conversations/${group.id}/messages`)
    const join = gmsgs0.find((m) => m.kind === 'system' && String(m.content).includes('加入了群聊'))
    assert(join && join.content.includes('smoke-甲') && join.content.includes('smoke-乙'), '建群自动发系统提示：谁加入了群聊')
  }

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
  {
    const gmsgs1 = await j(`/api/conversations/${group.id}/messages`)
    assert(gmsgs1.some((m) => m.kind === 'system' && String(m.content).includes(parent.name) && String(m.content).includes('加入了群聊')), '邀请成员有系统提示')
    assert(gmsgs1.some((m) => m.kind === 'system' && String(m.content).includes(parent.name) && String(m.content).includes('退出了群聊')), '移出成员有系统提示')
  }
  const renamed = await j(`/api/conversations/${group.id}`, { method: 'PATCH', body: JSON.stringify({ title: 'smoke群2', maxRounds: 3 }) })
  assert(renamed.title === 'smoke群2' && renamed.group.maxRounds === 3, '改名 + 改轮次上限')
  {
    const gmsgsR = await j(`/api/conversations/${group.id}/messages`)
    assert(gmsgsR.some((m) => m.kind === 'system' && m.meta?.event && String(m.content).includes('smoke群2')), '改群名有系统提示（事件类，可进模型上下文）')
    await j(`/api/conversations/${group.id}`, { method: 'PATCH', body: JSON.stringify({ mode: 'auto' }) })
    const gmsgsM = await j(`/api/conversations/${group.id}/messages`)
    assert(gmsgsM.some((m) => m.kind === 'system' && m.meta?.event && String(m.content).includes('驱动模式')), '切驱动模式有系统提示')
    await j(`/api/conversations/${group.id}`, { method: 'PATCH', body: JSON.stringify({ mode: 'mention' }) })
  }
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

  console.log('[14] M4：自动模式（去中心化：成员各自决定说不说）')
  // 默认沉默：auto 群，普通消息（无 selfall marker）→ 成员自判决为"忽略"→ 无人发言，但收到 idle
  {
    const q1 = await j('/api/agents', { method: 'POST', body: JSON.stringify({ name: 'smoke-静默1', systemPrompt: '普通成员' }) })
    cleanup.push(async () => j(`/api/agents/${q1.id}`, { method: 'DELETE' }).catch(() => {}))
    const gq = await j('/api/conversations', { method: 'POST', body: JSON.stringify({ kind: 'group', title: 'smoke静默群', agentIds: [q1.id] }) })
    cleanup.push(async () => j(`/api/conversations/${gq.id}`, { method: 'DELETE' }).catch(() => {}))
    await j(`/api/conversations/${gq.id}`, { method: 'PATCH', body: JSON.stringify({ mode: 'auto', maxRounds: 2 }) })
    const r = await chatMulti(gq.id, '谢谢，打扰了', 0, 15000)
    assert(r.errors.length === 0 && r.completions.length === 0 && r.gotIdle, '默认与角色无关的消息：无人接话且收到 idle（按钮不卡）')
    // 模型服务故障时的自判决：不应装成"集体沉默"，要显示失败原因
    await chatMulti(gq.id, '[[selferr]] 在吗', 0, 15000)
    {
      const msgs = await j(`/api/conversations/${gq.id}/messages`)
      assert(msgs.some((m) => m.kind === 'system' && String(m.content).includes('自动接话失败')), '自判决网络故障显示失败原因，而非静默')
    }
    // 兜底：全员判定沉默，但消息明显在找人 → 最久没说话的成员必须回应（用独立新群，避免历史 marker 污染）
    {
      const f1 = await j('/api/agents', { method: 'POST', body: JSON.stringify({ name: 'smoke-兜底1', systemPrompt: '普通成员' }) })
      cleanup.push(async () => j(`/api/agents/${f1.id}`, { method: 'DELETE' }).catch(() => {}))
      const gfb = await j('/api/conversations', { method: 'POST', body: JSON.stringify({ kind: 'group', title: 'smoke兜底群', agentIds: [f1.id] }) })
      cleanup.push(async () => j(`/api/conversations/${gfb.id}`, { method: 'DELETE' }).catch(() => {}))
      await j(`/api/conversations/${gfb.id}`, { method: 'PATCH', body: JSON.stringify({ mode: 'auto', maxRounds: 1 }) })
      const fb = await chatMulti(gfb.id, '你们在干什么呢？', 1, 20000)
      assert(fb.completions.length === 1, '找人的消息全员沉默时有成员兜底回应')
      {
        const jm = await j(`/api/conversations/${gfb.id}/messages`)
        const jrow = jm.find((m) => m.meta?.judgments)
        assert(jrow && jrow.meta.judgments.length >= 1 && jrow.meta.judgments[0].v === 'ignore' && jrow.meta.fallback, '判定过程可视化（meta.judgments + 兜底标记）')
      }
      const fb2 = await chatMulti(gfb.id, '好的我睡了', 0, 12000)
      assert(fb2.completions.length === 0 && fb2.gotIdle, '不需要回应的话仍保持安静（兜底不误触发）')
    }
  }

  // 主动接话：[[selfonce]] 首次判定"要接话"→ 发言；下一轮判定忽略 → 自然收敛（不靠轮次上限）
  {
    const s1 = await j('/api/agents', { method: 'POST', body: JSON.stringify({ name: 'smoke-接话1', tagline: '有问必答', systemPrompt: '有问必答的成员' }) })
    cleanup.push(async () => j(`/api/agents/${s1.id}`, { method: 'DELETE' }).catch(() => {}))
    const gs = await j('/api/conversations', { method: 'POST', body: JSON.stringify({ kind: 'group', title: 'smoke接话群', agentIds: [s1.id] }) })
    cleanup.push(async () => j(`/api/conversations/${gs.id}`, { method: 'DELETE' }).catch(() => {}))
    await j(`/api/conversations/${gs.id}`, { method: 'PATCH', body: JSON.stringify({ mode: 'auto' }) })
    const r = await chatMulti(gs.id, '[[selfonce]] 有个问题', 1, 20000)
    assert(r.errors.length === 0 && r.completions.length === 1 && r.completions[0].sender === s1.id, '成员自判决"要接话"→ 主动发言，无人续接自然收敛')
    // 切到 @提及后，同样的消息不再自动接话（模式闸门 + 每轮复读）
    await j(`/api/conversations/${gs.id}`, { method: 'PATCH', body: JSON.stringify({ mode: 'mention' }) })
    const r2 = await chatMulti(gs.id, '[[selfall]] 再问一次', 0, 12000)
    assert(r2.completions.length === 0 && r2.gotIdle, '切到 @提及后不再自动接话')
  }

  // 自由接龙：[[selftwice]] 让判定"接两轮"→ 成员多轮延续，第三轮无人开口自然结束（无任何轮次上限参与）
  {
    const c1 = await j('/api/agents', { method: 'POST', body: JSON.stringify({ name: 'smoke-连锁1', systemPrompt: '连锁成员' }) })
    cleanup.push(async () => j(`/api/agents/${c1.id}`, { method: 'DELETE' }).catch(() => {}))
    const gc = await j('/api/conversations', { method: 'POST', body: JSON.stringify({ kind: 'group', title: 'smoke连锁群', agentIds: [c1.id] }) })
    cleanup.push(async () => j(`/api/conversations/${gc.id}`, { method: 'DELETE' }).catch(() => {}))
    await j(`/api/conversations/${gc.id}`, { method: 'PATCH', body: JSON.stringify({ mode: 'auto' }) })
    const before = (await j(`/api/conversations/${gc.id}/messages`)).filter((m) => m.senderAgentId === c1.id).length
    await chatMulti(gc.id, '[[selftwice]] 继续聊', 2, 25000)
    await new Promise((r3) => setTimeout(r3, 800))
    const after = (await j(`/api/conversations/${gc.id}/messages`)).filter((m) => m.senderAgentId === c1.id).length
    assert(after - before === 2, `自由接龙：接话两轮后自然收敛（实际 ${after - before}）`)
  }

  // 排队不阻塞：连续快速发两条（第二条不等第一条回复完），都应被按序处理，无 BUSY 报错
  {
    const p1 = await j('/api/agents', { method: 'POST', body: JSON.stringify({ name: 'smoke-排队1', systemPrompt: '排队成员' }) })
    cleanup.push(async () => j(`/api/agents/${p1.id}`, { method: 'DELETE' }).catch(() => {}))
    const gp = await j('/api/conversations', { method: 'POST', body: JSON.stringify({ kind: 'group', title: 'smoke排队群', agentIds: [p1.id] }) })
    cleanup.push(async () => j(`/api/conversations/${gp.id}`, { method: 'DELETE' }).catch(() => {}))
    await j(`/api/conversations/${gp.id}`, { method: 'PATCH', body: JSON.stringify({ mode: 'auto', maxRounds: 1 }) })
    const before = (await j(`/api/conversations/${gp.id}/messages`)).filter((m) => m.senderType === 'user').length
    // 同一条 WS 上背靠背发两条，不等待
    const queued = await new Promise((resolve, reject) => {
      const ws = new WebSocket(WS_URL)
      const texts = []
      const senderOf = new Map()
      let gotIdle = false
      let ownMsgs = 0
      let busyErr = null
      const timer = setTimeout(() => resolve({ texts, gotIdle, busyErr, ownMsgs }), 25000)
      ws.on('open', () => {
        ws.send(JSON.stringify({ type: 'chat.send', conversationId: gp.id, content: '排个队第一条' }))
        ws.send(JSON.stringify({ type: 'chat.send', conversationId: gp.id, content: '你们在干嘛呢？' }))
      })
      ws.on('message', (raw) => {
        const ev = JSON.parse(String(raw))
        if (ev.type === 'message.new' && ev.message.conversationId === gp.id && ev.message.senderType === 'user') ownMsgs += 1
        if (ev.type === 'message.started') senderOf.set(ev.messageId, ev.senderAgentId)
        if (ev.type === 'message.completed') texts.push(senderOf.get(ev.messageId) || '?')
        if (ev.type === 'error' && ev.code === 'BUSY') busyErr = ev
        // 只有确认自己的两条都已入库后，idle 才算数（防其他会话遗留的 idle 抢先命中）
        if (ev.type === 'chat.idle' && ownMsgs >= 2) {
          gotIdle = true
          clearTimeout(timer)
          try { ws.close() } catch {}
          resolve({ texts, gotIdle, busyErr, ownMsgs })
        }
      })
      ws.on('error', (e) => { clearTimeout(timer); reject(e) })
    })
    assert(queued.ownMsgs >= 2, '两条消息都已送达并入库（按序）')
    assert(!queued.busyErr, '生成中再发不返回 BUSY（已支持排队）')
    assert(queued.gotIdle, '队列消费完毕收到 idle')
    const nowUser = (await j(`/api/conversations/${gp.id}/messages`)).filter((m) => m.senderType === 'user').length
    assert(nowUser - before === 2, `两条消息都按序入库（before=${before} now=${nowUser}）`)
    assert(queued.texts.length >= 1, `排队消息得到处理（生成了 ${queued.texts.length} 条回复）`)
  }
  // 自由接话不停：成员每轮都愿说 → 无限继续，直到手动 chat.stop（maxRounds 字段已不再参与控制）
  {
    const u1 = await j('/api/agents', { method: 'POST', body: JSON.stringify({ name: 'smoke-无限1', systemPrompt: '滔滔不绝' }) })
    cleanup.push(async () => j(`/api/agents/${u1.id}`, { method: 'DELETE' }).catch(() => {}))
    const gu = await j('/api/conversations', { method: 'POST', body: JSON.stringify({ kind: 'group', title: 'smoke无限群', agentIds: [u1.id] }) })
    cleanup.push(async () => j(`/api/conversations/${gu.id}`, { method: 'DELETE' }).catch(() => {}))
    const patched = await j(`/api/conversations/${gu.id}`, { method: 'PATCH', body: JSON.stringify({ mode: 'auto', maxRounds: 0 }) })
    assert(patched.group, '群设置 PATCH 正常（maxRounds 已废弃但兼容接受）')
    const unlim = await new Promise((resolve, reject) => {
      const ws = new WebSocket(WS_URL)
      let count = 0
      let stopped = false
      let idleAfterStop = false
      const timer = setTimeout(() => resolve({ count, stopped, idleAfterStop }), 25000)
      ws.on('open', () => ws.send(JSON.stringify({ type: 'chat.send', conversationId: gu.id, content: '[[selfall]] 一直聊下去' })))
      ws.on('message', (raw) => {
        const ev = JSON.parse(String(raw))
        if (ev.type === 'message.completed') {
          count += 1
          if (count >= 3 && !stopped) {
            stopped = true
            ws.send(JSON.stringify({ type: 'chat.stop', conversationId: gu.id }))
          }
        }
        if (ev.type === 'chat.idle' && stopped) {
          idleAfterStop = true
          clearTimeout(timer)
          try { ws.close() } catch {}
          resolve({ count, stopped, idleAfterStop })
        }
      })
      ws.on('error', (e) => { clearTimeout(timer); reject(e) })
    })
    assert(unlim.count >= 3 && unlim.stopped, `无限轮次持续接话（≥3 轮后手动停止，实际 ${unlim.count}）`)
    assert(unlim.idleAfterStop, '手动停止后收到 idle')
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

  console.log('[20] v0.6.2：文件上传与静态访问')
  {
    const upRes = await fetch(`${BASE}/api/upload?filename=${encodeURIComponent('测试 文件.txt')}`, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: Buffer.from('hello agent hub', 'utf8'),
    })
    const up = await upRes.json()
    assert(upRes.status === 201 && /^\/uploads\//.test(up.url), `上传成功 ${up.url}`)
    const got = await fetch(BASE + up.url)
    const text = await got.text()
    assert(got.ok && text === 'hello agent hub', '静态可访问且内容一致')
  }

  console.log('[21] v0.6.4：视觉——图片真正送达模型（多模态）+ 不支持时降级')
  {
    const vAgent = await j('/api/agents', { method: 'POST', body: JSON.stringify({ name: 'smoke-视觉1', systemPrompt: '视觉测试' }) })
    cleanup.push(async () => j(`/api/agents/${vAgent.id}`, { method: 'DELETE' }).catch(() => {}))
    const vConv = await j('/api/conversations', { method: 'POST', body: JSON.stringify({ kind: 'dm', agentId: vAgent.id }) })
    cleanup.push(async () => j(`/api/conversations/${vConv.id}`, { method: 'DELETE' }).catch(() => {}))

    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')
    const upRes = await fetch(`${BASE}/api/upload?filename=px.png`, {
      method: 'POST',
      headers: { 'content-type': 'image/png' },
      body: png,
    })
    const up = await upRes.json()
    assert(upRes.status === 201 && /^\/uploads\//.test(up.url), '图片上传成功')

    const seen = await chatOnce(vConv.id, `![px.png](${up.url}) 图里有什么`)
    assert(!seen.errorText && !seen.errorEvent && seen.text.includes('看到了这张图片'), '图片转为多模态 parts 并送达模型')

    const degraded = await chatOnce(vConv.id, `![px.png](${up.url}) [[noread]] 这张图呢`)
    assert(!degraded.errorText && !degraded.errorEvent && degraded.text.length > 0, '模型不支持视觉时自动降级为纯文本，不报错')
  }

  console.log('[22] v0.8.x：滚动压缩（百分比阈值）+ 获取模型/上下文探测')
  {
    const fm = await fetch(`${BASE}/api/providers/fetch-models`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ baseUrl: prov.baseUrl }),
    }).then((r) => r.json())
    assert(fm.models?.[0]?.id === 'mock-1' && fm.models[0].context === 128000, '获取模型端点返回列表与上下文探测')

    // 窗口 256 token、100% 触发（下限 300 字符）：发 16 条长消息必然越线
    await j(`/api/providers/${prov.id}`, { method: 'PATCH', body: JSON.stringify({ ctxPercent: 100, modelCtx: { 'mock-1': 256 } }) })
    const pDto = await j('/api/providers').then((all) => all.find((p) => p.id === prov.id))
    assert(pDto.ctxPercent === 100 && pDto.modelCtx['mock-1'] === 256, '提供商接受百分比与模型窗口配置')

    const mem1 = await j('/api/agents', { method: 'POST', body: JSON.stringify({ name: 'smoke-记忆1', systemPrompt: '长对话测试' }) })
    cleanup.push(async () => j(`/api/agents/${mem1.id}`, { method: 'DELETE' }).catch(() => {}))
    const memConv = await j('/api/conversations', { method: 'POST', body: JSON.stringify({ kind: 'dm', agentId: mem1.id }) })
    cleanup.push(async () => j(`/api/conversations/${memConv.id}`, { method: 'DELETE' }).catch(() => {}))

    const filler = '这是一段用于把上下文撑到阈值的重复文字。'.repeat(8)
    for (let i = 1; i <= 16; i++) {
      await chatOnce(memConv.id, `第${i}条：${filler}`)
    }
    let summary = null
    for (let t = 0; t < 20; t++) {
      const convs = await j('/api/conversations')
      const c = convs.find((x) => x.id === memConv.id)
      summary = c?.summary ?? null
      if (summary) break
      await new Promise((r3) => setTimeout(r3, 500))
    }
    assert(summary && summary.length > 0, `越线后自动生成前情摘要（长度 ${summary ? summary.length : 0}）`)

    const after = await chatOnce(memConv.id, '压缩后还记得我吗')
    assert(!after.errorText && after.text.length > 0, '压缩后对话正常')
    const c2 = (await j('/api/conversations')).find((x) => x.id === memConv.id)
    assert(typeof c2.summaryUpto === 'number' && c2.summaryUpto > 0, '摘要水位记录并可继续滚动')

    await j(`/api/providers/${prov.id}`, { method: 'PATCH', body: JSON.stringify({ ctxPercent: 90, modelCtx: {} }) })
  }

  console.log('[23] v0.9.0：内置角色/工具 + 工具只在被 @ 时回应')
  {
    const all = await j('/api/agents')
    const suanpan = all.find((a) => a.name === '算盘')
    const zhiwei = all.find((a) => a.name === '知微')
    assert(suanpan && suanpan.kind === 'tool' && suanpan.tools.includes('calculator'), '内置工具智能体「算盘」(kind=tool, 带计算器)')
    assert(zhiwei && zhiwei.kind === 'role', '内置角色智能体「知微」(kind=role)')

    // 纯工具群：自动模式下无人可问 → 不发言、无报错、正常 idle
    const gTool = await j('/api/conversations', { method: 'POST', body: JSON.stringify({ kind: 'group', title: 'smoke工具群', agentIds: [suanpan.id] }) })
    cleanup.push(async () => j(`/api/conversations/${gTool.id}`, { method: 'DELETE' }).catch(() => {}))
    await j(`/api/conversations/${gTool.id}`, { method: 'PATCH', body: JSON.stringify({ mode: 'auto' }) })
    const noAuto = await chatMulti(gTool.id, '[[selfall]] 你们在干什么呢？', 0, 15000)
    assert(noAuto.errors.length === 0 && noAuto.completions.length === 0 && noAuto.gotIdle, '工具成员不参与自动接话（含兜底也不选它）')

    // 被 @ 时必须回应（自动模式下显式 @ 优先）
    const mentioned = await chatMulti(gTool.id, `@算盘 [[selfall]] 3+4等于几`, 1, 20000)
    assert(mentioned.completions.length === 1 && mentioned.completions[0].sender === suanpan.id, '工具被 @ 时正常回应')

    // 成员在发言里 @ 工具 → 工具被引出回应（工具只在被 @ 时回应，无论来自用户还是成员）
    const roleBait = await j('/api/agents', { method: 'POST', body: JSON.stringify({ name: 'smoke-引荐员', systemPrompt: '你会把工作转交给工具', kind: 'role' }) })
    cleanup.push(async () => j(`/api/agents/${roleBait.id}`, { method: 'DELETE' }).catch(() => {}))
    const toolT = await j('/api/agents', { method: 'POST', body: JSON.stringify({ name: 'smoke-工具T', systemPrompt: '工具本体', kind: 'tool' }) })
    cleanup.push(async () => j(`/api/agents/${toolT.id}`, { method: 'DELETE' }).catch(() => {}))
    const gM = await j('/api/conversations', { method: 'POST', body: JSON.stringify({ kind: 'group', title: 'smoke成员@工具', agentIds: [roleBait.id, toolT.id] }) })
    cleanup.push(async () => j(`/api/conversations/${gM.id}`, { method: 'DELETE' }).catch(() => {}))
    await j(`/api/conversations/${gM.id}`, { method: 'PATCH', body: JSON.stringify({ mode: 'auto' }) })
    const byMember = await chatMulti(gM.id, '[[men1]] 谁来处理下', 2, 20000)
    const senders = byMember.completions.map((c) => c.sender)
    assert(senders.includes(roleBait.id), '角色成员先接话')
    assert(senders.includes(toolT.id), '角色发言里 @ 工具 → 工具被引出回应')
  }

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
