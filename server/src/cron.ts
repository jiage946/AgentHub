/**
 * 极简 5 段 cron（分 时 日 月 周）：支持 * , - /（步长），周 0/7=周日。
 * 按服务器本地时间计算（容器 TZ=Asia/Shanghai）。仅用于定时任务调度。
 */

export type FieldSet = Set<number>

const RANGES: Array<[number, number]> = [
  [0, 59], // 分
  [0, 23], // 时
  [1, 31], // 日
  [1, 12], // 月
  [0, 6], // 周
]

function parseField(raw: string, min: number, max: number, isDow: boolean): FieldSet {
  const out = new Set<number>()
  for (const part of raw.split(',')) {
    if (!part) throw new Error(`空的 cron 段片段："${raw}"`)
    const m = part.match(/^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/)
    if (!m) throw new Error(`无法解析的 cron 段片段："${part}"`)
    const body = m[1]
    const step = m[2] ? Number(m[2]) : 1
    if (step < 1) throw new Error(`步长必须 ≥ 1："${part}"`)
    let lo: number
    let hi: number
    if (body === '*') {
      lo = min
      hi = max
    } else {
      const [a, b] = body.split('-').map(Number)
      lo = a
      hi = b ?? a
    }
    if (isDow) {
      // 允许 7 表示周日
      if (lo === 7) lo = 0
      if (hi === 7) hi = 0
    }
    if (lo < min || hi > max || lo > hi) throw new Error(`cron 段越界："${part}"（允许 ${min}-${max}）`)
    for (let v = lo; v <= hi; v += step) out.add(v)
  }
  if (!out.size) throw new Error('cron 段无有效取值')
  return out
}

export interface CronSpec {
  minute: FieldSet
  hour: FieldSet
  dom: FieldSet
  month: FieldSet
  dow: FieldSet
  domStar: boolean
  dowStar: boolean
}

export function parseCron(spec: string): CronSpec {
  const parts = String(spec).trim().split(/\s+/)
  if (parts.length !== 5) throw new Error('cron 需要 5 段：分 时 日 月 周')
  const [minute, hour, dom, month, dow] = parts.map((p, i) => parseField(p, RANGES[i][0], RANGES[i][1], i === 4))
  return {
    minute,
    hour,
    dom,
    month,
    dow,
    domStar: parts[2] === '*',
    dowStar: parts[4] === '*',
  }
}

/** 某日是否匹配（标准 cron 语义：日与周都受限时任一命中即可，否则按受限的那个） */
function dayMatch(c: CronSpec, d: Date): boolean {
  if (!c.month.has(d.getMonth() + 1)) return false
  const domOk = c.dom.has(d.getDate())
  const dowOk = c.dow.has(d.getDay())
  if (c.domStar && c.dowStar) return true
  if (c.domStar) return dowOk
  if (c.dowStar) return domOk
  return domOk || dowOk
}

/** 从 fromMs（含）之后的下一个匹配时刻（毫秒，本地时间）。找不到（一年内）抛错。 */
export function nextCronMs(spec: CronSpec, fromMs = Date.now()): number {
  const d = new Date(fromMs)
  d.setSeconds(0, 0)
  d.setMinutes(d.getMinutes() + 1)
  const limit = fromMs + 366 * 24 * 3600_000
  while (d.getTime() < limit) {
    if (!dayMatch(spec, d)) {
      // 整天不匹配：直接跳到次日 00:00，避免逐分钟空转
      d.setDate(d.getDate() + 1)
      d.setHours(0, 0, 0, 0)
      continue
    }
    if (spec.hour.has(d.getHours())) {
      if (spec.minute.has(d.getMinutes())) return d.getTime()
      d.setMinutes(d.getMinutes() + 1)
      continue
    }
    d.setHours(d.getHours() + 1, 0, 0, 0)
  }
  throw new Error('该 cron 表达式一年内没有触发时刻')
}
