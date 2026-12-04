import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defaultRules, mergeRules, MODES } from './permissions.ts'
import type { PermissionMode, PermissionRules } from './permissions.ts'
import { applyToConfig, loadSettings, presetOf, settingsFile, toChatUrl } from './providers.ts'
import type { ProviderId } from './providers.ts'
import { isSandboxMode } from './sandbox.ts'
import type { SandboxMode } from './sandbox.ts'

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/** `mock` 是离线演示；其余都对应 providers.ts 里的预设。 */
export type Provider = ProviderId | 'mock'

export { toChatUrl }

export interface LspConfig {
  command: string
  args?: string[]
  /** 扩展名 → LSP languageId，例如 { ".vue": "vue" } */
  languageIds?: Record<string, string>
  /** 等诊断的超时，默认 15000ms */
  timeoutMs?: number
}

export interface ProjectConfig {
  model?: string
  system?: string
  permissionMode?: PermissionMode
  maxSteps?: number
  temperature?: number
  permissions?: Partial<PermissionRules>
  commandsDir?: string
  contextLimit?: number
  autoCompact?: boolean
  sandbox?: SandboxMode
  allowOutsideWrites?: boolean
  /** 没有 LSP 时退化的检查命令，例如 "npx tsc --noEmit" */
  check?: string
  autoCheck?: boolean
  lsp?: LspConfig
}

export interface Config {
  provider: Provider
  apiKey: string
  url: string
  model: string
  system: string
  maxSteps: number
  tools: boolean
  allowShell: boolean
  yes: boolean
  permissionMode: PermissionMode
  rules: PermissionRules
  projectConfig: ProjectConfig | null
  resume?: string
  temperature: number
  workspace: string
  verbose: boolean
  /** 模型的上下文窗口（tokens），用于判断何时自动压缩。 */
  contextLimit: number
  autoCompact: boolean
  /** run_command 的隔离级别。 */
  sandbox: SandboxMode
  /** 允许写到工作目录之外（默认禁止）。 */
  allowOutsideWrites: boolean
  /** 写文件后自动跑诊断。 */
  autoCheck: boolean
  /** 退化检查命令（没有 LSP 时用）。 */
  check?: string
  lsp?: LspConfig
}

/** 极简 .env 解析：不覆盖已存在的环境变量。 */
export function loadDotEnv(file = resolve(ROOT, '.env')): void {
  if (!existsSync(file)) return
  const text = readFileSync(file, 'utf8')
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const eq = trimmed.indexOf('=')
    if (eq <= 0) continue
    const key = trimmed.slice(0, eq).trim()
    let value = trimmed.slice(eq + 1).trim()
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1)
    }
    if (process.env[key] === undefined) process.env[key] = value
  }
}

function env(name: string): string | undefined {
  const v = process.env[name]
  return v && v.trim() ? v.trim() : undefined
}

export const DEFAULT_SYSTEM = [
  'You are a coding agent running inside a small terminal harness.',
  'You can read, search, and modify files in the working directory, and run commands when enabled.',
  'For any task that needs more than two steps, first write a todo list with todo_write, then update it as you go.',
  'Before changing a file, read it first. Prefer small, targeted edits over rewriting whole files.',
  'When you finish a task, state briefly what you changed and what the user should check.',
  'Answer in the same language the user writes in. Be concise.',
].join(' ')

export function projectConfigPath(workspace: string): string {
  return join(workspace, '.mini-harness', 'config.json')
}

export function loadProjectConfig(workspace: string): ProjectConfig | null {
  const file = projectConfigPath(workspace)
  if (!existsSync(file)) return null
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as ProjectConfig
    if (parsed.permissionMode && !MODES.includes(parsed.permissionMode)) {
      delete parsed.permissionMode
    }
    return parsed
  } catch {
    return null
  }
}

export function resolveConfig(argv: string[]): Config {
  loadDotEnv()

  const flagValue = (name: string): string | undefined => {
    const i = argv.indexOf(name)
    if (i === -1) return undefined
    const next = argv[i + 1]
    return next && !next.startsWith('--') ? next : undefined
  }

  const workspace = resolve(flagValue('--cwd') ?? process.cwd())
  const projectConfig = loadProjectConfig(workspace)
  const settings = loadSettings()

  // 服务商优先级：--mock > 环境变量 > 设置文件 > 看哪个 key 在 > deepseek
  const mock = argv.includes('--mock') || env('MINI_HARNESS_PROVIDER') === 'mock'
  const envProvider = env('MINI_HARNESS_PROVIDER') as ProviderId | undefined
  const provider: Provider = mock
    ? 'mock'
    : (flagValue('--provider') as ProviderId | undefined) ??
      envProvider ??
      settings.provider ??
      (env('OPENAI_API_KEY') && !env('DEEPSEEK_API_KEY') ? 'openai' : 'deepseek')

  const preset = presetOf(provider)
  const providerEnvPrefix = provider === 'openai' ? 'OPENAI' : provider === 'deepseek' ? 'DEEPSEEK' : ''

  let apiKey = ''
  let url = ''
  let defaultModel = ''

  if (provider === 'mock') {
    apiKey = 'mock'
    url = 'mock://local'
    defaultModel = 'mock-model'
  } else {
    // key：显式环境变量 > 服务商专属环境变量 > 设置文件；本地服务允许没有 key
    apiKey =
      env('MINI_HARNESS_API_KEY') ??
      (providerEnvPrefix ? env(`${providerEnvPrefix}_API_KEY`) : undefined) ??
      env('DEEPSEEK_API_KEY') ??
      env('OPENAI_API_KEY') ??
      settings.apiKey ??
      ''
    if (!apiKey && preset && !preset.needsKey) apiKey = 'local-no-key'

    const baseFromEnv =
      env('MINI_HARNESS_BASE_URL') ??
      (providerEnvPrefix ? env(`${providerEnvPrefix}_BASE_URL`) : undefined)
    url = toChatUrl(baseFromEnv ?? settings.baseUrl ?? preset?.baseUrl ?? 'https://api.deepseek.com')
    defaultModel = preset?.models[0] ?? 'deepseek-chat'
  }

  const modeFlag = flagValue('--permission-mode') as PermissionMode | undefined
  const mode: PermissionMode = modeFlag && MODES.includes(modeFlag)
    ? modeFlag
    : (projectConfig?.permissionMode ?? 'ask')

  const rules = mergeRules(defaultRules(), projectConfig?.permissions)

  return {
    provider,
    apiKey,
    url,
    model:
      flagValue('--model') ??
      env('MINI_HARNESS_MODEL') ??
      settings.model ??
      projectConfig?.model ??
      defaultModel,
    system: flagValue('--system') ?? projectConfig?.system ?? DEFAULT_SYSTEM,
    maxSteps: Number(flagValue('--max-steps') ?? projectConfig?.maxSteps ?? 12) || 12,
    tools: !argv.includes('--no-tools'),
    allowShell: argv.includes('--allow-shell'),
    yes: argv.includes('--yes'),
    permissionMode: mode,
    rules,
    projectConfig,
    resume: flagValue('--resume'),
    temperature: Number(flagValue('--temperature') ?? projectConfig?.temperature ?? 0.7) || 0,
    workspace,
    verbose: argv.includes('--verbose'),
    contextLimit:
      Number(flagValue('--context-limit') ?? env('MINI_HARNESS_CONTEXT_LIMIT') ?? projectConfig?.contextLimit ?? 64_000) ||
      64_000,
    autoCompact: !argv.includes('--no-auto-compact') && (projectConfig?.autoCompact ?? true),
    sandbox: resolveSandbox(argv, projectConfig),
    allowOutsideWrites: argv.includes('--allow-outside-writes') || (projectConfig?.allowOutsideWrites ?? false),
    autoCheck: !argv.includes('--no-auto-check') && (projectConfig?.autoCheck ?? true),
    check: flagValue('--check') ?? env('MINI_HARNESS_CHECK') ?? projectConfig?.check,
    lsp: resolveLsp(argv, projectConfig),
  }
}

/** 重新读一遍设置文件并灌进 config（界面里点保存后调用）。 */
export function reloadSettings(config: Config, file = settingsFile()): Config {
  return applyToConfig(config, loadSettings(file))
}

function resolveSandbox(argv: string[], projectConfig: ProjectConfig | null): SandboxMode {
  const i = argv.indexOf('--sandbox')
  const fromFlag = i !== -1 ? argv[i + 1] : undefined
  if (isSandboxMode(fromFlag)) return fromFlag
  const fromEnv = env('MINI_HARNESS_SANDBOX')
  if (isSandboxMode(fromEnv)) return fromEnv
  if (isSandboxMode(projectConfig?.sandbox)) return projectConfig.sandbox
  return 'standard'
}

function resolveLsp(argv: string[], projectConfig: ProjectConfig | null): LspConfig | undefined {
  const i = argv.indexOf('--lsp')
  const fromFlag = i !== -1 ? argv[i + 1] : undefined
  if (fromFlag) {
    const [command, ...args] = fromFlag.split(/\s+/)
    return { command, args }
  }
  if (projectConfig?.lsp?.command) return projectConfig.lsp
  return undefined
}

/** 自动压缩的触发阈值（tokens）。 */
export function compactThreshold(cfg: Config): number {
  return Math.max(2_000, Math.round(cfg.contextLimit * 0.7))
}

export function assertUsable(cfg: Config): void {
  if (cfg.provider === 'mock') return
  if (cfg.apiKey) return
  const preset = presetOf(cfg.provider)
  throw new Error(
    [
      `没有找到 API key${preset ? `（当前服务商：${preset.name}）` : ''}。任选一种：`,
      '  1) 打开界面点右上角齿轮，在「模型服务」里填 key 并保存（推荐，存到用户目录，换项目不用重配）',
      '  2) 在项目根目录建 .env，写入 DEEPSEEK_API_KEY=sk-xxx（参考 .env.example）',
      '  3) 设置环境变量：$env:DEEPSEEK_API_KEY="sk-xxx"',
      '  4) 先跑离线演示：node src/main.ts --mock "你好"',
    ].join('\n'),
  )
}
