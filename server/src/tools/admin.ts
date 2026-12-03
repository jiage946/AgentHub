/**
 * 管理类工具：只注入给父智能体。让"用一句话创建子智能体 / 拉群"成为可能（设计 §3.1）。
 * 这些工具需要执行上下文（当前会话、调用者），所以与 registry 里的普通工具分开实现。
 */
import * as store from '../store.ts'
import type { AgentRaw } from '../store.ts'
import { TOOL_REGISTRY } from './registry.ts'
import { badRequest } from '../utils.ts'
import { pushSystemMessage } from '../hub.ts'

export interface AdminCtx {
  conversationId: string
  callerName: string
  /** 创建成功时回传实体（前端渲染"去聊天"按钮用） */
  onCreated?: (c: { kind: 'conversation' | 'agent'; id: string; name: string }) => void
}

export const ADMIN_NAMES = new Set(['create_agent', 'update_agent', 'archive_agent', 'list_agents', 'create_group', 'invite_to_group'])

export function adminToolSpecs(): unknown[] {
  return [
    {
      type: 'function',
      function: {
        name: 'create_agent',
        description: '创建一个新的子智能体。用户说"帮我建一个会××的智能体"时使用。创建成功后告诉用户可以在左侧与该智能体单聊，或拉它入群。',
        parameters: {
          type: 'object',
          properties: {
            name: { type: 'string', description: '智能体名字（简短）' },
            avatar: { type: 'string', description: '一个 emoji 作头像，如 🕷️' },
            tagline: { type: 'string', description: '一句话简介（群成员名单会展示）' },
            system_prompt: { type: 'string', description: '完整的系统设定：这个角色是谁、擅长什么、怎么说话、边界' },
            tools: { type: 'array', items: { type: 'string', enum: Object.keys(TOOL_REGISTRY) }, description: '授权的能力工具，可不填' },
            kind: { type: 'string', enum: ['role', 'tool'], description: 'role=角色（群自动接话可自由搭话，默认）；tool=工具（只在被 @ 时回应，不主动接话）。给查资料/计算/天气这类实用型选 tool' },
          },
          required: ['name', 'system_prompt'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'update_agent',
        description: '修改已有智能体的设定（名字/头像/简介/系统设定/工具）。',
        parameters: {
          type: 'object',
          properties: {
            target: { type: 'string', description: '目标智能体的 id 或名字' },
            name: { type: 'string' },
            avatar: { type: 'string' },
            tagline: { type: 'string' },
            system_prompt: { type: 'string' },
            tools: { type: 'array', items: { type: 'string', enum: Object.keys(TOOL_REGISTRY) } },
          },
          required: ['target'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'archive_agent',
        description: '归档（软删除）一个智能体。历史消息保留。主智能体不可归档。',
        parameters: {
          type: 'object',
          properties: { target: { type: 'string', description: '目标智能体的 id 或名字' } },
          required: ['target'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'list_agents',
        description: '列出当前所有未归档的智能体（含 id、名字、简介、工具）。',
        parameters: { type: 'object', properties: {} },
      },
    },
    {
      type: 'function',
      function: {
        name: 'create_group',
        description: '创建一个群聊并拉入指定智能体（用户本人会自动在群里）。agent_names 里的名字来自 list_agents。',
        parameters: {
          type: 'object',
          properties: {
            title: { type: 'string', description: '群名称' },
            agent_names: { type: 'array', items: { type: 'string' }, description: '成员名字列表（1-10 个）' },
            task: { type: 'boolean', description: '任务群：锁定 @提及驱动并内置"流程闭环"纪律（每条发言必须 @交接/求决策/明确收尾）。协作交付类群建议开启；纯闲聊群不要开。' },
          },
          required: ['title', 'agent_names'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'invite_to_group',
        description: '把一个智能体邀请进群聊。conversation_id 不填时：若当前就在群里，则邀请进当前群。',
        parameters: {
          type: 'object',
          properties: {
            agent_name: { type: 'string', description: '要邀请的智能体名字或 id' },
            conversation_id: { type: 'string', description: '目标群会话 id（可选）' },
          },
          required: ['agent_name'],
        },
      },
    },
  ]
}

function findAgent(key: string): AgentRaw {
  const k = String(key ?? '').trim()
  if (!k) throw badRequest('请提供目标智能体的 id 或名字')
  try {
    return store.getAgentRaw(k)
  } catch {
    /* 不是 id，按名字找 */
  }
  const hit = store
    .listAgents()
    .find((a) => a.name === k || a.name.startsWith(k) || k.includes(a.name))
  if (!hit) throw badRequest(`找不到智能体「${k}」，可先 list_agents 查看`)
  return store.getAgentRaw(hit.id)
}

export async function runAdminTool(name: string, args: Record<string, any>, ctx: AdminCtx): Promise<string> {
  switch (name) {
    case 'create_agent': {
      const a = store.createAgent({
        name: args.name,
        avatar: args.avatar,
        tagline: args.tagline,
        systemPrompt: args.system_prompt,
        tools: Array.isArray(args.tools) ? args.tools : [],
        ...(args.kind === 'tool' || args.kind === 'role' ? { kind: args.kind } : {}),
      })
      ctx.onCreated?.({ kind: 'agent', id: a.id, name: a.name })
      return `已创建${a.kind === 'tool' ? '工具型' : '角色'}智能体「${a.name}」(id=${a.id})。用户可以在界面左侧与它单聊。`
    }
    case 'update_agent': {
      const a = store.updateAgent(findAgent(args.target).id, {
        ...(args.name !== undefined ? { name: args.name } : {}),
        ...(args.avatar !== undefined ? { avatar: args.avatar } : {}),
        ...(args.tagline !== undefined ? { tagline: args.tagline } : {}),
        ...(args.system_prompt !== undefined ? { systemPrompt: args.system_prompt } : {}),
        ...(Array.isArray(args.tools) ? { tools: args.tools } : {}),
      })
      return `已更新「${a.name}」(id=${a.id})。`
    }
    case 'archive_agent': {
      const a = findAgent(args.target)
      store.archiveAgent(a.id)
      return `已归档「${a.name}」。`
    }
    case 'list_agents': {
      const rows = store
        .listAgents()
        .map((a) => `- id=${a.id} 「${a.name}」${a.tagline ? '：' + a.tagline : ''}${a.kind === 'tool' ? '〔工具型·仅被@回应〕' : ''}${a.tools.length ? '（能力：' + a.tools.join('、') + '）' : ''}${a.isParent ? '（主智能体·你自己）' : ''}`)
        .join('\n')
      return `当前智能体：\n${rows || '（只有你自己）'}`
    }
    case 'create_group': {
      const names: string[] = Array.isArray(args.agent_names) ? args.agent_names.map(String) : []
      const ids = [...new Set(names.map((n) => findAgent(n).id))]
      const conv = store.createGroupConversation(args.title, ids, undefined, Boolean(args.task))
      store.joinParentAndSetupWorkspace(conv.id)
      if (args.task) store.updateConversation(conv.id, { taskMode: true })
      pushSystemMessage(conv.id, `🎉 群聊「${conv.title}」创建了${args.task ? '（📋 任务群：@提及驱动 + 流程闭环纪律已启用）' : ''}，${ids.map((id) => store.getAgentRaw(id).name).join('、')} 加入了群聊。`, { event: true })
      ctx.onCreated?.({ kind: 'conversation', id: conv.id, name: String(conv.title || args.title || '群聊') })
      const wsNow = String(store.getConversationRaw(conv.id).cli_workspace ?? '')
      return `已创建群聊「${conv.title}」(id=${conv.id})，成员：${ids.map((id) => '「' + store.getAgentRaw(id).name + '」').join('')}。我也已入群${wsNow ? `，群工作区在 ${wsNow}` : ''}。用户可直接在左侧进入该群。`
    }
    case 'invite_to_group': {
      let convId = String(args.conversation_id ?? '').trim()
      if (!convId) {
        const cur = store.getConversationRaw(ctx.conversationId)
        if (String(cur.kind) !== 'group') throw badRequest('当前会话不是群聊，请提供 conversation_id')
        convId = ctx.conversationId
      }
      const a = findAgent(args.agent_name)
      store.addMemberToGroup(convId, a.id) // 重复成员会先抛错
      pushSystemMessage(convId, `${a.name} 加入了群聊。`, { event: true })
      return `已把「${a.name}」邀请进群 (id=${convId})。`
    }
    default:
      throw badRequest(`未知的管理工具 ${name}`)
  }
}
