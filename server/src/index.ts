import fs from 'node:fs'
import path from 'node:path'
import Fastify from 'fastify'
import cors from '@fastify/cors'
import fastifyStatic from '@fastify/static'
import { APP_VERSION, HOST, PORT, UPLOADS_DIR, WEB_DIST } from './config.ts'
import { initDb } from './db.ts'
import * as store from './store.ts'
import { registerApi } from './api.ts'
import { Hub } from './hub.ts'

initDb()
fs.mkdirSync(UPLOADS_DIR, { recursive: true })
if (store.autoSetDefaultIfUnset()) console.log('[agent-hub] 已自动将全局默认模型设为第一个可用提供商')

const app = Fastify({ logger: { level: (process.env.AH_LOG as any) ?? 'info' } })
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
