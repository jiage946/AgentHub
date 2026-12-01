// 群工作区只读文件工具：工作群里的模型成员可查看/读取群绑定目录（不写入，避免与 CLI 成员打架）。
// 由 runner 在会话设置了 cli_workspace 时注入，不进全局工具注册表。
import * as fs from 'node:fs'
import * as path from 'node:path'

const WS_TOOL_NAMES = new Set(['ws_list', 'ws_read', 'ws_search'])
const MAX_LIST = 200
const MAX_READ_CHARS = 8000
const MAX_SEARCH_FILES = 300
const MAX_SEARCH_MATCHES = 40
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.next', '__pycache__', '.venv', 'target'])

export function wsToolSpecs(): unknown[] {
  return [
    {
      type: 'function',
      function: {
        name: 'ws_list',
        description: '列出群工作区目录中的文件和子目录（只读）。path 省略则列根目录。',
        parameters: {
          type: 'object',
          properties: { path: { type: 'string', description: '相对路径，如 src 或 . （默认根目录）' } },
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'ws_read',
        description: '读取群工作区中一个文本文件的内容（只读，过长会截断）。from 为起始行（0 起），可分段读大文件。',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: '相对路径，如 README.md' },
            from: { type: 'number', description: '起始行号，默认 0' },
          },
          required: ['path'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'ws_search',
        description: '在群工作区的文本文件里搜索一段文字（不区分大小写的子串匹配），返回 文件:行号 摘要。',
        parameters: {
          type: 'object',
          properties: { query: { type: 'string', description: '要搜索的文字' } },
          required: ['query'],
        },
      },
    },
  ]
}

function resolveIn(root: string, p: string): string | null {
  const abs = path.resolve(root, p ?? '.')
  const norm = path.normalize(abs)
  if (norm !== root && !norm.startsWith(root + path.sep)) return null // 越狱拒绝
  return norm
}

function walk(root: string, dir: string, out: string[], budget: { n: number }) {
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const e of entries) {
    if (budget.n-- <= 0) return
    if (e.name.startsWith('.') && e.isDirectory()) continue
    const rel = path.relative(root, path.join(dir, e.name))
    if (e.isDirectory()) {
      if (SKIP_DIRS.has(e.name)) continue
      out.push(rel + '/')
      walk(root, path.join(dir, e.name), out, budget)
    } else {
      out.push(rel)
    }
  }
}

export async function runWsTool(name: string, argsRaw: string, workspace: string): Promise<string> {
  let args: Record<string, any> = {}
  try {
    args = JSON.parse(argsRaw || '{}')
  } catch {
    /* ignore */
  }
  const root = path.resolve(workspace)
  if (!fs.existsSync(root)) return `（工作区不存在：${root}）`

  if (name === 'ws_list') {
    const dir = resolveIn(root, String(args.path ?? '.'))
    if (!dir) return '（路径越界：只能访问工作区内部）'
    const out: string[] = []
    walk(root, dir, out, { n: MAX_LIST })
    if (!out.length) return '（空目录）'
    return out.slice(0, MAX_LIST).join('\n')
  }

  if (name === 'ws_read') {
    const file = resolveIn(root, String(args.path ?? ''))
    if (!file) return '（路径越界：只能访问工作区内部）'
    let st: fs.Stats
    try {
      st = fs.statSync(file)
    } catch {
      return `（文件不存在：${args.path}）`
    }
    if (st.isDirectory()) return '（这是目录，请用 ws_list）'
    const buf = Buffer.alloc(Math.min(st.size, 64 * 1024))
    const fd = fs.openSync(file, 'r')
    fs.readSync(fd, buf, 0, buf.length, 0)
    fs.closeSync(fd)
    if (buf.includes(0)) return `（二进制文件，${st.size} 字节，无法按文本读取）`
    const lines = buf.toString('utf8').split('\n')
    const from = Math.max(0, Number(args.from) || 0)
    const slice = lines.slice(from)
    let text = ''
    let n = 0
    for (const l of slice) {
      if (text.length + l.length + 1 > MAX_READ_CHARS) break
      text += l + '\n'
      n++
    }
    const more = from + n < lines.length ? `\n…（还有 ${lines.length - from - n} 行，可用 from=${from + n} 继续）` : ''
    return `${file}（第 ${from + 1}-${from + n} 行，共 ${lines.length} 行）\n${text}${more}`
  }

  if (name === 'ws_search') {
    const q = String(args.query ?? '').toLowerCase()
    if (!q) return '（请提供搜索文字）'
    const files: string[] = []
    walk(root, root, files, { n: 3000 })
    const hits: string[] = []
    let scanned = 0
    for (const rel of files) {
      if (rel.endsWith('/') || hits.length >= MAX_SEARCH_MATCHES || scanned++ >= MAX_SEARCH_FILES) break
      const abs = path.join(root, rel)
      let st: fs.Stats
      try {
        st = fs.statSync(abs)
      } catch {
        continue
      }
      if (st.size > 512 * 1024) continue
      let content: string
      try {
        content = fs.readFileSync(abs, 'utf8')
      } catch {
        continue
      }
      const lines = content.split('\n')
      for (let i = 0; i < lines.length && hits.length < MAX_SEARCH_MATCHES; i++) {
        if (lines[i]!.toLowerCase().includes(q)) hits.push(`${rel}:${i + 1}: ${lines[i]!.trim().slice(0, 120)}`)
      }
    }
    return hits.length ? hits.join('\n') : `（没找到包含「${args.query}」的内容）`
  }

  return '（未知工具）'
}

export { WS_TOOL_NAMES }
