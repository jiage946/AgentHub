// CLI 后端注册表 + 可用性探测（供设置/编辑器展示，运行期由 cliRunner 调用）
import { execFile } from 'node:child_process'
import type { CliBackendInfo, CliBackendKind } from '../../../shared/protocol.ts'
import type { CliBackendDef } from './types.ts'
import { dshBackend } from './dsh.ts'
import { codexBackend } from './codex.ts'
import { claudeBackend } from './claude.ts'

const BACKENDS: Record<CliBackendKind, CliBackendDef> = {
  dsh: dshBackend,
  codex: codexBackend,
  claude: claudeBackend,
}

export function getBackend(kind: CliBackendKind | null | undefined): CliBackendDef | null {
  return kind ? BACKENDS[kind] ?? null : null
}

export function allBackends(): CliBackendDef[] {
  return Object.values(BACKENDS)
}

function probeVersion(bin: string): Promise<{ ok: boolean; version?: string }> {
  return new Promise((resolve) => {
    execFile(bin, ['--version'], { timeout: 8000, shell: false }, (err, stdout) => {
      if (err) resolve({ ok: false })
      else resolve({ ok: true, version: String(stdout).trim().split('\n')[0]!.slice(0, 60) })
    })
  })
}

export async function listCliBackends(): Promise<CliBackendInfo[]> {
  const defs = allBackends()
  const results = await Promise.all(defs.map(async (d) => {
    const p = await probeVersion(d.bin)
    return {
      kind: d.kind,
      label: d.label,
      bin: d.bin,
      available: p.ok,
      version: p.version,
      hint: d.hint,
    } satisfies CliBackendInfo
  }))
  return results
}
