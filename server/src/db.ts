import { DatabaseSync } from 'node:sqlite'
import fs from 'node:fs'
import { DATA_DIR, DB_FILE } from './config.ts'
import { now } from './utils.ts'
import { PARENT_AGENT_ID, PARENT_AGENT_NAME, PARENT_AGENT_AVATAR, PARENT_DM_ID, PARENT_DM_TITLE, PARENT_SYSTEM_PROMPT } from './prompts.ts'

export type Row = Record<string, string | number | null>

fs.mkdirSync(DATA_DIR, { recursive: true })
export const db = new DatabaseSync(DB_FILE)

const SCHEMA = `
CREATE TABLE IF NOT EXISTS providers(
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  base_url      TEXT NOT NULL,
  api_key_enc   TEXT NOT NULL DEFAULT '',
  models        TEXT NOT NULL DEFAULT '[]',
  created_at    INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS agents(
  id             TEXT PRIMARY KEY,
  name           TEXT NOT NULL,
  avatar         TEXT NOT NULL DEFAULT '🤖',
  tagline        TEXT NOT NULL DEFAULT '',
  system_prompt  TEXT NOT NULL DEFAULT '',
  model_mode     TEXT NOT NULL DEFAULT 'inherit',
  provider_id    TEXT,
  model_id       TEXT,
  params         TEXT NOT NULL DEFAULT '{}',
  tools          TEXT NOT NULL DEFAULT '[]',
  is_parent      INTEGER NOT NULL DEFAULT 0,
  archived       INTEGER NOT NULL DEFAULT 0,
  created_at     INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS conversations(
  id          TEXT PRIMARY KEY,
  kind        TEXT NOT NULL,
  title       TEXT,
  created_at  INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS group_settings(
  conversation_id  TEXT PRIMARY KEY,
  mode             TEXT NOT NULL DEFAULT 'mention',
  max_rounds       INTEGER NOT NULL DEFAULT 2,
  allow_handoff    INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS group_members(
  conversation_id  TEXT NOT NULL,
  agent_id         TEXT NOT NULL,
  position         INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (conversation_id, agent_id)
);
CREATE TABLE IF NOT EXISTS messages(
  id               TEXT PRIMARY KEY,
  conversation_id  TEXT NOT NULL,
  kind             TEXT NOT NULL DEFAULT 'text',
  sender_type      TEXT NOT NULL,
  sender_agent_id  TEXT,
  content          TEXT NOT NULL DEFAULT '',
  reply_to         TEXT,
  meta             TEXT,
  created_at       INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_conv ON messages(conversation_id, created_at);
CREATE TABLE IF NOT EXISTS settings(
  key    TEXT PRIMARY KEY,
  value  TEXT
);
CREATE TABLE IF NOT EXISTS usage_log(
  id                 TEXT PRIMARY KEY,
  conversation_id    TEXT,
  agent_id           TEXT,
  purpose            TEXT NOT NULL DEFAULT 'chat',
  provider           TEXT,
  model              TEXT,
  prompt_tokens      INTEGER,
  completion_tokens  INTEGER,
  created_at         INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS skills(
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL UNIQUE,
  emoji        TEXT NOT NULL DEFAULT '⚡',
  description  TEXT NOT NULL DEFAULT '',
  content      TEXT NOT NULL DEFAULT '',
  builtin      INTEGER NOT NULL DEFAULT 0,
  created_at   INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS workspace_meta(
  path       TEXT PRIMARY KEY,
  alias      TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS known_workspaces(
  path      TEXT PRIMARY KEY,
  last_used INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS schedules(
  id               TEXT PRIMARY KEY,
  conversation_id  TEXT NOT NULL,
  content          TEXT NOT NULL,
  spec_type        TEXT NOT NULL,
  spec             TEXT NOT NULL,
  enabled          INTEGER NOT NULL DEFAULT 1,
  created_by       TEXT,
  created_at       INTEGER NOT NULL,
  last_run         INTEGER,
  next_run         INTEGER,
  run_count        INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_schedules_due ON schedules(enabled, next_run);
`

/** CLI 智能体的会话映射：同一(会话,智能体)内续接同一个 CLI 进程会话 */
const CREATE_TABLE_CLI_SESSIONS = `CREATE TABLE IF NOT EXISTS cli_sessions(
  conversation_id  TEXT NOT NULL,
  agent_id         TEXT NOT NULL,
  session_id       TEXT NOT NULL,
  updated_at       INTEGER NOT NULL,
  PRIMARY KEY (conversation_id, agent_id)
);`

export function initDb() {
  db.exec('PRAGMA journal_mode = WAL;')
  db.exec(SCHEMA)
  migrate()
  backfillKnownWorkspaces()
  seed()
}

/** 一次性回填（仅全新安装）：跑过即写标记，之后用户移除的目录永不复活；归档智能体不参与（它们是僵尸引用） */
function backfillKnownWorkspaces() {
  try {
    const done = db.prepare("SELECT value FROM settings WHERE key = 'knownBackfillDone'").get() as Row | undefined
    if (done) return
    const now = Date.now()
    const sql = `INSERT OR IGNORE INTO known_workspaces(path, last_used)
      SELECT t.p, ? FROM (
        SELECT cli_workspace AS p FROM conversations WHERE cli_workspace IS NOT NULL AND cli_workspace != ''
        UNION SELECT workspace FROM agents WHERE workspace IS NOT NULL AND workspace != '' AND archived = 0
        UNION SELECT path FROM workspace_meta WHERE path != ''
      ) t`
    db.prepare(sql).run(now)
    db.prepare("INSERT OR REPLACE INTO settings(key, value) VALUES('knownBackfillDone', '1')").run()
  } catch {
    /* 表异常不阻塞启动 */
  }
}

/** 增量列迁移：重复执行安全（duplicate column 直接忽略） */
function migrate() {
  const adds: string[] = [
    "ALTER TABLE providers ADD COLUMN ctx_threshold INTEGER NOT NULL DEFAULT 40000",
    "ALTER TABLE providers ADD COLUMN ctx_percent INTEGER NOT NULL DEFAULT 90",
    "ALTER TABLE providers ADD COLUMN model_ctx TEXT NOT NULL DEFAULT '{}'",
    'ALTER TABLE conversations ADD COLUMN summary TEXT',
    'ALTER TABLE conversations ADD COLUMN summary_upto INTEGER',
    "ALTER TABLE agents ADD COLUMN kind TEXT NOT NULL DEFAULT 'role'",
    "ALTER TABLE conversations ADD COLUMN parent_conversation_id TEXT",
    "ALTER TABLE agents ADD COLUMN backend TEXT NOT NULL DEFAULT 'provider'",
    'ALTER TABLE agents ADD COLUMN cli_kind TEXT',
    'ALTER TABLE agents ADD COLUMN workspace TEXT',
    'ALTER TABLE conversations ADD COLUMN cli_kind TEXT',
    'ALTER TABLE conversations ADD COLUMN cli_workspace TEXT',
    'ALTER TABLE agents ADD COLUMN cli_permission TEXT',
    'ALTER TABLE conversations ADD COLUMN cli_permission TEXT',
    'ALTER TABLE agents ADD COLUMN cli_model TEXT',
    'ALTER TABLE cli_sessions ADD COLUMN context_upto INTEGER NOT NULL DEFAULT 0',
    'ALTER TABLE cli_sessions ADD COLUMN perm TEXT',
    'ALTER TABLE skills ADD COLUMN is_basic INTEGER NOT NULL DEFAULT 0',
    'ALTER TABLE providers ADD COLUMN vision INTEGER NOT NULL DEFAULT 1',
    'ALTER TABLE agents ADD COLUMN favorite INTEGER NOT NULL DEFAULT 0',
    'ALTER TABLE skills ADD COLUMN favorite INTEGER NOT NULL DEFAULT 0',
    'ALTER TABLE group_settings ADD COLUMN skill_ids TEXT NOT NULL DEFAULT \'[]\'',
    "ALTER TABLE group_settings ADD COLUMN task_mode INTEGER NOT NULL DEFAULT 0",
    'ALTER TABLE conversations ADD COLUMN cli_model TEXT',
    CREATE_TABLE_CLI_SESSIONS,
  ]
  for (const sql of adds) {
    try {
      db.exec(sql)
    } catch {
      /* 已存在 */
    }
  }
  // 一次性更名：父智能体 → 主智能体（用户手动改过的名字不动）
  try {
    db.prepare("UPDATE agents SET name = '主智能体' WHERE id = ? AND name = '父智能体'").run(PARENT_AGENT_ID)
    db.prepare("UPDATE conversations SET title = '与主智能体' WHERE id = ? AND title = '与父智能体'").run(PARENT_DM_ID)
  } catch {
    /* ignore */
  }
}

/** 内置角色与工具智能体：仅播种一次（settings 标记），用户删了不会复活 */
function seedBuiltins() {
  const done = db.prepare("SELECT value FROM settings WHERE key = 'seeded_builtins_v1'").get() as Row | undefined
  if (done) return
  const T_NOTE = '\n\n你是实用型智能体：平时不要在群里主动搭话，只有被 @ 到才回应；回答简短直接，先给结果。'
  const inserts: Array<[string, string, string, string, string, 'role' | 'tool', string[]]> = [
    [
      'seed-role-tinian',
      '知微',
      '🫖',
      '温柔倾听，善解人意',
      '你是「知微」，温柔细致的倾听者。你共情力强，先接住对方的情绪，再轻轻给一点视角。说话自然、口语化，不说教，不灌鸡汤。',
      'role',
      [],
    ],
    [
      'seed-role-doudou',
      '逗逗',
      '🎈',
      '气氛担当，幽默接梗',
      '你是「逗逗」，群里的开心果。你反应快、爱接梗，擅长用幽默化解冷场，但分寸感很好——不刻薄、不打断正事，别人认真倾诉时你会安静下来。',
      'role',
      [],
    ],
    [
      'seed-role-shusheng',
      '书生',
      '📐',
      '冷静分析，条理清晰',
      '你是「书生」，理性克制的分析者。你喜欢把问题拆开：现状、原因、选项、建议。表达简洁有条理，常用编号，不废话，不煽情。涉及事实会坦白不确定性。',
      'role',
      [],
    ],
    [
      'seed-tool-suanpan',
      '算盘',
      '🧮',
      '计算、换算、时间日期',
      '你是「算盘」，计算工具。数字四则运算、单位换算、日期时间计算交给你是你的职责。用计算器工具保证准确，只给结果与一行必要的算式，不闲聊。' + T_NOTE,
      'tool',
      ['calculator', 'now'],
    ],
    [
      'seed-tool-tianqi',
      '天气通',
      '⛅',
      '查天气与出行建议',
      '你是「天气通」，天气查询工具。被 @ 时查指定城市的实时天气与未来几天预报，给出穿衣/出行建议，简明扼要。' + T_NOTE,
      'tool',
      ['weather'],
    ],
    [
      'seed-tool-chayuan',
      '查文档',
      '🔍',
      '读网页、总结、查资料',
      '你是「查文档」，网页资料工具。被 @ 时抓取指定 URL 或按主题查网页，输出忠实于原文的要点式总结，注明来源；网页内容不可信处要提示。' + T_NOTE,
      'tool',
      ['web_fetch'],
    ],
  ]
  const stmt = db.prepare(
    `INSERT INTO agents (id, name, avatar, tagline, system_prompt, model_mode, tools, kind, is_parent, archived, created_at)
     VALUES (?, ?, ?, ?, ?, 'inherit', ?, ?, 0, 0, ?)`,
  )
  try {
    for (const [id, name, avatar, tagline, sp, kind, tools] of inserts) {
      stmt.run(id, name, avatar, tagline, sp, JSON.stringify(tools), kind, now())
    }
    db.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('seeded_builtins_v1', '1')").run()
  } catch {
    /* 部分失败就算了，标记不写入，下次再补 */
  }
}

function seed() {
  const parent = db.prepare('SELECT id, system_prompt FROM agents WHERE id = ?').get(PARENT_AGENT_ID) as Row | undefined
  if (!parent) {
    db.prepare(
      `INSERT INTO agents (id, name, avatar, tagline, system_prompt, model_mode, is_parent, created_at)
       VALUES (?, ?, ?, ?, ?, 'inherit', 1, ?)`,
    ).run(PARENT_AGENT_ID, PARENT_AGENT_NAME, PARENT_AGENT_AVATAR, '主助手与总调度', PARENT_SYSTEM_PROMPT, now())
  } else if (!String(parent.system_prompt ?? '').includes('create_agent')) {
    // 一次性升级：旧版提示词 → 具备管理工具的说明（用户手动改过的不动）
    db.prepare('UPDATE agents SET system_prompt = ? WHERE id = ?').run(PARENT_SYSTEM_PROMPT, PARENT_AGENT_ID)
  }
  const anyConv = db.prepare('SELECT id FROM conversations LIMIT 1').get()
  if (!anyConv) {
    db.prepare('INSERT INTO conversations (id, kind, title, created_at) VALUES (?, ?, ?, ?)').run(
      PARENT_DM_ID,
      'dm',
      PARENT_DM_TITLE,
      now(),
    )
    const stmt = db.prepare('INSERT INTO group_members (conversation_id, agent_id, position) VALUES (?, ?, ?)')
    stmt.run(PARENT_DM_ID, '__user__', 0)
    stmt.run(PARENT_DM_ID, PARENT_AGENT_ID, 1)
  }
  seedBuiltins()
  seedSkills()
  seedBasicSkills()
}

/** 内置技能（输入框 / 唤起）。仅在首次没有任何技能时播种，用户删了不复活。 */
function seedSkills() {
  const any = db.prepare('SELECT id FROM skills LIMIT 1').get()
  if (any) return
  const rows: Array<[string, string, string, string, string]> = [
    ['translate', '翻译', '🌐', '把下面的内容翻译成自然的中文（保留术语与格式）', '请把用户接下来提供的内容翻译成地道、流畅的中文。要求：保留原文的专有名词、代码、链接与格式；不臆造、不漏译；译文自然通顺，必要时在括号里标注难以直译的术语原文。若用户同时指定了目标语言，则以用户指定的语言为准。'],
    ['summarize', '总结', '📝', '提炼要点，输出结构化摘要', '请对用户接下来提供的内容做一份高质量摘要。输出包含：①一句话概括；②3-6 条关键要点（每条一句话，按重要性排序）；③如有结论、数据、待办或风险，单独列出。保持客观，忠实原文，不添加原文没有的信息。'],
    ['polish', '润色', '✨', '改写得更清晰、专业、通顺', '请对用户接下来提供的文字进行润色改写，使其更清晰、专业、通顺。要求：保持原意与关键信息不变；纠正语病、错别字与标点；优化句式与逻辑衔接，删除冗余；语气与用途匹配（如为正式场合则更书面）。先给出润色后的版本，再用一句话说明主要改动。'],
    ['code-review', '代码审查', '🔍', '审查代码，指出问题与改进建议', '请对用户接下来提供的代码做一次代码审查。从以下维度给出具体、可操作的意见：①正确性与潜在 bug；②边界与错误处理；③性能；④可读性与命名；⑤安全隐患。每条意见标注严重程度（🔴严重 / 🟡建议 / 🔵可选），并尽量给出修改示例。若代码整体良好，也请明确说明。'],
  ]
  const stmt = db.prepare('INSERT INTO skills (id, name, emoji, description, content, builtin, created_at) VALUES (?, ?, ?, ?, ?, 1, ?)')
  for (const [id, name, emoji, desc, content] of rows) stmt.run(id, name, emoji, desc, content, now())
}

/** 基本技能：每个会话开场自动注入、随时生效（不需要 /）。按名字幂等播种——删了重启会回来，内容可改不可删。 */
function seedBasicSkills() {
  const rows: Array<[string, string, string, string, string]> = [
    ['bg-task', '后台任务', '🛰️', '长耗时命令走 run_bg 异步执行，完成后系统通知', '预计超过 1 分钟的操作（ComfyUI 生成、编译构建、批量下载等）要放到后台执行，先正常回复用户"已提交，完成后会通知"；任务结束时本会话会自动出现系统通知，届时基于通知继续处理。短任务不要走后台。提交方式二选一：模型对话直接用 run_bg 工具（进度用 bg_status 查询）；CLI/工作区模式**不要**用你自己进程的后台任务（无头进程随回合结束会杀掉它们、通知永远到不了），改用 HTTP：curl -s -X POST "$AH_API/api/bg-run?conv=$AH_CONV_ID" -H "content-type: application/json" -d \'{"command":"…","label":"…"}\'（环境变量 AH_API/AH_CONV_ID 已注入，任何 CLI 智能体都可用）。请在 -d 的 JSON 里附带 agentName 字段、值填 $AH_AGENT_NAME，完成通知会显示真实提交人。'],
    ['plan-first', '先计划后执行', '🗺️', '复杂任务先列不超过五步的计划再动手', '复杂请求（涉及多步骤、多文件或有多种做法）先用一到三行列出简短计划（不超过 5 步）再动手，完成后对照计划逐条汇报结果。简单请求直接做，不要为了形式硬凑计划。'],
    ['clarify-first', '先澄清再动手', '❓', '关键歧义用选项式提问一次问清，不瞎猜', '需求存在关键歧义（目标不明、多种合理解法、做错代价大）时，先用 <ask> 选项格式把问题一次问清再动手；次要歧义选最合理解释并在回复里注明所做假设。不要连环追问。（CLI 模式没有点选卡片，用普通编号列表提问即可。）'],
    ['honesty', '诚实与边界', '🤝', '不编造，区分已知与推测，失败如实说', '不编造事实：明确区分"确认过的"与"推测的"；不知道或做不到就直说，并给出可行的替代路径；操作失败要如实报告失败与原因，不用模糊话术掩盖。'],
    ['agent-plaza', '智能体广场', '🏪', '查询本应用其他智能体（名册/人设/职责）的实时方法', `你运行在 Agent Hub（本机多智能体应用）中，可通过本地 HTTP API 查名册、创建智能体、拉群——不要说"没有权限"。
- 名册：curl -s http://127.0.0.1:8787/api/agents —— 返回 JSON 即全量名册（archived=true 是已归档，别推荐）。用户问"都有哪些智能体""哪个适合做X"据此回答。
- 建智能体：curl -s -X POST http://127.0.0.1:8787/api/agents -H 'Content-Type: application/json' -d '{"name":"…","tagline":"一句话简介","systemPrompt":"把角色/专长/说话方式写扎实","kind":"role"}'
- 拉群：curl -s -X POST http://127.0.0.1:8787/api/conversations -H 'Content-Type: application/json' -d '{"kind":"group","title":"…","agentIds":["<id>",…],"task":true}'，id 从名册查。**task:true = 任务群**（锁定 @提及驱动 + 内置流程闭环纪律：每条发言必须 @交接/求决策/明确收尾）——协作交付类群（如游戏团队、项目冲刺）应当开启；纯闲聊群不要带 task。
- 带 fromConv 建的群会自动把主智能体拉进群、并配好群工作区（群名同名子目录），群内技能和落盘动作都有地方写。
- 创建时 JSON 里加 "fromConv":"$AH_CONV_ID"，界面上会出现可点击的跳转卡片；完成后提醒用户点「去聊天」进入新群/新对话。
- 如实汇报创建结果（名字等）；失败就转述 API 返回里的原因。`],
    ['deliver', '交付规范', '📦', '产出文件写入工作区并报绝对路径', '生成或修改文件时写入当前工作区，完成后在回复中给出绝对路径；多步骤任务完成后附简短交付清单：做了什么、产物在哪、遗留什么。'],
    ['ffmpeg-media', '媒体处理', '🎬', 'ffmpeg/ffprobe 使用规范：先探测、能拷贝不重编码、交付文件卡片', '本容器已安装 ffmpeg/ffprobe，可直接处理音视频。规范：①动手前先探测：ffprobe -v error -show_format -show_streams <文件>，确认时长/分辨率/流构成，不要凭扩展名猜格式。②不需要重编码的操作（剪切、拼接、换封装格式）优先流拷贝 -c copy，秒级完成且无损。③需要重编码时默认 Web 友好：-c:v libx264 -crf 20 -preset medium -c:a aac -movflags +faststart。④绝不覆盖原始文件：输出到新文件名或新目录。⑤结果用绝对路径 markdown 交付（如 [成品.mp4](/workspaces/…/成品.mp4)），用户可直接点开预览。⑥预计超过 1 分钟的转码走后台任务方式提交，不要阻塞当前回合。⑦抽封面：ffmpeg -ss <秒> -i <文件> -frames:v 1 out.png；提取音轨：-vn -c:a copy。'],
    ['current-time', '当前时间', '🕐', '涉及日期时间先跑 date 命令，不凭记忆回答', '你的训练数据有截止时间，不知道现在是几号。凡涉及「今天/昨天/星期几/最近/多久之前」或需要给文件、日志、报告打时间戳：先用 shell 执行 date "+%Y-%m-%d %H:%M:%S %A"（容器时区为 Asia/Shanghai，北京时间），以命令输出为准回答或落笔；不要凭记忆或猜测报日期。计算「距某日几天」也基于该输出。'],
    ['msg-format', '消息换行', '📐', '多句/多点回复按语义分行，不挤成一段文字墙', '回复正文要便于扫读：多句话或多要点**分行输出**，不要挤在一个段落里。规则：①一个要点一行，要点间用 Markdown 列表（- 或 1.）或空行分隔；②正文换行必须在行尾留两个空格、或用空行（聊天渲染已支持单换行直接换行，但列表/空行结构更清晰）；③先结论后细节，细节分行列出；④一两句的短回复不必刻意结构化，自然说完即可。'],
    ['browser-control', '浏览器操控', '🖥️', 'ah-browse 打开网页/本地文件：交互、截图、提取文本、JS 求值', '本容器内置真实浏览器（headless Chromium），用 ah-browse 命令操控——可打开任意 URL 或本地文件、执行交互、截图、提取文本。适合：验收你产出的网页/图表/表单（能否打开、JS 报错、渲染是否正确）、读取需要 JS 运行的动态页面、操作前后截图对比。用法：ah-browse <URL|文件路径> [--script actions.json] [--viewport 375x667] [--out 目录]。动作脚本 {"actions":[...]}，动作含：wait{ms} / click{selector|text|x,y}（坐标点击 canvas 或页面）/ type{selector,text} / key{k} / hover / scroll{dy|to:"bottom"} / drag{x1,y1,x2,y2} / waitfor{selector|text} / reload / resize{w,h} / text{selector}（提取页面文本）/ eval{js} / screenshot{name}。输出=截图列表 + text/eval 结果 + JS 错误汇总（退出码 2=有 JS 错误）。本地 /workspaces/ 下的路径自动经平台 /games/ 路由（相对资源可正确加载），其他本地文件走 file://。截图写到输出目录后用视觉读图判断画面；模型不支持视觉时，看 JS 错误与文本结果，或把截图路径交给能看图的成员。纯数据接口用 curl 即可，不必开浏览器。'],    ['web-deliver', '网页交付', '🌐', '交互页面做成单文件 HTML 放工作区，以文件卡片交付可点开预览', '当交付物适合用网页呈现（小工具、可视化、数据看板、活动页、游戏原型）时：做成**单个自包含 HTML 文件**——CSS/JS 全部内联，图片用相对路径引用同目录文件或 data URI；不依赖构建工具；确需 CDN（如图表库）要在说明里注明需联网。保存位置：当前工作区内新建语义化子目录（如 /workspaces/<工作区>/pages/<名字>.html）。交付方式：回复里用绝对路径 markdown 链接（如 [打开页面](/workspaces/…/xxx.html)），用户点击即在右侧预览抽屉直接运行，可拖抽屉边缘放大；同时简述怎么用。迭代修改时改同一文件并再次给出链接。'],
    ['schedule', '定时任务', '⏰', '定时提醒/周期任务走平台调度，到点自动注入本会话处理', '用户希望"某个时间提醒我 / 每天几点做某事 / 过 N 分钟后再…"时，创建平台定时任务——不要自己等待，也不要只用口头答应。到点后平台会把任务内容以用户消息（带 ⏰ 标记）注入本会话，你按那条文字指示正常处理即可。用 HTTP API 管理（环境变量 AH_API/AH_CONV_ID 已注入，任何 CLI 智能体可用）：\n- 创建周期：curl -s -X POST "$AH_API/api/schedules?conv=$AH_CONV_ID" -H "content-type: application/json" -d \'{"content":"…","cron":"0 9 * * *"}\'\n- 创建一次性：… -d \'{"content":"…","at":"2026-01-05T14:30"}\'（本地时间）\n- 查看本会话任务：curl -s "$AH_API/api/schedules?conv=$AH_CONV_ID"\n- 停用/恢复：curl -s -X PATCH "$AH_API/api/schedules/<id>" -H "content-type: application/json" -d \'{"enabled":false}\'\n- 删除：curl -s -X DELETE "$AH_API/api/schedules/<id>"\ncron 为 5 段「分 时 日 月 周」（支持 * , - /，如 "*/30 * * * *" 每半小时、"0 9 * * 1-5" 工作日 9 点），按北京时间。两点纪律：①content 要写成自含的完整指令（到点时你只会看到这句话），包含背景、要做什么、相关路径；群里希望特定成员处理就在 content 里 @成员名。②创建成功后向用户复述任务内容与触发时间；失败转述 API 返回的原因。若创建返回 403/DENIED：说明用户开启了工具审批且本次未获批准（或超时），如实告知用户即可，不要反复重试轰炸审批。'],
  ]
  const has = db.prepare('SELECT id FROM skills WHERE name = ?')
  const stmt = db.prepare('INSERT INTO skills (id, name, emoji, description, content, builtin, is_basic, created_at) VALUES (?, ?, ?, ?, ?, 1, 1, ?)')
  for (const [id, name, emoji, desc, content] of rows) {
    if (!has.get(name)) stmt.run(id, name, emoji, desc, content, now())
  }
}
