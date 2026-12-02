// 后台任务：把长命令（ComfyUI 生成、构建等）投递到会话工作区异步执行，
// 完成后以系统消息通知本会话——对应 DSH 的后台任务体验。任务表在内存（服务重启即失，
// 运行中的子进程随容器一起终止）。
import { spawn } from 'node:child_process'
import { broadcastEvent, followUpBackground, pushSystemMessage } from '../hub.ts'
import type { BgTaskDto } from '../../../shared/protocol.ts'

function snapshot(t: BgTask): BgTaskDto {
  const state = t.endedAt === undefined ? (t.killed ? 'killed' : 'running') : t.exitCode === 0 ? 'done' : 'failed'
  return { id: t.id, conversationId: t.conversationId, label: t.label, command: t.command, state, startedAt: t.startedAt, endedAt: t.endedAt, exitCode: t.exitCode, tail: t.tail.slice(-1500) }
}

/** 某会话的后台任务（新的在前） */
export function listBgTasks(conversationId: string): BgTaskDto[] {
  return [...tasks.values()].filter((t) => t.conversationId === conversationId).sort((a, b) => b.startedAt - a.startedAt).map(snapshot)
}

interface BgTask {
  id: string
  conversationId: string
  label: string
  command: string
  cwd: string
  startedAt: number
  endedAt?: number
  exitCode?: number | null
  tail: string
  killed?: boolean
  lastPush?: number
}

const tasks = new Map<string, BgTask>()
const MAX_TAIL = 4000
const KEEP_DONE = 20
const DEFAULT_TIMEOUT_MS = 30 * 60_000

export const BG_GATE = new Set(['run_bg'])

export function bgToolSpecs(): unknown[] {
  return [
    {
      type: 'function',
      function: {
        name: 'run_bg',
        description:
          '把一条耗时较长的命令提交到后台执行（立即返回任务编号，不等待）。完成或失败时本会话会自动收到系统通知。适合 ComfyUI 生成、编译构建等。禁止用于需要立即拿到输出的短命令（那种直接在当前回合处理或询问用户）。',
        parameters: {
          type: 'object',
          properties: {
            command: { type: 'string', description: '要执行的 shell 命令（单条，可含管道）' },
            label: { type: 'string', description: '任务的简短中文描述（用于通知），如 "生成开场视频"' },
          },
          required: ['command'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'bg_status',
        description: '查询后台任务状态：不传 id 则列出全部；传 id 返回该任务的进度与输出尾部。',
        parameters: {
          type: 'object',
          properties: { id: { type: 'string', description: '任务编号（bg-…），可省略' } },
        },
      },
    },
  ]
}

function trimTail(t: BgTask, chunk: string) {
  t.tail = (t.tail + chunk).slice(-MAX_TAIL)
  const now = Date.now()
  if (now - (t.lastPush ?? 0) > 3000) {
    t.lastPush = now
    broadcastEvent({ type: 'bg.update', task: snapshot(t) })
  }
}

function fmt(t: BgTask): string {
  const state = t.endedAt === undefined ? (t.killed ? '已终止' : '运行中') : t.exitCode === 0 ? '完成' : `失败(exit ${t.exitCode})`
  const secs = Math.round(((t.endedAt ?? Date.now()) - t.startedAt) / 1000)
  return `${t.id} [${state}] 「${t.label}」 已运行 ${secs}s\n命令：${t.command.slice(0, 200)}\n目录：${t.cwd}${t.tail ? `\n输出尾部：\n${t.tail.slice(-1200)}` : ''}`
}

export async function runBgTool(name: string, argsRaw: string, ctx: { conversationId: string; agentName: string; agentId?: string | null; cwd: string }): Promise<string> {
  let args: Record<string, any> = {}
  try {
    args = JSON.parse(argsRaw || '{}')
  } catch {
    /* ignore */
  }

  if (name === 'bg_status') {
    const id = args.id ? String(args.id).trim() : null
    if (id) {
      const t = tasks.get(id)
      return t ? fmt(t) : `（没有任务 ${id}。注意：服务重启会清空任务表。）`
    }
    const all = [...tasks.values()].sort((a, b) => b.startedAt - a.startedAt)
    if (!all.length) return '（当前没有后台任务。注意：服务重启会清空任务表。）'
    return all.map((t) => `${t.id} [${t.endedAt === undefined ? '运行中' : t.exitCode === 0 ? '完成' : '失败'}] 「${t.label}」`).join('\n')
  }

  // run_bg
  const command = String(args.command ?? '').trim()
  if (!command) return '（run_bg 需要 command）'
  const label = String(args.label ?? '').trim() || command.slice(0, 40)
  const id = `bg-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
  const t: BgTask = { id, conversationId: ctx.conversationId, label, command, cwd: ctx.cwd, startedAt: Date.now(), tail: '' }
  tasks.set(id, t)
  broadcastEvent({ type: 'bg.update', task: snapshot(t) })
  // 只保留最近若干条已结束任务
  const done = [...tasks.values()].filter((x) => x.endedAt !== undefined).sort((a, b) => a.endedAt! - b.endedAt!)
  while (done.length > KEEP_DONE) {
    const old = done.shift()!
    tasks.delete(old.id)
  }

  let child: ReturnType<typeof spawn>
  try {
    child = spawn('/bin/sh', ['-c', command], { cwd: t.cwd, env: process.env })
  } catch (e: any) {
    tasks.delete(id)
    return `（启动失败：${e?.message ?? e}）`
  }
  child.stdout?.on('data', (d) => trimTail(t, String(d)))
  child.stderr?.on('data', (d) => trimTail(t, String(d)))
  const killer = setTimeout(() => {
    if (t.endedAt === undefined) {
      t.killed = true
      child.kill('SIGKILL')
    }
  }, DEFAULT_TIMEOUT_MS)
  child.on('exit', (code) => {
    clearTimeout(killer)
    t.endedAt = Date.now()
    t.exitCode = code
    broadcastEvent({ type: 'bg.update', task: snapshot(t) })
    const secs = Math.round((t.endedAt - t.startedAt) / 1000)
    const tail = t.tail.trim() ? `\n—— 输出尾部 ——\n${t.tail.slice(-600)}` : ''
    const head = t.killed
      ? `⏰ 后台任务「${label}」超时已终止（${secs}s）。提交人：${ctx.agentName}`
      : code === 0
        ? `✅ 后台任务「${label}」完成（${secs}s）。提交人：${ctx.agentName}${tail}`
        : `❌ 后台任务「${label}」失败（exit ${code}，${secs}s）。提交人：${ctx.agentName}${tail}`
    try {
      pushSystemMessage(ctx.conversationId, head, {
        event: true,
        bg: { id, st: t.killed ? 'timeout' : code === 0 ? 'done' : 'fail', label, secs, exit: code, by: ctx.agentName, tail: t.tail.slice(-4000) },
      })
      // 谁提交、谁处理：自动唤起提交者阅读结果并向用户汇报（会话忙则跳过，通知已入历史）
      if (ctx.agentId) followUpBackground(ctx.conversationId, ctx.agentId, label, head)
    } catch {
      /* 会话可能已删除 */
    }
  })
  return `已提交后台任务 ${id}「${label}」（目录 ${t.cwd}）。完成后本会话会自动收到通知；不要原地等待，可先回复用户。`
}
