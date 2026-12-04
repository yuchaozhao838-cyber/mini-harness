import { existsSync } from 'node:fs'
import { readFile, readdir, stat } from 'node:fs/promises'
import { extname, isAbsolute, relative, resolve } from 'node:path'

export interface MentionResult {
  /** 原文本 + 追加的引用内容块 */
  text: string
  /** 成功引用的文件（相对路径） */
  files: string[]
  /** 引用的目录 */
  dirs: string[]
  /** 找不到的路径 */
  missing: string[]
}

export interface MentionOptions {
  maxFiles?: number
  maxFileChars?: number
  maxTotalChars?: number
}

const LANG: Record<string, string> = {
  '.ts': 'ts',
  '.tsx': 'tsx',
  '.js': 'js',
  '.jsx': 'jsx',
  '.mjs': 'js',
  '.cjs': 'js',
  '.json': 'json',
  '.md': 'md',
  '.css': 'css',
  '.html': 'html',
  '.vue': 'vue',
  '.py': 'python',
  '.rs': 'rust',
  '.go': 'go',
  '.java': 'java',
  '.sh': 'bash',
  '.ps1': 'powershell',
  '.yml': 'yaml',
  '.yaml': 'yaml',
  '.toml': 'toml',
  '.sql': 'sql',
}

/** 提取 @path 形式的引用，容忍行尾标点。 */
export function findMentions(input: string): string[] {
  const found: string[] = []
  const pattern = /(^|[\s(（[【])@([^\s@，。、；：！？）】」"'`]+)/g
  let match: RegExpExecArray | null
  while ((match = pattern.exec(input)) !== null) {
    const raw = match[2].replace(/[,，。;；:：)）\]】"'`]+$/, '')
    if (!raw || raw === '.' || raw === '..') continue
    if (!found.includes(raw)) found.push(raw)
  }
  return found
}

function isInsideWorkspace(workspace: string, target: string): boolean {
  const rel = relative(workspace, target)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

/**
 * 把 `@src/a.ts` 展开成「原话 + 文件内容块」。
 * 只允许引用工作目录内的文件；每个文件、整体都有字符上限。
 */
export async function expandMentions(
  workspace: string,
  input: string,
  options: MentionOptions = {},
): Promise<MentionResult> {
  const maxFiles = options.maxFiles ?? 5
  const maxFileChars = options.maxFileChars ?? 8_000
  const maxTotalChars = options.maxTotalChars ?? 24_000

  const mentions = findMentions(input)
  if (mentions.length === 0) return { text: input, files: [], dirs: [], missing: [] }

  const blocks: string[] = []
  const files: string[] = []
  const dirs: string[] = []
  const missing: string[] = []
  let total = 0

  for (const mention of mentions.slice(0, maxFiles)) {
    const target = isAbsolute(mention) ? mention : resolve(workspace, mention)
    const rel = relative(workspace, target).split('\\').join('/') || '.'

    if (!isInsideWorkspace(workspace, target) || !existsSync(target)) {
      missing.push(mention)
      continue
    }

    let info
    try {
      info = await stat(target)
    } catch {
      missing.push(mention)
      continue
    }

    if (info.isDirectory()) {
      let entries: string[] = []
      try {
        entries = (await readdir(target)).slice(0, 60)
      } catch {
        missing.push(mention)
        continue
      }
      dirs.push(rel)
      const block = `【引用目录：${rel}】\n${entries.join('\n') || '(空目录)'}`
      if (total + block.length > maxTotalChars) break
      total += block.length
      blocks.push(block)
      continue
    }

    let content = ''
    try {
      content = await readFile(target, 'utf8')
    } catch {
      missing.push(mention)
      continue
    }

    const truncated = content.length > maxFileChars
    if (truncated) content = content.slice(0, maxFileChars)
    const lang = LANG[extname(target).toLowerCase()] ?? ''
    const header = `【引用文件：${rel}】${truncated ? '（已截断）' : ''}`
    const block = `${header}\n\`\`\`${lang}\n${content.replace(/\s+$/, '')}\n\`\`\``
    if (total + block.length > maxTotalChars) {
      blocks.push(`【引用文件：${rel}】（总长度超限，未展开）`)
      continue
    }
    total += block.length
    files.push(rel)
    blocks.push(block)
  }

  const overflow = mentions.length > maxFiles
  const notes: string[] = []
  if (missing.length) notes.push(`（以下引用找不到，已忽略：${missing.join(', ')}）`)
  if (overflow) notes.push(`（一次最多引用 ${maxFiles} 个路径，其余已忽略）`)

  const suffix = blocks.length || notes.length ? `\n\n${[...blocks, ...notes].join('\n\n')}` : ''
  return { text: input + suffix, files, dirs, missing }
}
