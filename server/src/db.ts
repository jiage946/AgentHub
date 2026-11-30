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
`

export function initDb() {
  db.exec('PRAGMA journal_mode = WAL;')
  db.exec(SCHEMA)
  migrate()
  seed()
}

/** 增量列迁移：重复执行安全（duplicate column 直接忽略） */
function migrate() {
  const adds: string[] = [
    "ALTER TABLE providers ADD COLUMN ctx_threshold INTEGER NOT NULL DEFAULT 40000",
    "ALTER TABLE providers ADD COLUMN ctx_percent INTEGER NOT NULL DEFAULT 90",
    "ALTER TABLE providers ADD COLUMN model_ctx TEXT NOT NULL DEFAULT '{}'",
    'ALTER TABLE conversations ADD COLUMN summary TEXT',
    'ALTER TABLE conversations ADD COLUMN summary_upto INTEGER',
  ]
  for (const sql of adds) {
    try {
      db.exec(sql)
    } catch {
      /* 已存在 */
    }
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
}
