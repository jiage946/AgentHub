import * as store from './store.ts'
import { nextCronMs, parseCron } from './cron.ts'
import { injectScheduledMessage } from './hub.ts'
import type { Row } from './db.ts'

const TICK_MS = 15_000

let timer: ReturnType<typeof setInterval> | null = null
let log: { info: (msg: string) => void; warn: (msg: string) => void } = console as any

/** 触发一条任务并续排：cron 排下一班；once 停用。会话已删等级联异常则停用。 */
function fire(row: Row) {
  const id = String(row.id)
  const specType = String(row.spec_type)
  let next: number | null = null
  if (specType === 'cron') {
    try {
      next = nextCronMs(parseCron(String(row.spec)))
    } catch {
      next = null // 表达式损坏（理论上创建时已校验）：触发完即停用
    }
  }
  try {
    injectScheduledMessage(String(row.conversation_id), String(row.content), {
      spec: String(row.spec),
      by: row.created_by ? String(row.created_by) : undefined,
    })
  } catch (e: any) {
    store.disableSchedule(id)
    log.warn(`[scheduler] 任务 ${id} 注入失败已停用：${e?.message ?? e}`)
    return
  }
  store.markScheduleFired(id, next, Date.now())
}

function tick() {
  let due: Row[] = []
  try {
    due = store.schedulesDue(Date.now())
  } catch (e: any) {
    log.warn(`[scheduler] 查询失败：${e?.message ?? e}`)
    return
  }
  for (const row of due) {
    try {
      fire(row)
    } catch (e: any) {
      log.warn(`[scheduler] 任务 ${row.id} 触发异常：${e?.message ?? e}`)
    }
  }
}

/** 启动调度循环（幂等）。停机期间错过的班次：cron 于启动后补触一次再续排；once 过期 ≤2 分钟仍补发。 */
export function startScheduler(logger?: { info: (msg: string) => void; warn: (msg: string) => void }) {
  if (logger) log = logger
  if (timer) return
  timer = setInterval(() => {
    try {
      tick()
    } catch (e: any) {
      log.warn(`[scheduler] tick 异常：${e?.message ?? e}`)
    }
  }, TICK_MS)
  // 启动即扫一遍：错过时刻的尽快补上
  setTimeout(() => {
    try {
      tick()
    } catch {
      /* ignore */
    }
  }, 2_000)
}
