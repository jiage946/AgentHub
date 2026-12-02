import fs from 'node:fs'
import path from 'node:path'
import https from 'node:https'
import Fastify from 'fastify'
import cors from '@fastify/cors'
import fastifyStatic from '@fastify/static'
import { APP_VERSION, HOST, HTTPS_PORT, PORT, TLS_CERT, TLS_KEY, UPLOADS_DIR, WEB_DIST } from './config.ts'
import { initDb } from './db.ts'
import * as store from './store.ts'
import { registerApi } from './api.ts'
import { Hub } from './hub.ts'
import { startScheduler } from './scheduler.ts'

initDb()
fs.mkdirSync(UPLOADS_DIR, { recursive: true })
if (store.autoSetDefaultIfUnset()) console.log('[agent-hub] 已自动将全局默认模型设为第一个可用提供商')

// requestTimeout 放宽到 6 分钟：审批闸门（工具审批开启时）会让 API 请求挂起等待用户决定，上限 5 分钟
const app = Fastify({ logger: { level: (process.env.AH_LOG as any) ?? 'info' }, requestTimeout: 360_000 })
await app.register(cors, { origin: true })
registerApi(app)

if (fs.existsSync(path.join(WEB_DIST, 'index.html'))) {
  await app.register(fastifyStatic, { root: WEB_DIST })
  app.log.info(`serving web dist from ${WEB_DIST}`)
}

// WS 挂在同一个 HTTP server 上（/ws 路径）
const hub = new Hub(app.server)
void hub

process.on('unhandledRejection', (e) => app.log.error({ e }, 'unhandledRejection'))
process.on('uncaughtException', (e) => {
  app.log.error({ e }, 'uncaughtException')
  process.exit(1)
})

await app.listen({ host: HOST, port: PORT })
app.log.info(`Agent Hub v${APP_VERSION} ready → http://${HOST}:${PORT} (ws: /ws)`)

// 定时任务调度循环（到点以用户消息注入会话，走正常应答管线）
startScheduler({ info: (m) => app.log.info(m), warn: (m) => app.log.warn(m) })

// HTTPS（可选）：同一 Fastify 路由 + 同一 Hub 挂到第二个 TLS server（游戏音频/剪贴板等需要安全上下文）
if (HTTPS_PORT > 0) {
  try {
    const key = fs.readFileSync(TLS_KEY)
    const cert = fs.readFileSync(TLS_CERT)
    await app.ready()
    const httpsServer = https.createServer({ key, cert })
    for (const h of app.server.listeners('request')) httpsServer.on('request', h as (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => void)
    hub.attachServer(httpsServer)
    httpsServer.listen(HTTPS_PORT, HOST)
    app.log.info(`HTTPS ready → https://${HOST}:${HTTPS_PORT}（自签证书，浏览器首次访问需选择"继续前往"）`)
  } catch (e: any) {
    app.log.warn(`HTTPS 未启用（AH_HTTPS_PORT=${HTTPS_PORT}）：${e?.message ?? e}`)
  }
}
