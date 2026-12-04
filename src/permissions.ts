/** 权限策略：模式 + 路径/命令/工具黑白名单，集中决定一次工具调用是允许、询问还是拒绝。 */

export type PermissionMode = 'read-only' | 'ask' | 'auto' | 'yolo'
export type Risk = 'read' | 'write' | 'exec'

export interface PermissionRules {
  allowPaths: string[]
  denyPaths: string[]
  allowCommands: string[]
  denyCommands: string[]
  allowTools: string[]
  denyTools: string[]
}

export interface Decision {
  action: 'allow' | 'ask' | 'deny'
  reason: string
}

export const MODES: PermissionMode[] = ['read-only', 'ask', 'auto', 'yolo']

/** 默认禁止读写的敏感文件：读也会把密钥带进模型上下文，所以两个方向都拦。 */
export const DEFAULT_DENY_PATHS = [
  '.env',
  '.env.*',
  '**/.env',
  '**/.env.*',
  '*.pem',
  '*.key',
  'id_rsa*',
  '**/id_rsa*',
  '.git/**',
  '**/.git/**',
]

/** 默认拦截的破坏性命令片段（子串匹配，大小写不敏感）。 */
export const DEFAULT_DENY_COMMANDS = [
  'rm -rf /',
  'rm -rf ~',
  'rm -rf .',
  'del /f /s /q c:',
  'format c:',
  'mkfs',
  'diskpart',
  'shutdown',
  'reg delete',
]

export function emptyRules(): PermissionRules {
  return { allowPaths: [], denyPaths: [], allowCommands: [], denyCommands: [], allowTools: [], denyTools: [] }
}

export function defaultRules(): PermissionRules {
  return {
    allowPaths: [],
    denyPaths: [...DEFAULT_DENY_PATHS],
    allowCommands: [],
    denyCommands: [...DEFAULT_DENY_COMMANDS],
    allowTools: [],
    denyTools: [],
  }
}

/** 合并配置里的规则与默认规则：用户提供的列表是追加，不是替换（deny 尤其不该被轻易覆盖掉）。 */
export function mergeRules(base: PermissionRules, extra: Partial<PermissionRules> | undefined): PermissionRules {
  if (!extra) return base
  const add = (a: string[] | undefined, b: string[] | undefined) => [...(a ?? []), ...(b ?? [])]
  return {
    allowPaths: add(base.allowPaths, extra.allowPaths),
    denyPaths: add(base.denyPaths, extra.denyPaths),
    allowCommands: add(base.allowCommands, extra.allowCommands),
    denyCommands: add(base.denyCommands, extra.denyCommands),
    allowTools: add(base.allowTools, extra.allowTools),
    denyTools: add(base.denyTools, extra.denyTools),
  }
}

/** 把 glob 模式编译成正则，匹配相对工作目录的路径（统一用 /）。 */
function pathPatternToRegExp(pattern: string): RegExp {
  let body = pattern.replace(/\\/g, '/').trim()
  let prefix = ''
  if (body.startsWith('**/')) {
    prefix = '(?:.*/)?'
    body = body.slice(3)
  }
  const escaped = body
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '\u0000')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]')
    .replace(/\u0000/g, '.*')
  const suffix = pattern.endsWith('/**') ? '(?:/.*)?' : ''
  const cleaned = suffix ? escaped.replace(/\/\.\*$/, '') : escaped
  return new RegExp(`^${prefix}${cleaned}${suffix}$`)
}

export function matchPath(relPath: string, pattern: string): boolean {
  const normalized = relPath.replace(/\\/g, '/').replace(/^\.\//, '')
  if (pathPatternToRegExp(pattern).test(normalized)) return true
  // 再按 basename 试一次，让 `.env` 这类模式能命中任意层级
  const base = normalized.split('/').pop() ?? normalized
  return !pattern.includes('/') && pathPatternToRegExp(pattern).test(base)
}

function matchAnyPath(relPath: string, patterns: string[]): string | null {
  for (const pattern of patterns) {
    if (matchPath(relPath, pattern)) return pattern
  }
  return null
}

/** 相对路径是否跑到工作目录外面（../ 开头或绝对路径）。 */
export function isOutside(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, '/')
  return normalized.startsWith('../') || normalized === '..' || /^[a-zA-Z]:\//.test(normalized) || normalized.startsWith('//')
}

function matchTool(name: string, patterns: string[]): string | null {
  for (const pattern of patterns) {
    if (pattern === name) return pattern
    if (pattern.endsWith('*') && name.startsWith(pattern.slice(0, -1))) return pattern
  }
  return null
}

/** 命令白名单是前缀匹配，黑名单是子串匹配。 */
export function matchCommand(command: string, pattern: string): boolean {
  const cmd = command.trim().toLowerCase()
  const p = pattern.trim().toLowerCase()
  if (!p) return false
  if (p.startsWith('/') && p.endsWith('/') && p.length > 2) {
    try {
      return new RegExp(p.slice(1, -1), 'i').test(command)
    } catch {
      return false
    }
  }
  return cmd.includes(p)
}

export interface DecideInput {
  mode: PermissionMode
  rules: PermissionRules
  tool: string
  risk: Risk
  /** 相对工作目录的路径 */
  path?: string
  command?: string
  /** --yes 或会话内按过 a */
  autoApprove: boolean
  /** 允许写到工作目录之外（--allow-outside-writes） */
  allowOutside?: boolean
}

export function decide(input: DecideInput): Decision {
  const { mode, rules, tool, risk, path, command, autoApprove, allowOutside } = input

  if (autoApprove) return { action: 'allow', reason: '已开启自动批准' }

  const deniedTool = matchTool(tool, rules.denyTools)
  if (deniedTool) return { action: 'deny', reason: `工具 ${tool} 在拒绝名单里（${deniedTool}）` }

  // 写入边界：写操作只能落在工作目录内，越界直接拒绝（不是问，是拒绝）
  if (risk !== 'read' && path && isOutside(path) && !allowOutside) {
    return {
      action: 'deny',
      reason: `路径 ${path} 在工作目录之外，写操作被沙箱拦下（需要放行请加 --allow-outside-writes）`,
    }
  }

  if (path) {
    const deniedPath = matchAnyPath(path, rules.denyPaths)
    if (deniedPath) return { action: 'deny', reason: `${path} 命中敏感路径规则（${deniedPath}）` }
  }

  if (command) {
    for (const pattern of rules.denyCommands) {
      if (matchCommand(command, pattern)) {
        return { action: 'deny', reason: `命令命中拦截规则（${pattern}）` }
      }
    }
  }

  if (mode === 'read-only' && risk !== 'read') {
    return { action: 'deny', reason: '当前是只读模式（read-only）' }
  }

  const allowedTool = matchTool(tool, rules.allowTools)
  if (allowedTool) return { action: 'allow', reason: `工具 ${tool} 在允许名单里` }

  if (path) {
    const allowedPath = matchAnyPath(path, rules.allowPaths)
    if (allowedPath) return { action: 'allow', reason: `${path} 命中允许路径（${allowedPath}）` }
  }

  if (command) {
    const cmd = command.trim().toLowerCase()
    for (const pattern of rules.allowCommands) {
      if (cmd.startsWith(pattern.trim().toLowerCase())) {
        return { action: 'allow', reason: `命令以允许的前缀开头（${pattern}）` }
      }
    }
  }

  if (mode === 'yolo') return { action: 'allow', reason: 'yolo 模式' }
  if (mode === 'auto' && risk !== 'exec') return { action: 'allow', reason: 'auto 模式自动允许读写' }
  if (risk === 'read') return { action: 'allow', reason: '只读操作' }

  return {
    action: 'ask',
    reason: risk === 'exec' ? '执行命令需要确认' : '写文件需要确认',
  }
}

export function describeMode(mode: PermissionMode): string {
  switch (mode) {
    case 'read-only':
      return '只读：能读不能写，命令全禁'
    case 'ask':
      return '询问：读自动放行，写和命令逐条确认（默认）'
    case 'auto':
      return '自动：读写都放行，命令仍需确认'
    case 'yolo':
      return '全放行：什么都不问（危险）'
  }
}
