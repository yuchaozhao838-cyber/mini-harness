import { exec } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { basename, isAbsolute, resolve } from 'node:path'
import type { Config } from './config.ts'
import { detectServer, formatDiagnostics, LspClient } from './lsp.ts'
import type { Diagnostic, LspServerSpec } from './lsp.ts'
import { scrubEnv } from './sandbox.ts'
import type { Tool } from './tools.ts'

/** 工具参数取值（这里不引 tools.ts，避免循环依赖）。 */
function asString(value: unknown): string {
  return typeof value === 'string' ? value : value == null ? '' : String(value)
}

function relFromWorkspace(workspace: string, absPath: string): string {
  const norm = (p: string): string => p.replace(/\\/g, '/').replace(/\/+$/, '')
  const root = norm(workspace)
  const target = norm(absPath)
  const rel = target.toLowerCase().startsWith(root.toLowerCase()) ? target.slice(root.length) : target
  return rel.replace(/^[\\/]+/, '')
}

export interface DiagnoseResult {
  /** 后端是否可用并跑完了 */
  ok: boolean
  report: string
  backend: 'lsp' | 'check' | 'none'
}

export type Backend = { kind: 'lsp'; spec: LspServerSpec } | { kind: 'check'; command: string } | { kind: 'none' }

/** 决定用哪个后端：配置的 LSP > 自动探测的 LSP > 配置的检查命令 > 无。 */
export function resolveBackend(config: Config, file?: string): Backend {
  if (config.lsp?.command) {
    return { kind: 'lsp', spec: { command: config.lsp.command, args: config.lsp.args ?? [] } }
  }
  if (file) {
    const detected = detectServer(file, config.workspace)
    if (detected) return { kind: 'lsp', spec: detected }
  }
  if (config.check) return { kind: 'check', command: config.check }
  return { kind: 'none' }
}

const CHECK_PATTERNS: Array<{ re: RegExp; map: (m: RegExpExecArray) => { file: string; line: number; column: number; severity: Diagnostic['severity']; message: string } }> = [
  // tsc: src/a.ts(3,5): error TS2304: Cannot find name 'x'
  {
    re: /^(.+?)\((\d+),(\d+)\):\s*(error|warning)\s+(.+)$/i,
    map: (m) => ({
      file: m[1],
      line: Number(m[2]),
      column: Number(m[3]),
      severity: m[4].toLowerCase() === 'error' ? 'error' : 'warning',
      message: m[5].trim(),
    }),
  },
  // tsc --pretty / eslint / pyright: src/a.ts:3:5 - error TS2304: msg
  {
    re: /^(.+?):(\d+):(\d+)\s*[-:]\s*(error|warning|info)\s*:?\s*(.+)$/i,
    map: (m) => ({
      file: m[1],
      line: Number(m[2]),
      column: Number(m[3]),
      severity: m[4].toLowerCase() === 'warning' ? 'warning' : m[4].toLowerCase() === 'info' ? 'info' : 'error',
      message: m[5].trim(),
    }),
  },
]

/** 从检查命令的输出里抠出诊断行。 */
export function parseCheckOutput(output: string, workspace: string, max = 20): Diagnostic[] {
  const out: Diagnostic[] = []
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.length > 500) continue
    for (const pattern of CHECK_PATTERNS) {
      const match = pattern.re.exec(line)
      if (!match) continue
      const parsed = pattern.map(match)
      const abs = isAbsolute(parsed.file) ? parsed.file : resolve(workspace, parsed.file)
      out.push({
        file: relFromWorkspace(workspace, abs),
        line: parsed.line,
        column: parsed.column,
        severity: parsed.severity,
        message: parsed.message.slice(0, 300),
      })
      break
    }
    if (out.length >= max * 3) break
  }
  return out
}

function runCheckCommand(config: Config, command: string): Promise<{ code: number; output: string }> {
  return new Promise((done) => {
    const { env } = scrubEnv(process.env, config.sandbox)
    exec(
      command,
      { cwd: config.workspace, env, timeout: 120_000, maxBuffer: 8 * 1024 * 1024, windowsHide: true },
      (error, stdout, stderr) => {
        const code =
          error && typeof (error as { code?: unknown }).code === 'number' ? (error as { code: number }).code : error ? 1 : 0
        done({ code, output: `${stdout ?? ''}${stderr ?? ''}` })
      },
    )
  })
}

/**
 * 诊断一批文件。
 * 有 LSP 就走 LSP（精确到行列），否则退化成跑检查命令并解析输出。
 */
export async function diagnoseFiles(config: Config, absPaths: string[]): Promise<DiagnoseResult> {
  const files = absPaths.filter(Boolean)
  if (files.length === 0) return { ok: false, report: '', backend: 'none' }

  const backend = resolveBackend(config, files[0])
  if (backend.kind === 'none') return { ok: false, report: '', backend: 'none' }

  if (backend.kind === 'check') {
    const { output } = await runCheckCommand(config, backend.command)
    const diagnostics = parseCheckOutput(output, config.workspace)
    const report =
      diagnostics.length > 0
        ? formatDiagnostics(diagnostics, { backend: backend.command })
        : output.trim()
          ? `检查命令没有报出可解析的问题（${backend.command}）。原始输出：\n${output.trim().split(/\r?\n/).slice(0, 10).join('\n')}`
          : `检查通过：${backend.command} 没有报错`
    return { ok: true, report, backend: 'check' }
  }

  const payload: Array<{ path: string; text: string }> = []
  for (const path of files) {
    try {
      payload.push({ path, text: await readFile(path, 'utf8') })
    } catch {
      /* 读不到就跳过 */
    }
  }
  if (payload.length === 0) return { ok: false, report: '', backend: 'none' }

  let client: LspClient
  try {
    client = await LspClient.start({
      spec: backend.spec,
      workspace: config.workspace,
      languageIds: config.lsp?.languageIds,
      timeoutMs: config.lsp?.timeoutMs,
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { ok: false, report: `语言服务器起不来：${message}`, backend: 'lsp' }
  }
  try {
    const { diagnostics, pending } = await client.diagnose(payload)
    const report = formatDiagnostics(diagnostics, {
      backend: basename(backend.spec.command),
      pending: pending.map((p) => relFromWorkspace(config.workspace, p)),
    })
    return { ok: pending.length === 0, report, backend: 'lsp' }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { ok: false, report: `诊断失败：${message}`, backend: 'lsp' }
  } finally {
    await client.dispose()
  }
}

/** 全项目检查（只支持检查命令后端，LSP 需要具体文件）。 */
export async function diagnoseProject(config: Config): Promise<DiagnoseResult> {
  if (config.check) {
    const { output } = await runCheckCommand(config, config.check)
    const diagnostics = parseCheckOutput(output, config.workspace)
    return {
      ok: true,
      report:
        diagnostics.length > 0
          ? formatDiagnostics(diagnostics, { backend: config.check })
          : `检查通过：${config.check} 没有报错`,
      backend: 'check',
    }
  }
  return { ok: false, report: '', backend: 'none' }
}

export const NO_BACKEND_HINT =
  '没有可用的诊断后端。两种办法：1) 装一个语言服务器（如 npm i -g typescript-language-server）；2) 在 .mini-harness/config.json 里配 "check": "npx tsc --noEmit"。'

/** 给模型用的 diagnostics 工具。 */
export function createDiagnosticsTool(config: Config): Tool {
  return {
    spec: {
      type: 'function',
      function: {
        name: 'diagnostics',
        description:
          '检查代码的类型/语法错误。给 path 就查那个文件（走语言服务器），不给就按项目配置的 check 命令做全项目检查。改完代码用它确认没改坏。',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: '要检查的文件路径；省略则做全项目检查' },
          },
          required: [],
        },
      },
    },
    risk: 'read',
    pathOf: (args) => (args.path ? resolve(config.workspace, asString(args.path)) : undefined),
    summary: (args) => (args.path ? asString(args.path) : '全项目'),
    async run(args) {
      const rel = asString(args.path)
      if (rel) {
        const abs = isAbsolute(rel) ? rel : resolve(config.workspace, rel)
        const result = await diagnoseFiles(config, [abs])
        if (!result.ok) return result.report || NO_BACKEND_HINT
        return result.report
      }
      const project = await diagnoseProject(config)
      if (!project.ok) {
        const backend = resolveBackend(config)
        if (backend.kind === 'lsp') return `全项目检查需要配 check 命令；也可以给 path 参数只查单个文件。\n${NO_BACKEND_HINT}`
        return NO_BACKEND_HINT
      }
      return project.report
    },
  }
}
