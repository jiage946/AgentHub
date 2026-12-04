import { create } from 'zustand'
import { api } from './api.ts'
import { wsClient } from './ws.ts'
import { applyTheme, getThemePref, type ThemePref } from './theme.ts'
import type {
  AgentDto,
  AgentInput,
  BgTaskDto,
  ConversationDto,
  MessageDto,
  ProviderDto,
  SettingsDto,
  SkillDto,
  ToolInfoDto,
  WsServerEvent,
} from '../../shared/protocol.ts'

export interface UiMsg extends MessageDto {
  streaming?: boolean
  errorText?: string
}

interface Toast {
  id: number
  text: string
  kind: 'error' | 'info'
}

interface State {
  view: 'chat' | 'settings' | 'agents' | 'schedules'
  conversations: ConversationDto[]
  activeId: string | null
  messages: Record<string, UiMsg[]>
  generating: boolean
  /** 侧栏展开/收起（localStorage 记忆） */
  sidebarOpen: boolean
  toggleSidebar: () => void
  /** 各会话是否有进行中的生成（侧栏「正在对话」红点；WS 事件 + 清单接口双通道维护） */
  generatingConvs: Record<string, boolean>
  connected: boolean
  appVersion: string
  providers: ProviderDto[]
  settings: SettingsDto
  agents: AgentDto[]
  tools: ToolInfoDto[]
  skills: SkillDto[]
  toast: Toast | null
  lightboxUrl: string | null
  approvals: Record<string, { approvalId: string; conversationId: string; messageId: string; agentName: string; tool: string; argsBrief: string }>
  bgTasks: Record<string, BgTaskDto>
  wsAliases: Record<string, string>
  wsKnown: string[]
  themePref: ThemePref
  viewer: { url: string; name: string; path?: string } | null
  game: { dir: string; name: string } | null

  renameWorkspace: (path: string, alias: string) => Promise<void>
  openViewer: (url: string, name: string, path?: string) => void
  closeViewer: () => void
  openGame: (dir: string, name: string) => void
  closeGame: () => void
  refreshBgTasks: (conversationId: string) => Promise<void>
  dismissBgTask: (id: string) => void
  respondApproval: (approvalId: string, decision: 'allow' | 'always' | 'deny') => void
  setView: (v: 'chat' | 'settings' | 'agents' | 'schedules') => void
  init: () => Promise<void>
  refreshStatic: () => Promise<void>
  refreshRoster: () => Promise<void>
  openConv: (id: string) => Promise<void>
  newDm: (agentId?: string | null) => Promise<void>
  newDmInWorkspace: (path: string) => Promise<void>
  removeKnownWorkspace: (path: string) => Promise<void>
  setThemePref: (p: ThemePref) => void
  deleteConv: (id: string) => Promise<void>
  createAgent: (input: AgentInput) => Promise<AgentDto | null>
  toggleAgentFavorite: (a: AgentDto) => Promise<void>
  updateAgent: (id: string, patch: AgentInput) => Promise<boolean>
  deleteAgent: (id: string) => Promise<void>
  createGroup: (title: string, agentIds: string[], task?: boolean) => Promise<import('../../shared/protocol.ts').ConversationDto | null>
  inviteMember: (convId: string, agentId: string) => Promise<void>
  kickMember: (convId: string, agentId: string) => Promise<void>
  toggleSkillFavorite: (sk: SkillDto) => Promise<void>
  updateGroup: (convId: string, patch: { mode?: 'mention' | 'auto'; maxRounds?: number; title?: string; skillIds?: string[]; taskMode?: boolean }) => Promise<void>
  newSessionLike: (convId: string) => Promise<void>
  setCliMode: (
    convId: string,
    cliKind: import('../../shared/protocol.ts').CliBackendKind | null,
    workspace?: string | null,
    permission?: import('../../shared/protocol.ts').CliPermission | null,
    cliModel?: string | null,
  ) => Promise<boolean>
  send: (content: string) => void
  retry: () => void
  stop: () => void
  showToast: (text: string, kind?: Toast['kind']) => void
  openLightbox: (url: string) => void
  closeLightbox: () => void
  handleEvent: (ev: WsServerEvent) => void
}

const ACTIVE_KEY = 'ah.activeId'

type Msgs = Record<string, UiMsg[]>

function locateConv(messages: Msgs, messageId: string): string | null {
  for (const cid of Object.keys(messages)) {
    if (messages[cid]?.some((m) => m.id === messageId)) return cid
  }
  return null
}

function patchMessage(set: (fn: (st: State) => Partial<State>) => void, convId: string, messageId: string, fn: (m: UiMsg) => UiMsg) {
  set((st) => {
    const list = st.messages[convId]
    if (!list) return {}
    return { messages: { ...st.messages, [convId]: list.map((m) => (m.id === messageId ? fn(m) : m)) } }
  })
}

export const useStore = create<State>((set, get) => ({
  view: 'chat',
  conversations: [],
  activeId: localStorage.getItem(ACTIVE_KEY),
  messages: {},
  generating: false,
  generatingConvs: {},
  sidebarOpen: localStorage.getItem('ah.sidebar') !== '0',
  toggleSidebar: () => {
    const v = !get().sidebarOpen
    localStorage.setItem('ah.sidebar', v ? '1' : '0')
    set({ sidebarOpen: v })
  },
  connected: false,
  appVersion: '',
  providers: [],
  settings: { defaultProviderId: null, defaultModelId: null },
  agents: [],
  tools: [],
  skills: [],
  toast: null,
  lightboxUrl: null,
  approvals: {},
  bgTasks: {},
  wsAliases: {},
  wsKnown: [],
  themePref: getThemePref(),
  viewer: null,
  game: null,

  setView: (view) => set({ view }),

  init: async () => {
    wsClient.onEvent = (ev) => get().handleEvent(ev)
    wsClient.onStatus = (connected) => set({ connected })
    wsClient.connect()
    await get().refreshStatic()
    const { conversations } = get()
    const saved = localStorage.getItem(ACTIVE_KEY)
    const target = conversations.find((c) => c.id === saved) ? saved : conversations[0]?.id ?? null
    if (target) await get().openConv(target)
  },

  refreshStatic: async () => {
    try {
      const [conversations, providers, settings, agents, tools, skills, health, ws] = await Promise.all([
        api.conversations.list(),
        api.providers.list(),
        api.settings.get(),
        api.agents.list(),
        api.tools.list().catch(() => [] as ToolInfoDto[]),
        api.skills.list().catch(() => [] as SkillDto[]),
        api.health().catch(() => ({ version: '' } as Awaited<ReturnType<typeof api.health>>)),
        api.workspaceMeta().catch(() => ({ aliases: {}, known: [] as string[] })),
      ])
      const gen: Record<string, boolean> = {}
      for (const c of conversations) gen[c.id] = !!c.running
      set({ conversations, providers, settings, agents, tools, skills, appVersion: health.version || '', wsAliases: ws.aliases || {}, wsKnown: ws.known || [], generatingConvs: gen })
    } catch (e: any) {
      get().showToast(e?.message ?? '加载失败，请确认后端已启动', 'error')
    }
  },

  refreshRoster: async () => {
    try {
      const [conversations, agents] = await Promise.all([api.conversations.list(), api.agents.list()])
      set((st) => {
      const gen = { ...st.generatingConvs }
      for (const c of conversations) gen[c.id] = !!c.running
      return { conversations, agents, generatingConvs: gen }
    })
    } catch {
      /* 静默：清单刷新失败不打扰用户 */
    }
  },

  openConv: async (id) => {
    set({ activeId: id })
    localStorage.setItem(ACTIVE_KEY, id)
    void get().refreshBgTasks(id)
    try {
      const msgs = await api.conversations.messages(id)
      set((st) => {
        // 正在生成的会话：本地缓存比数据库快照新，切回来不能丢——同 id 保留内容更长的版本
        const prevById = new Map((st.messages[id] ?? []).map((m) => [m.id, m]))
        const merged = msgs.map((m) => {
          const old = prevById.get(m.id)
          return old && String(old.content ?? '').length > String(m.content ?? '').length ? old : m
        })
        return { messages: { ...st.messages, [id]: merged } }
      })
    } catch (e: any) {
      get().showToast(e?.message ?? '消息加载失败', 'error')
    }
  },

  newDm: async (agentId) => {
    try {
      const conv = await api.conversations.createDm(agentId ?? null)
      set((st) => ({ conversations: [...st.conversations, conv] }))
      await get().openConv(conv.id)
      set({ view: 'chat' })
    } catch (e: any) {
      get().showToast(e?.message ?? '新建对话失败', 'error')
    }
  },

  /** 在指定工作区直接开一个与主智能体的 CLI 对话（用于侧栏常驻目录的"再开新会话"） */
  newDmInWorkspace: async (path) => {
    try {
      const parent = get().agents.find((a) => a.isParent)
      const conv = await api.conversations.createDm(parent?.id ?? null)
      try {
        await api.conversations.setCliMode(conv.id, 'dsh', path, null)
      } catch {
        /* 失败也保留普通对话 */
      }
      await get().refreshStatic()
      await get().openConv(conv.id)
      set({ view: 'chat' })
    } catch (e: any) {
      get().showToast(e?.message ?? '新建对话失败', 'error')
    }
  },

  removeKnownWorkspace: async (path) => {
    try {
      await api.removeKnownWorkspace(path)
      set((st) => ({ wsKnown: st.wsKnown.filter((p) => p !== path) }))
    } catch (e: any) {
      get().showToast(e?.message ?? '移除失败', 'error')
    }
  },

  setThemePref: (p) => {
    localStorage.setItem('ah.theme', p)
    applyTheme(p)
    set({ themePref: p })
  },

  deleteConv: async (id) => {
    try {
      await api.conversations.del(id)
      const conversations = get().conversations.filter((c) => c.id !== id)
      set({ conversations })
      if (get().activeId === id) {
        const next = conversations[0]?.id ?? null
        if (next) {
          await get().openConv(next)
        } else {
          set({ activeId: null })
          localStorage.removeItem(ACTIVE_KEY)
        }
      }
    } catch (e: any) {
      get().showToast(e?.message ?? '删除失败', 'error')
    }
  },

  createAgent: async (input) => {
    try {
      const agent = await api.agents.create(input)
      await get().refreshStatic()
      return agent
    } catch (e: any) {
      get().showToast(e?.message ?? '创建失败', 'error')
      return null
    }
  },

  toggleAgentFavorite: async (a) => {
    try {
      await api.agents.fav(a.id, !a.favorite)
      await get().refreshStatic()
    } catch (e: any) {
      get().showToast(e?.message ?? '操作失败', 'error')
    }
  },

  updateAgent: async (id, patch) => {
    try {
      await api.agents.update(id, patch)
      await get().refreshStatic()
      return true
    } catch (e: any) {
      get().showToast(e?.message ?? '保存失败', 'error')
      return false
    }
  },

  deleteAgent: async (id) => {
    try {
      await api.agents.archive(id)
      await get().refreshStatic()
      get().showToast('已删除', 'info')
    } catch (e: any) {
      get().showToast(e?.message ?? '删除失败', 'error')
    }
  },

  createGroup: async (title, agentIds, task = false) => {
    try {
      const conv = await api.conversations.createGroup(title, agentIds, task)
      set((st) => ({ conversations: [...st.conversations, conv] }))
      await get().openConv(conv.id)
      set({ view: 'chat' })
      return conv
    } catch (e: any) {
      get().showToast(e?.message ?? '建群失败', 'error')
      return null
    }
  },

  inviteMember: async (convId, agentId) => {
    try {
      const conv = await api.conversations.addMember(convId, agentId)
      set((st) => ({ conversations: st.conversations.map((c) => (c.id === conv.id ? conv : c)) }))
    } catch (e: any) {
      get().showToast(e?.message ?? '邀请失败', 'error')
    }
  },

  kickMember: async (convId, agentId) => {
    try {
      const conv = await api.conversations.removeMember(convId, agentId)
      set((st) => ({ conversations: st.conversations.map((c) => (c.id === conv.id ? conv : c)) }))
    } catch (e: any) {
      get().showToast(e?.message ?? '移除失败', 'error')
    }
  },

  toggleSkillFavorite: async (sk) => {
    try {
      await api.skills.fav(sk.id, !sk.favorite)
      await get().refreshStatic()
    } catch (e: any) {
      get().showToast(e?.message ?? '操作失败', 'error')
    }
  },

  updateGroup: async (convId, patch) => {
    try {
      const conv = await api.conversations.update(convId, patch)
      set((st) => ({ conversations: st.conversations.map((c) => (c.id === conv.id ? conv : c)) }))
    } catch (e: any) {
      get().showToast(e?.message ?? '设置已还原（保存失败）', 'error')
    }
  },

  newSessionLike: async (convId) => {
    const src = get().conversations.find((c) => c.id === convId)
    if (!src) return
    try {
      const memberIds = (src.members ?? []).map((m) => m.agentId).filter((id) => id && id !== '__user__')
      const nc =
        src.kind === 'group'
          ? await api.conversations.createGroup(src.title ?? '', memberIds)
          : await api.conversations.createDm(memberIds[0] ?? null)
      set((st) => ({ conversations: [...st.conversations, nc] }))
      // 复制工作区模式（成员不变、配置不变，模式重新可选）
      if (src.cliKind) await api.conversations.setCliMode(nc.id, src.cliKind, src.cliWorkspace, src.cliPermission, src.cliModel)
      await get().openConv(nc.id)
      set({ view: 'chat' })
      await get().refreshStatic()
    } catch (e: any) {
      get().showToast(e?.message ?? '开新会话失败', 'error')
    }
  },

  setCliMode: async (convId, cliKind, workspace, permission, cliModel) => {
    try {
      const conv = await api.conversations.setCliMode(convId, cliKind, workspace, permission, cliModel)
      set((st) => ({ conversations: st.conversations.map((c) => (c.id === conv.id ? conv : c)) }))
      return true
    } catch (e: any) {
      get().showToast(e?.message ?? '运行模式切换失败', 'error')
      return false
    }
  },

  send: (content) => {
    const { activeId } = get()
    if (!activeId || !content.trim()) return
    set({ generating: true })
    wsClient.send({ type: 'chat.send', conversationId: activeId, content })
  },

  retry: () => {
    const { activeId } = get()
    if (!activeId) return
    set({ generating: true })
    wsClient.send({ type: 'chat.retry', conversationId: activeId })
  },

  stop: () => {
    const { activeId } = get()
    if (!activeId) return
    wsClient.send({ type: 'chat.stop', conversationId: activeId })
  },

  openLightbox: (url) => set({ lightboxUrl: url }),
  closeLightbox: () => set({ lightboxUrl: null }),

  renameWorkspace: async (path, alias) => {
    try {
      const r = await api.setWorkspaceAlias(path, alias)
      set((st) => {
        const next = { ...st.wsAliases }
        if (r.alias) next[path] = r.alias
        else delete next[path]
        return { wsAliases: next }
      })
      get().showToast(alias ? '已重命名' : '已恢复显示目录名', 'info')
    } catch (e: any) {
      get().showToast(e?.message ?? '操作失败', 'error')
    }
  },

  openViewer: (url, name, path) => set({ viewer: { url, name, path } }),
  closeViewer: () => set({ viewer: null }),
  openGame: (dir, name) => set({ game: { dir, name } }),
  closeGame: () => set({ game: null }),

  refreshBgTasks: async (conversationId) => {
    try {
      const list = await api.bgTasks(conversationId)
      set((st) => {
        const next: Record<string, BgTaskDto> = {}
        for (const t of Object.values(st.bgTasks)) if (t.conversationId !== conversationId) next[t.id] = t
        for (const t of list) next[t.id] = t
        return { bgTasks: next }
      })
    } catch {
      /* 静默 */
    }
  },

  dismissBgTask: (id) =>
    set((st) => {
      const next = { ...st.bgTasks }
      delete next[id]
      return { bgTasks: next }
    }),

  respondApproval: (approvalId, decision) => {
    wsClient.send({ type: 'approval.respond', approvalId, decision })
    set((st) => {
      const next = { ...st.approvals }
      delete next[approvalId]
      return { approvals: next }
    })
  },

  showToast: (text, kind = 'info') => {
    const id = Date.now()
    set({ toast: { id, text, kind } })
    window.setTimeout(() => {
      if (get().toast?.id === id) set({ toast: null })
    }, 5000)
  },

  handleEvent: (ev) => {
    switch (ev.type) {
      case 'message.new': {
        const m = ev.message as UiMsg
        if (m.senderType === 'agent') set((st) => ({ generatingConvs: { ...st.generatingConvs, [m.conversationId]: true } }))
        set((st) => {
          const list = st.messages[m.conversationId]
          if (!list || list.some((x) => x.id === m.id)) return {}
          return { messages: { ...st.messages, [m.conversationId]: [...list, m] } }
        })
        break
      }
      case 'message.started': {
        set((st) => {
          const list = st.messages[ev.conversationId]
          const placeholder: UiMsg = {
            id: ev.messageId,
            conversationId: ev.conversationId,
            kind: 'text',
            senderType: 'agent',
            senderAgentId: ev.senderAgentId,
            content: '',
            meta: null,
            createdAt: Date.now(),
            agentName: ev.senderName,
            agentAvatar: ev.senderAvatar,
            streaming: true,
          }
          const base = list ?? []
          if (base.some((x) => x.id === ev.messageId)) return { generating: true }
          return {
            generating: true,
            messages: { ...st.messages, [ev.conversationId]: [...base, placeholder] },
          }
        })
        break
      }
      case 'message.delta': {
        const convId = locateConv(get().messages, ev.messageId)
        if (convId) patchMessage(set, convId, ev.messageId, (m) => ({ ...m, content: m.content + ev.text }))
        break
      }
      case 'message.completed': {
        const convId = locateConv(get().messages, ev.messageId)
        if (convId)
          patchMessage(set, convId, ev.messageId, (m) => ({ ...m, content: ev.content, meta: ev.meta, streaming: false }))
        set({ generating: false })
        break
      }
      case 'message.error': {
        const convId = locateConv(get().messages, ev.messageId)
        if (convId)
          patchMessage(set, convId, ev.messageId, (m) => ({ ...m, streaming: false, errorText: ev.error }))
        set({ generating: false })
        break
      }
      case 'message.deleted': {
        set((st) => {
          const list = st.messages[ev.conversationId]
          if (!list) return {}
          return { messages: { ...st.messages, [ev.conversationId]: list.filter((m) => m.id !== ev.messageId) } }
        })
        break
      }
      case 'bg.update': {
        const prev = get().bgTasks[ev.task.id]
        set((st) => ({ bgTasks: { ...st.bgTasks, [ev.task.id]: ev.task } }))
        if (!prev && ev.task.state === 'running') break
        if (prev?.state === 'running' && ev.task.state !== 'running') {
          const secs = Math.round(((ev.task.endedAt ?? Date.now()) - ev.task.startedAt) / 1000)
          get().showToast(
            ev.task.state === 'done' ? `✅ 后台任务「${ev.task.label}」完成（${secs}s）` : ev.task.state === 'killed' ? `⏰ 后台任务「${ev.task.label}」超时终止` : `❌ 后台任务「${ev.task.label}」失败（exit ${ev.task.exitCode}）`,
            ev.task.state === 'done' ? 'info' : 'error',
          )
        }
        break
      }
      case 'approval.request': {
        set((st) => ({
          approvals: {
            ...st.approvals,
            [ev.approvalId]: {
              approvalId: ev.approvalId,
              conversationId: ev.conversationId,
              messageId: ev.messageId,
              agentName: ev.agentName,
              tool: ev.tool,
              argsBrief: ev.argsBrief,
            },
          },
        }))
        break
      }
      case 'approval.resolved': {
        set((st) => {
          if (!st.approvals[ev.approvalId]) return {}
          const next = { ...st.approvals }
          delete next[ev.approvalId]
          return { approvals: next }
        })
        if (ev.timedOut) get().showToast('工具审批超时，已自动拒绝', 'info')
        break
      }
      case 'task.progress': {
        const convId = locateConv(get().messages, ev.messageId)
        if (convId)
          patchMessage(set, convId, ev.messageId, (m) => {
            const meta = { ...(m.meta ?? {}) }
            const list = [...(meta.toolCalls ?? [])]
            if (ev.state === 'running') {
              list.push({ tool: ev.tool, state: 'running', argsBrief: ev.brief })
            } else {
              for (let i = list.length - 1; i >= 0; i--) {
                if (list[i].tool === ev.tool && list[i].state === 'running') {
                  list[i] = { ...list[i], state: ev.state }
                  break
                }
              }
            }
            meta.toolCalls = list
            return { ...m, meta }
          })
        break
      }
      case 'message.thinking': {
        const convId = locateConv(get().messages, ev.messageId)
        if (convId)
          patchMessage(set, convId, ev.messageId, (m) => {
            const meta = { ...(m.meta ?? {}) }
            meta.thinking = ((meta.thinking as string) ?? '') + (meta.thinking ? '\n' : '') + ev.text
            return { ...m, meta }
          })
        break
      }
      case 'chat.stopped': {
        set({ generating: false, generatingConvs: { ...get().generatingConvs, [ev.conversationId]: false } })
        break
      }
      case 'chat.idle': {
        // 服务端本轮已结束（含无人接话/调度失败等静默路径），按钮必须复位
        set({ generating: false, generatingConvs: { ...get().generatingConvs, [ev.conversationId]: false } })
        break
      }
      case 'roster.changed': {
        // 主智能体经管理工具/技能创建或删除了群、智能体、会话：刷新侧栏清单（不动当前消息）
        void get().refreshRoster()
        break
      }
      case 'error': {
        set({ generating: false })
        if (ev.code === 'MODEL_NOT_CONFIGURED') {
          get().showToast('尚未配置模型：请到「设置」添加提供商并选择默认模型', 'error')
        } else {
          get().showToast(ev.message, 'error')
        }
        break
      }
    }
  },
}))
