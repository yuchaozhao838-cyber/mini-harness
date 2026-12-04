// 修改前基线：给工作区里的文件拍一份指纹快照，用来区分「原有状态」和「本次改动」。
// 零依赖。快照存在 Run 的 artifacts/baseline.json 里，改动对比在每次验证前算一次。
import { readFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { join, resolve } from 'node:path'
import { walkFiles } from './repomap.ts'

export interface FileFingerprint {
  path: string
  hash: string
  bytes: number
  lines: number
}

export interface BaselineSnapshot {
  at: string
  gitHead?: string
  files: FileFingerprint[]
  truncated: boolean
}

export interface ChangeSet {
  added: string[]
  modified: string[]
  deleted: string[]
  all: string[]
}

export interface CaptureOptions {
  maxFiles?: number
  maxFileBytes?: number
}

function hashOf(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 16)
}

/** 读 .git/HEAD 拿提交号（不启动 git 进程）。拿不到就返回 undefined。 */
async function readGitHead(workspace: string): Promise<string | undefined> {
  try {
    const head = (await readFile(join(workspace, '.git', 'HEAD'), 'utf8')).trim()
    if (!head.startsWith('ref:')) return head.slice(0, 12) || undefined
    const ref = head.slice(4).trim()
    const value = (await readFile(join(workspace, '.git', ref), 'utf8')).trim()
    return value.slice(0, 12) || undefined
  } catch {
    return undefined
  }
}

/** 给工作区拍一份指纹快照（只统计文本类文件，跳过依赖与产物）。 */
export async function captureBaseline(workspace: string, options: CaptureOptions = {}): Promise<BaselineSnapshot> {
  const root = resolve(workspace)
  const { files, truncated } = await walkFiles(root, {
    maxFiles: options.maxFiles ?? 800,
    maxFileBytes: options.maxFileBytes ?? 512 * 1024,
  })
  const fingerprints: FileFingerprint[] = []
  for (const file of files) {
    if (file.lang === 'other') continue
    let text
    try {
      text = await readFile(join(root, file.path), 'utf8')
    } catch {
      continue
    }
    fingerprints.push({ path: file.path, hash: hashOf(text), bytes: file.bytes, lines: text.split('\n').length })
  }
  return {
    at: new Date().toISOString(),
    gitHead: await readGitHead(root),
    files: fingerprints,
    truncated,
  }
}

/** 拿基线对比当前工作区：多了什么、改了什么、删了什么。 */
export async function diffBaseline(snapshot: BaselineSnapshot, workspace: string, options: CaptureOptions = {}): Promise<ChangeSet> {
  const now = await captureBaseline(workspace, options)
  const before = new Map(snapshot.files.map((file) => [file.path, file.hash]))
  const after = new Map(now.files.map((file) => [file.path, file.hash]))
  const added: string[] = []
  const modified: string[] = []
  const deleted: string[] = []
  for (const [path, hash] of after) {
    const old = before.get(path)
    if (old === undefined) added.push(path)
    else if (old !== hash) modified.push(path)
  }
  for (const path of before.keys()) if (!after.has(path)) deleted.push(path)
  added.sort()
  modified.sort()
  deleted.sort()
  return { added, modified, deleted, all: [...added, ...modified, ...deleted] }
}

/** 把 `src/**`、`*.md`、`test/*.mjs` 这类通配符转成正则（只支持 * ** ? 三种）。 */
export function globToRegExp(pattern: string): RegExp {
  const normalized = pattern.replace(/\\/g, '/').replace(/^\.\//, '')
  let source = ''
  for (let index = 0; index < normalized.length; index++) {
    const char = normalized[index]
    if (char === '*') {
      if (normalized[index + 1] === '*') {
        index += 1
        if (normalized[index + 1] === '/') {
          index += 1
          source += '(?:[^/]+/)*'
        } else {
          source += '.*'
        }
      } else {
        source += '[^/]*'
      }
      continue
    }
    if (char === '?') {
      source += '[^/]'
      continue
    }
    source += char.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp(`^${source}$`)
}

/**
 * 判断改动是否落在允许范围内。
 * scope 为空 = 不限制；否则任何不在任何 pattern 里的文件都算「范围外」。
 */
export function matchScope(files: string[], scope: string[]): { inside: string[]; outside: string[] } {
  const patterns = scope.filter(Boolean).map(globToRegExp)
  if (patterns.length === 0) return { inside: [...files], outside: [] }
  const inside: string[] = []
  const outside: string[] = []
  for (const file of files) {
    const normalized = file.replace(/\\/g, '/')
    if (patterns.some((pattern) => pattern.test(normalized))) inside.push(normalized)
    else outside.push(normalized)
  }
  return { inside, outside }
}

/** 人话描述改动，给证据和报告用（不要求传 all，缺了就用增删改拼）。 */
export function describeChanges(changes: { added: string[]; modified: string[]; deleted: string[]; all?: string[] }): string {
  const all = changes.all ?? [...changes.added, ...changes.modified, ...changes.deleted]
  if (all.length === 0) return '没有文件改动'
  const parts: string[] = []
  if (changes.added.length) parts.push(`新增 ${changes.added.length}`)
  if (changes.modified.length) parts.push(`修改 ${changes.modified.length}`)
  if (changes.deleted.length) parts.push(`删除 ${changes.deleted.length}`)
  return `${parts.join(' · ')}：${all.slice(0, 12).join(', ')}${all.length > 12 ? ' …' : ''}`
}

/** 基线里「本来就不存在」的文件（用于判断新增是否合理）。 */
export function existsInBaseline(snapshot: BaselineSnapshot, path: string): boolean {
  const normalized = path.replace(/\\/g, '/')
  return snapshot.files.some((file) => file.path === normalized)
}

/** 基线快照是否可用（空快照说明工作区没可统计的文本文件）。 */
export function baselineUsable(snapshot: BaselineSnapshot): boolean {
  return snapshot.files.length > 0
}
