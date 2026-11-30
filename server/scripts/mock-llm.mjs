import http from 'node:http'

/** 一个极简 OpenAI 兼容假服务，用于无 Key 的端到端验证 */
export function startMock(port = 9394) {
  const server = http.createServer((req, res) => {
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
        const lastUser = [...(j.messages ?? [])].reverse().find((m) => m.role === 'user')
        const reply = `【模拟回复】收到：${String(lastUser?.content ?? '').slice(0, 60)}`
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
    } else if (String(req.url).includes('404')) {
      res.writeHead(404)
      res.end()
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
