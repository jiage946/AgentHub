import crypto from 'node:crypto'
import fs from 'node:fs'
import { MASTER_KEY_FILE } from './config.ts'

let cachedKey: Buffer | null = null

function masterKey(): Buffer {
  if (cachedKey) return cachedKey
  fs.mkdirSync(MASTER_KEY_FILE.slice(0, MASTER_KEY_FILE.lastIndexOf('/')), { recursive: true })
  if (fs.existsSync(MASTER_KEY_FILE)) {
    cachedKey = Buffer.from(fs.readFileSync(MASTER_KEY_FILE, 'utf8').trim(), 'hex')
  } else {
    cachedKey = crypto.randomBytes(32)
    fs.writeFileSync(MASTER_KEY_FILE, cachedKey.toString('hex'))
  }
  return cachedKey
}

export function encryptSecret(plain: string): string {
  if (!plain) return ''
  const iv = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv('aes-256-gcm', masterKey(), iv)
  const ct = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
  return [iv, cipher.getAuthTag(), ct].map((b) => b.toString('base64')).join('.')
}

export function decryptSecret(enc: string): string {
  if (!enc) return ''
  const parts = enc.split('.')
  if (parts.length !== 3) return ''
  const [iv, tag, ct] = parts.map((s) => Buffer.from(s, 'base64'))
  const decipher = crypto.createDecipheriv('aes-256-gcm', masterKey(), iv)
  decipher.setAuthTag(tag)
  try {
    return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8')
  } catch {
    return '' // master key 换了：宁可空 Key 也不崩溃
  }
}
