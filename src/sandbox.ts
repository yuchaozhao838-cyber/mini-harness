import { spawn } from 'node:child_process'
import { isAbsolute, relative, resolve } from 'node:path'

/**
 * 轻量沙箱：不依赖 OS 级隔离，但把最容易出事的三件事挡住——
 * 1) 子进程环境里的密钥（API key / token）不外泄
 * 2) 命令的工作目录固定在项目内
 * 3) 超时/中断时连子进程树一起杀掉，不留孤儿
 * 文件写入的边界在 permissions.ts 里（路径必须落在工作目录内）。
 */

export const SANDBOX_MODES = ['off', 'standard', 'strict'] as const
export type SandboxMode = (typeof SANDBOX_MODES)[number]

export function isSandboxMode(value: unknown): value is SandboxMode {
  return typeof value === 'string' && (SANDBOX_MODES as readonly string[]).includes(value)
}

/** 环境变量名里带这些词的，一律不传给子进程。 */
export const SECRET_ENV_PATTERN = /(KEY|TOKEN|SECRET|PASSW|PASSWORD|CREDENTIAL|COOKIE|SESSION|AUTH|PRIVATE)/i

/** 必须保留的变量：没有它们连 node/npm 都跑不起来。 */
const KEEP_ENV = new Set([
  'PATH',
  'PATHEXT',
  'SYSTEMROOT',
  'WINDIR',
  'COMSPEC',
  'TEMP',
  'TMP',
  'TMPDIR',
  'HOME',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'PROGRAMDATA',
  'PROGRAMFILES',
  'PROGRAMFILES(X86)',
  'COMMONPROGRAMFILES',
  'HOMEDRIVE',
  'HOMEPATH',
  'USERNAME',
  'USERDOMAIN',
  'COMPUTERNAME',
  'NUMBER_OF_PROCESSORS',
  'PROCESSOR_ARCHITECTURE',
  'PROCESSOR_IDENTIFIER',
  'OS',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TERM',
  'SHELL',
  'PWD',
  'TZ',
  'NODE_ENV',
])

export interface ScrubResult {
  env: Record<string, string>
  /** 被剔除的变量名（只给日志看，不含值） */
  removed: string[]
}

/**
 * 生成子进程环境变量：白名单保留 + 剔除一切看起来像密钥的变量。
 * standard 模式下还会剔除 MINI_HARNESS_* / DEEPSEEK_* 等 harness 自身配置。
 */
export function scrubEnv(source: NodeJS.ProcessEnv = process.env, mode: SandboxMode = 'standard'): ScrubResult {
  const env: Record<string, string> = {}
  const removed: string[] = []
  for (const [key, value] of Object.entries(source)) {
    if (typeof value !== 'string') continue
    const upper = key.toUpperCase()
    if (mode === 'off') {
      env[key] = value
      continue
    }
    const sensitive = SECRET_ENV_PATTERN.test(upper) || upper.startsWith('MINI_HARNESS_') || upper.startsWith('DEEPSEEK_')
    if (sensitive) {
      removed.push(key)
      continue
    }
    if (KEEP_ENV.has(upper)) {
      env[key] = value
      continue
    }
    // 其余变量：保守起见在 strict 下丢掉，standard 下保留（可能是工具链需要的）
    if (mode === 'strict') removed.push(key)
    else env[key] = value
  }
  return { env, removed }
}

/** 目标路径是否在工作目录内（含工作目录本身）。 */
export function isInsideWorkspace(workspace: string, target: string): boolean {
  const root = resolve(workspace)
  const abs = resolve(target)
  const rel = relative(root, abs)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

/** 工作目录内的相对路径（/ 分隔），越界时返回带 .. 的形式。 */
export function relInside(workspace: string, target: string): string {
  return (relative(resolve(workspace), resolve(target)) || '.').split('\\').join('/')
}

/** strict 模式下的命令拦截：shell 元字符会绕过白名单，直接拒绝。 */
export function hasShellMeta(command: string): boolean {
  return /[&|;<>`]|\$\(|\r?\n/.test(command)
}

/**
 * 杀掉整个进程树。Windows 用 taskkill /T，POSIX 用进程组。
 * 失败不抛错——杀进程本来就是尽力而为。
 */
export function killTree(pid: number | undefined): void {
  if (!pid) return
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
    } else {
      try {
        process.kill(-pid, 'SIGKILL')
      } catch {
        process.kill(pid, 'SIGKILL')
      }
    }
  } catch {
    /* ignore */
  }
}

export interface SandboxReport {
  mode: SandboxMode
  removedEnv: string[]
  cwd: string
}

/** 给 --verbose 用的一行摘要。 */
export function describeSandbox(mode: SandboxMode): string {
  if (mode === 'off') return 'off（不隔离，环境变量原样传递）'
  if (mode === 'strict') return 'strict（最小环境 + 命令白名单）'
  return 'standard（剔除密钥环境变量）'
}
