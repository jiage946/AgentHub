import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

export const ROOT_DIR = path.resolve(__dirname, '..') // server/
export const DATA_DIR = process.env.AH_DATA_DIR ?? path.join(ROOT_DIR, 'data')
export const DB_FILE = path.join(DATA_DIR, 'agent-hub.db')
export const MASTER_KEY_FILE = path.join(DATA_DIR, '.master.key')
export const UPLOADS_DIR = path.join(DATA_DIR, 'uploads')
export const WEB_DIST = path.resolve(ROOT_DIR, '../web/dist')

export const PORT = Number(process.env.AH_PORT ?? 8787)
export const HOST = process.env.AH_HOST ?? '127.0.0.1'
// HTTPS（可选）：AH_HTTPS_PORT>0 且证书存在时启用，与 http 同进程双协议共享状态
export const HTTPS_PORT = Number(process.env.AH_HTTPS_PORT ?? 0)
export const TLS_CERT = process.env.AH_TLS_CERT ?? '/etc/agent-hub/tls/cert.pem'
export const TLS_KEY = process.env.AH_TLS_KEY ?? '/etc/agent-hub/tls/key.pem'
export const APP_VERSION = '0.45.1'
