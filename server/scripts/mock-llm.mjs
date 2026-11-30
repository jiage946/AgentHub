import http from 'node:http'

/**
 * 一个极简 OpenAI 兼容假服务，用于无 Key 的端到端验证。
 * 行为脚本：
 *  - 最后一条 user 消息含 "[[tool]]" 且请求带 tools 且尚无 tool 结果 → 返回 tool_call: now
 *  - 含 "[[handoff]]" 且 tools 里有 handoff 且尚无 tool 结果 → 返回 tool_call: handoff(to=smoke-乙)
 *  - 含 "[[createagent]]" 且 tools 里有 create_agent 且尚无 tool 结果 → 返回 tool_call: create_agent
 *  - 含 "[[failonce]]"：该文本第一次请求返回 500，之后正常（用于验证重试）
 *  - 非流式且提示词含 "群聊的调度器" → 返回 {"speakers":["<第一个成员id>"]}
 *  - 其他 → 流式回显文本（若已带 tool 结果会注明）
 */
const failCounts = new Map()
const selfCounts = { once: 0, twice: 0 }

export function startMock(port = 9394) {
  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && String(req.url).endsWith('/models')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'mock-1', object: 'model', context_length: 128000 }] }))
      return
    }
    if (req.method === 'POST' && String(req.url).endsWith('/chat/completions')) {
      let body = ''
      req.on('data', (c) => (body += c))
      req.on('end', () => {
        let j = {}
        try {
          j = JSON.parse(body || '{}')
        } catch {
          /* ignore */
        }
        const messages = j.messages ?? []
        const lastUser = [...messages].reverse().find((m) => m.role === 'user')
        const flat = (c) =>
          Array.isArray(c)
            ? c.map((p) => (p.type === 'text' ? p.text : '[图片]')).join('\n')
            : String(c ?? '')
        const userText = flat(lastUser?.content)
        const hasImagePart = Array.isArray(lastUser?.content) && lastUser.content.some((p) => p.type === 'image_url')
        // 模拟"不支持视觉的模型"：带图片的请求返回 400
        if (hasImagePart && userText.includes('[[noread]]')) {
          res.writeHead(400, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: { message: 'model does not support images' } }))
          return
        }
        const hasToolResult = messages.some((m) => m.role === 'tool')
        const toolNames = (j.tools ?? []).map((t) => t.function?.name).filter(Boolean)

        // 对该文本的前两次请求必失败（配合 maxRetries=1：首次调用+重试都失败 → 上层得到错误；之后成功，测试重试路径）
        if (userText.includes('[[failonce]]') && !hasToolResult) {
          const n = (failCounts.get(userText) ?? 0) + 1
          failCounts.set(userText, n)
          if (n <= 2) {
            res.writeHead(500, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ error: { message: 'mock 故意失败（第' + n + '次）' } }))
            return
          }
        }


        // 自判决路径（非流式）：群成员是否接话
        if (!j.stream && userText.includes('群聊自动接话器')) {
          if (userText.includes('[[selferr]]')) {
            res.writeHead(500, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ error: { message: 'self-check 网络请求失败' } }))
            return
          }
          let d = '忽略'
          if (userText.includes('[[selfonce]]')) {
            selfCounts.once += 1
            d = selfCounts.once === 1 ? '要接话' : '忽略' // 只接一次 → 第二轮自然收敛
          } else if (userText.includes('[[selftwice]]')) {
            selfCounts.twice += 1
            d = selfCounts.twice <= 2 ? '要接话' : '忽略' // 接两轮 → 第三轮收敛
          } else if (userText.includes('[[men1]]')) {
            selfCounts.men1 = (selfCounts.men1 || 0) + 1
            d = selfCounts.men1 === 1 ? '要接话' : '忽略' // 只接一次，第二轮收敛
          } else if (userText.includes('[[selfall]]')) d = '要接话'
          else if (userText.includes('[[selfgarbage]]')) d = '这个嘛我不太会说清楚呢'
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: d } }] }))
          return
        }

        let reply = hasImagePart ? '我看到了这张图片。' : `【模拟回复】收到：${userText.slice(0, 60)}`
        if (hasToolResult) reply = `【工具结果已收到】${reply}`
        if (j.stream && userText.includes('[[men1]]')) reply = '好的，这件事交给 @smoke-工具T 处理吧。'

        // 工具/转交路径
        if (j.stream && toolNames.length && !hasToolResult) {
          let toolCall = null
          if (userText.includes('[[handoff]]') && toolNames.includes('handoff')) {
            toolCall = { name: 'handoff', args: JSON.stringify({ to: 'smoke-乙', instruction: '接力完成第二部分' }) }
          } else if (userText.includes('[[createagent]]') && toolNames.includes('create_agent')) {
            toolCall = { name: 'create_agent', args: JSON.stringify({ name: 'smoke-工具建', tagline: '工具创建', system_prompt: '由父智能体用工具创建' }) }
          } else if (userText.includes('[[tool]]') && toolNames.includes('now')) {
            toolCall = { name: 'now', args: '{}' }
          }
          if (toolCall) {
            res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
            res.write(
              `data: ${JSON.stringify({
                choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: toolCall.name, arguments: toolCall.args } }] } }],
              })}\n\n`,
            )
            res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] })}\n\n`)
            res.write('data: [DONE]\n\n')
            res.end()
            return
          }
        }

        if (j.stream) {
          res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
          const chunks = reply.match(/.{1,8}/gsu) ?? [reply]
          for (const c of chunks) {
            res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: c } }] })}\n\n`)
          }
          res.write(
            `data: ${JSON.stringify({
              choices: [{ delta: {}, finish_reason: 'stop' }],
              usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
            })}\n\n`,
          )
          res.write('data: [DONE]\n\n')
          res.end()
        } else {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: reply } }] }))
        }
      })
    } else {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{}')
    }
  })
  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () =>
      resolve({ url: `http://127.0.0.1:${port}/v1`, close: () => server.close() }),
    )
  })
}
