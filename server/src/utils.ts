import { randomUUID } from 'node:crypto'

export const now = () => Date.now()
export const newId = (prefix = '') => prefix + randomUUID()

export class AppError extends Error {
  code: string
  status: number
  constructor(code: string, message: string, status = 400) {
    super(message)
    this.code = code
    this.status = status
  }
}

export const badRequest = (message: string) => new AppError('BAD_REQUEST', message, 400)
export const notFound = (what: string) => new AppError('NOT_FOUND', `${what}不存在`, 404)

export function jsonParse<T>(text: unknown, fallback: T): T {
  if (typeof text !== 'string' || !text) return fallback
  try {
    return JSON.parse(text) as T
  } catch {
    return fallback
  }
}

export const USER_MEMBER = '__user__'
