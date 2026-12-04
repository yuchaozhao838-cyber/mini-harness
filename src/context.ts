import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname, join, relative, resolve } from 'node:path'

export interface ContextSource {
  /** 相对工作目录的路径，或绝对路径（工作目录之外） */
  path: string
  chars: number
}

export interface ProjectContext {
  sources: ContextSource[]
  text: string
}

const PER_FILE_LIMIT = 8_000
const TOTAL_LIMIT = 16_000

/** 从工作目录一路向上收集 AGENTS.md，越靠近工作目录的越靠后（更具体，优先级更高）。 */
function candidateFiles(workspace: string): string[] {
  const chain: string[] = []
  let dir = resolve(workspace)
  for (;;) {
    chain.unshift(dir)
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  const files: string[] = []
  for (const base of chain) {
    const candidate = join(base, 'AGENTS.md')
    if (existsSync(candidate)) files.push(candidate)
  }
  // 项目自己的补充说明优先级最高
  const local = join(workspace, '.mini-harness', 'AGENTS.md')
  if (existsSync(local)) files.push(local)
  return files
}

export async function loadProjectContext(workspace: string): Promise<ProjectContext> {
  const files = candidateFiles(workspace)
  if (files.length === 0) return { sources: [], text: '' }

  const seen = new Set<string>()
  const parts: string[] = []
  const sources: ContextSource[] = []
  let used = 0

  for (const file of files) {
    let body: string
    try {
      body = (await readFile(file, 'utf8')).trim()
    } catch {
      continue
    }
    if (!body) continue
    const key = body.slice(0, 200)
    if (seen.has(key)) continue
    seen.add(key)

    if (body.length > PER_FILE_LIMIT) {
      body = `${body.slice(0, PER_FILE_LIMIT)}\n…（已截断，原文件 ${body.length} 字符）`
    }
    if (used + body.length > TOTAL_LIMIT) {
      const room = TOTAL_LIMIT - used
      if (room < 200) break
      body = `${body.slice(0, room)}\n…（总长度超限，已截断）`
    }

    const label = relative(workspace, file) || file
    sources.push({ path: label.replace(/\\/g, '/'), chars: body.length })
    parts.push(`## ${label.replace(/\\/g, '/')}\n\n${body}`)
    used += body.length
  }

  return { sources, text: parts.join('\n\n---\n\n') }
}

/** 把项目上下文拼进系统提示词。 */
export function withProjectContext(system: string, context: ProjectContext): string {
  if (!context.text) return system
  return [
    system,
    '',
    '# 项目上下文（自动加载，来自 AGENTS.md）',
    '下面的内容描述了这个项目的约定。遵循它，除非用户明确要求相反。',
    '',
    context.text,
  ].join('\n')
}

/** 去掉已拼接的项目上下文，还原成基础系统提示词（恢复会话时用，避免重复叠加）。 */
export function stripProjectContext(system: string): string {
  const marker = '\n\n# 项目上下文（自动加载'
  const index = system.indexOf(marker)
  return index === -1 ? system : system.slice(0, index)
}
