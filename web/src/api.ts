import type {
  AgentDto,
  AgentInput,
  ConversationDto,
  MessageDto,
  ProviderDto,
  ProviderInput,
  SettingsDto,
  TestResult,
  ToolInfoDto,
} from '../../shared/protocol.ts'

export class ApiError extends Error {
  code?: string
}

async function http<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: {
      ...(init?.body ? { 'content-type': 'application/json' } : {}),
      ...(init?.headers ?? {}),
    },
  })
  const data = await res.json().catch(() => null)
  if (!res.ok) {
    const e = new ApiError(data?.error?.message ?? `请求失败（HTTP ${res.status}）`)
    e.code = data?.error?.code
    throw e
  }
  return data as T
}

export const api = {
  health: () => http<{ ok: boolean; version: string }>('/api/health'),

  settings: {
    get: () => http<SettingsDto>('/api/settings'),
    set: (patch: Partial<SettingsDto>) =>
      http<SettingsDto>('/api/settings', { method: 'PUT', body: JSON.stringify(patch) }),
  },

  providers: {
    list: () => http<ProviderDto[]>('/api/providers'),
    create: (input: ProviderInput) =>
      http<ProviderDto>('/api/providers', { method: 'POST', body: JSON.stringify(input) }),
    update: (id: string, patch: Partial<ProviderInput>) =>
      http<ProviderDto>(`/api/providers/${id}`, { method: 'PATCH', body: JSON.stringify(patch) }),
    del: (id: string) => http<{ ok: boolean }>(`/api/providers/${id}`, { method: 'DELETE' }),
    test: (id: string, model?: string) =>
      http<TestResult>(`/api/providers/${id}/test`, { method: 'POST', body: JSON.stringify({ model }) }),
    fetchModels: (input: { baseUrl: string; apiKey?: string; providerId?: string }) =>
      http<{ models: { id: string; context: number }[]; serverCtx: number }>('/api/providers/fetch-models', {
        method: 'POST',
        body: JSON.stringify(input),
      }),
  },

  agents: {
    list: () => http<AgentDto[]>('/api/agents'),
    create: (input: AgentInput) => http<AgentDto>('/api/agents', { method: 'POST', body: JSON.stringify(input) }),
    update: (id: string, patch: AgentInput) =>
      http<AgentDto>(`/api/agents/${id}`, { method: 'PATCH', body: JSON.stringify(patch) }),
    archive: (id: string) => http<{ ok: boolean }>(`/api/agents/${id}`, { method: 'DELETE' }),
    fav: (id: string, on: boolean) => http<import('../../shared/protocol.ts').AgentDto>(`/api/agents/${id}/fav`, { method: 'POST', body: JSON.stringify({ on }) }),
  },

  tools: {
    list: () => http<ToolInfoDto[]>('/api/tools'),
  },

  schedules: {
    list: () => http<import('../../shared/protocol.ts').ScheduleDto[]>('/api/schedules'),
    setEnabled: (id: string, enabled: boolean) =>
      http<import('../../shared/protocol.ts').ScheduleDto>(`/api/schedules/${id}`, { method: 'PATCH', body: JSON.stringify({ enabled }) }),
    del: (id: string) => http<{ ok: boolean }>(`/api/schedules/${id}`, { method: 'DELETE' }),
  },

  skills: {
    list: () => http<import('../../shared/protocol.ts').SkillDto[]>('/api/skills'),
    create: (input: import('../../shared/protocol.ts').SkillInput) =>
      http<import('../../shared/protocol.ts').SkillDto>('/api/skills', { method: 'POST', body: JSON.stringify(input) }),
    update: (id: string, patch: import('../../shared/protocol.ts').SkillInput) =>
      http<import('../../shared/protocol.ts').SkillDto>(`/api/skills/${id}`, { method: 'PATCH', body: JSON.stringify(patch) }),
    fav: (id: string, on: boolean) => http<import('../../shared/protocol.ts').SkillDto>(`/api/skills/${id}/fav`, { method: 'POST', body: JSON.stringify({ on }) }),
    del: (id: string) => http<{ ok: boolean }>(`/api/skills/${id}`, { method: 'DELETE' }),
  },

  wsHtml: () => http<Array<{ path: string; name: string; dir: string; mtime: number; size: number }>>('/api/ws-html'),
  games: () => http<Array<{ dir: string; name: string; mtime: number; wasm: number }>>('/api/games'),
  workspaceMeta: () => http<{ aliases: Record<string, string>; known?: string[] }>('/api/workspaces/meta'),
  setWorkspaceAlias: (path: string, alias: string) =>
    http<{ path: string; alias: string }>('/api/workspaces/meta', { method: 'PATCH', body: JSON.stringify({ path, alias }) }),
  removeKnownWorkspace: (path: string) =>
    http<{ ok: boolean }>('/api/workspaces/known/remove', { method: 'POST', body: JSON.stringify({ path }) }),

  bgTasks: (conversationId: string) =>
    http<import('../../shared/protocol.ts').BgTaskDto[]>('/api/bg-tasks?conversationId=' + encodeURIComponent(conversationId)),

  cliBackends: () => http<import('../../shared/protocol.ts').CliBackendInfo[]>('/api/cli-backends'),

  cliWorkspaces: (path: string) =>
    http<{ path: string; parent: string | null; dirs: { name: string; path: string }[]; error?: string }>(
      '/api/cli/workspaces?path=' + encodeURIComponent(path),
    ),

  mkdirWorkspace: (path: string) =>
    http<{ ok: boolean; path: string }>('/api/cli/workspaces', { method: 'POST', body: JSON.stringify({ path }) }),

  usage: {
    get: () => http<import('../../shared/protocol.ts').UsageSummary>('/api/usage'),
  },

  upload: async (file: File): Promise<{ url: string; name: string }> => {
    const res = await fetch('/api/upload?filename=' + encodeURIComponent(file.name), {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: file,
    })
    const data = await res.json().catch(() => null)
    if (!res.ok) {
      const e = new ApiError(data?.error?.message ?? `上传失败（HTTP ${res.status}）`)
      e.code = data?.error?.code
      throw e
    }
    return data
  },

  conversations: {
    list: () => http<ConversationDto[]>('/api/conversations'),
    createDm: (agentId?: string | null) =>
      http<ConversationDto>('/api/conversations', {
        method: 'POST',
        body: JSON.stringify({ kind: 'dm', agentId: agentId ?? null }),
      }),
    createGroup: (title: string, agentIds: string[], task = false) =>
      http<ConversationDto>('/api/conversations', {
        method: 'POST',
        body: JSON.stringify({ kind: 'group', title, agentIds, task }),
      }),
    messages: (id: string) => http<MessageDto[]>(`/api/conversations/${id}/messages`),
    lanes: (id: string) =>
      http<{ id: string; title: string | null; agentId: string; agentName: string; avatar: string; lastAt: number; lastPreview: string; skillIds: string[] }[]>(`/api/conversations/${id}/lanes`),
    context: (id: string) =>
      http<{ used: number; window: number; percent: number; model: string; backend: string; compressible: boolean }>(`/api/conversations/${id}/context`),
    compact: (id: string) =>
      http<{ ok: boolean; error?: string }>(`/api/conversations/${id}/compact`, { method: 'POST' }),
    setCliMode: (
      id: string,
      cliKind: import('../../shared/protocol.ts').CliBackendKind | null,
      workspace?: string | null,
      permission?: import('../../shared/protocol.ts').CliPermission | null,
      cliModel?: string | null,
    ) =>
      http<ConversationDto>(`/api/conversations/${id}/cli-mode`, {
        method: 'PUT',
        body: JSON.stringify({ cliKind, workspace, permission, cliModel }),
      }),
    del: (id: string) => http<{ ok: boolean }>(`/api/conversations/${id}`, { method: 'DELETE' }),
    rename: (id: string, title: string) =>
      http<ConversationDto>(`/api/conversations/${id}`, { method: 'PATCH', body: JSON.stringify({ title }) }),
    update: (id: string, patch: { mode?: 'mention' | 'auto'; maxRounds?: number; title?: string; skillIds?: string[] }) =>
      http<ConversationDto>(`/api/conversations/${id}`, { method: 'PATCH', body: JSON.stringify(patch) }),
    addMember: (id: string, agentId: string) =>
      http<ConversationDto>(`/api/conversations/${id}/members`, { method: 'POST', body: JSON.stringify({ agentId }) }),
    removeMember: (id: string, agentId: string) =>
      http<ConversationDto>(`/api/conversations/${id}/members/${agentId}`, { method: 'DELETE' }),
  },
}
