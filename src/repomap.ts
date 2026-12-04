// 仓库地图：扫描工作区，抽出文件清单与顶层符号，压成一小段文本喂给模型。
// 零依赖（只用 node: 内置模块），地图缓存到 .mini-harness/repomap.json。
import { existsSync } from 'node:fs'
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { extname, join, relative, resolve } from 'node:path'

export type Lang = 'ts' | 'js' | 'py' | 'json' | 'md' | 'css' | 'html' | 'yaml' | 'sh' | 'other'

export interface SymbolInfo {
  name: string
  kind: string
  line: number
}

export interface FileInfo {
  path: string
  lang: Lang
  bytes: number
  lines: number
  symbols: SymbolInfo[]
  test: boolean
}

export interface RepoMap {
  root: string
  builtAt: string
  files: FileInfo[]
  scripts: Record<string, string>
  tests: string[]
  totals: { files: number; bytes: number; lines: number; byLang: Record<string, number> }
  truncated: boolean
}

export interface WalkOptions {
  maxFiles?: number
  maxDepth?: number
  maxFileBytes?: number
}

/** 不进入的目录：依赖、产物、缓存、我们自己的运行记录。 */
const IGNORE_DIRS = new Set([
  'node_modules',
  '.git',
  '.hg',
  '.svn',
  'dist',
  'build',
  'out',
  'coverage',
  '.next',
  '.nuxt',
  '.cache',
  '.turbo',
  '.venv',
  'venv',
  'env',
  '__pycache__',
  '.mypy_cache',
  '.pytest_cache',
  '.mini-harness',
  '.idea',
  '.vscode',
  'target',
  'vendor',
  'tmp',
  '.tmp',
])

/** 不统计的文件：锁文件、压缩产物、二进制/大文件。 */
const IGNORE_FILES = [/^package-lock\.json$/i, /^pnpm-lock\.yaml$/i, /^yarn\.lock$/i, /\.min\.(js|css)$/i, /\.map$/i, /^\.DS_Store$/]

const LANG_BY_EXT: Record<string, Lang> = {
  '.ts': 'ts',
  '.tsx': 'ts',
  '.mts': 'ts',
  '.cts': 'ts',
  '.js': 'js',
  '.jsx': 'js',
  '.mjs': 'js',
  '.cjs': 'js',
  '.py': 'py',
  '.json': 'json',
  '.md': 'md',
  '.css': 'css',
  '.html': 'html',
  '.htm': 'html',
  '.yml': 'yaml',
  '.yaml': 'yaml',
  '.sh': 'sh',
  '.ps1': 'sh',
}

/** 认语言的扩展名（其余文件只计数、不读内容）。 */
const TEXT_LANGS = new Set<Lang>(['ts', 'js', 'py', 'json', 'md', 'css', 'html', 'yaml', 'sh'])

export function langOf(file: string): Lang {
  return LANG_BY_EXT[extname(file).toLowerCase()] ?? 'other'
}

function ignoredFile(name: string): boolean {
  return IGNORE_FILES.some((pattern) => pattern.test(name))
}

/**
 * 遍历工作区文件（跳过依赖/产物/缓存）。
 * 返回相对路径（正斜杠）、大小与语言，按路径排序，保证结果可复现。
 */
export async function walkFiles(
  workspace: string,
  options: WalkOptions = {},
): Promise<{ files: { path: string; bytes: number; lang: Lang }[]; truncated: boolean }> {
  const maxFiles = options.maxFiles ?? 600
  const maxDepth = options.maxDepth ?? 8
  const maxFileBytes = options.maxFileBytes ?? 512 * 1024
  const root = resolve(workspace)
  const out: { path: string; bytes: number; lang: Lang }[] = []
  let truncated = false

  const visit = async (dir: string, depth: number, prefix: string): Promise<void> => {
    if (depth > maxDepth) {
      truncated = true
      return
    }
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const entry of entries) {
      if (out.length >= maxFiles) {
        truncated = true
        return
      }
      if (entry.isDirectory()) {
        if (IGNORE_DIRS.has(entry.name)) continue
        const childRel = prefix ? `${prefix}/${entry.name}` : entry.name
        // 测试用的临时目录（test/tmp-*、tmp-*）不进地图
        if (/^(?:test\/)?tmp-/.test(childRel)) continue
        await visit(join(dir, entry.name), depth + 1, childRel)
        continue
      }
      if (!entry.isFile()) continue
      if (ignoredFile(entry.name)) continue
      const abs = join(dir, entry.name)
      let info
      try {
        info = await stat(abs)
      } catch {
        continue
      }
      if (info.size > maxFileBytes) continue
      const rel = relative(root, abs).replace(/\\/g, '/')
      if (!rel || rel.startsWith('..')) continue
      out.push({ path: rel, bytes: info.size, lang: langOf(rel) })
    }
  }

  await visit(root, 0, '')
  out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  return { files: out, truncated }
}

const SYMBOL_RULES: { re: RegExp; kind: string; group?: number }[] = [
  { re: /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/, kind: 'function' },
  { re: /^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/, kind: 'class' },
  { re: /^\s*(?:export\s+)?interface\s+([A-Za-z_$][\w$]*)/, kind: 'interface' },
  { re: /^\s*(?:export\s+)?type\s+([A-Za-z_$][\w$]*)\s*[=<]/, kind: 'type' },
  { re: /^\s*(?:export\s+)?enum\s+([A-Za-z_$][\w$]*)/, kind: 'enum' },
  { re: /^\s*(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*[=:]/, kind: 'const' },
  { re: /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)/, kind: 'def' },
]

/** 从一段源码里抽顶层符号（行级正则，够用且零依赖）。 */
export function extractSymbols(text: string, lang: Lang, max = 40): SymbolInfo[] {
  if (!TEXT_LANGS.has(lang) || (lang !== 'ts' && lang !== 'js' && lang !== 'py')) return []
  const symbols: SymbolInfo[] = []
  const lines = text.split('\n')
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]
    if (line.length > 400) continue
    for (const rule of SYMBOL_RULES) {
      const match = rule.re.exec(line)
      if (!match) continue
      // def 规则只对 Python 生效，class/function 对两种语言都成立
      if (rule.kind === 'def' && lang !== 'py') continue
      symbols.push({ name: match[1], kind: rule.kind, line: index + 1 })
      if (symbols.length >= max) return symbols
      break
    }
  }
  return symbols
}

function isTestFile(path: string): boolean {
  return /(^|\/)(test|tests|__tests__|spec)\//.test(path) || /\.(test|spec)\.[a-z]+$/i.test(path)
}

/** 构建仓库地图。每次都重新扫描（快），缓存由 repoMapCached 负责。 */
export async function buildRepoMap(workspace: string, options: WalkOptions & { maxSymbolsPerFile?: number } = {}): Promise<RepoMap> {
  const root = resolve(workspace)
  const { files, truncated } = await walkFiles(root, options)
  const maxSymbols = options.maxSymbolsPerFile ?? 30
  const infos: FileInfo[] = []
  let bytes = 0
  let lines = 0
  const byLang: Record<string, number> = {}

  for (const file of files) {
    let text = ''
    let fileLines = 0
    if (file.lang === 'ts' || file.lang === 'js' || file.lang === 'py') {
      try {
        text = await readFile(join(root, file.path), 'utf8')
        fileLines = text.split('\n').length
      } catch {
        /* 读不出来就只记大小 */
      }
    } else if (file.lang === 'json' || file.lang === 'md' || file.lang === 'yaml') {
      try {
        text = await readFile(join(root, file.path), 'utf8')
        fileLines = text.split('\n').length
      } catch {
        /* 同上 */
      }
    }
    const symbols = text ? extractSymbols(text, file.lang, maxSymbols) : []
    bytes += file.bytes
    lines += fileLines
    byLang[file.lang] = (byLang[file.lang] ?? 0) + 1
    infos.push({ path: file.path, lang: file.lang, bytes: file.bytes, lines: fileLines, symbols, test: isTestFile(file.path) })
  }

  let scripts: Record<string, string> = {}
  const pkgPath = join(root, 'package.json')
  if (existsSync(pkgPath)) {
    try {
      let text = await readFile(pkgPath, 'utf8')
      if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
      scripts = (JSON.parse(text) as { scripts?: Record<string, string> }).scripts ?? {}
    } catch {
      /* package.json 坏了就不记脚本 */
    }
  }

  return {
    root,
    builtAt: new Date().toISOString(),
    files: infos,
    scripts,
    tests: infos.filter((file) => file.test).map((file) => file.path),
    totals: { files: infos.length, bytes, lines, byLang },
    truncated,
  }
}

export function repoMapFile(workspace: string): string {
  return join(workspace, '.mini-harness', 'repomap.json')
}

export async function saveRepoMap(workspace: string, map: RepoMap): Promise<string> {
  const path = repoMapFile(workspace)
  await mkdir(join(workspace, '.mini-harness'), { recursive: true })
  await writeFile(path, `${JSON.stringify(map, null, 2)}\n`, 'utf8')
  return path
}

export async function loadRepoMap(workspace: string): Promise<RepoMap | null> {
  try {
    const text = await readFile(repoMapFile(workspace), 'utf8')
    return JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text) as RepoMap
  } catch {
    return null
  }
}

/** 取缓存地图；太旧（默认 5 分钟）或不存在就重建。 */
export async function repoMapCached(workspace: string, options: { maxAgeMs?: number; force?: boolean } & WalkOptions = {}): Promise<RepoMap> {
  const maxAge = options.maxAgeMs ?? 5 * 60_000
  if (!options.force) {
    const cached = await loadRepoMap(workspace)
    if (cached) {
      const age = Date.now() - Date.parse(cached.builtAt)
      if (Number.isFinite(age) && age >= 0 && age < maxAge) return cached
    }
  }
  const map = await buildRepoMap(workspace, options)
  await saveRepoMap(workspace, map).catch(() => undefined)
  return map
}

/**
 * 把地图压成一段给模型看的文本。
 * 优先展示：有符号的源码文件 > 测试 > 其他；预算用完就截断，并说明还有多少文件。
 */
export function repoMapText(map: RepoMap, options: { budgetChars?: number; maxFiles?: number } = {}): string {
  const budget = options.budgetChars ?? 3_500
  const maxFiles = options.maxFiles ?? 60
  const lines: string[] = []
  const langSummary = Object.entries(map.totals.byLang)
    .sort((a, b) => b[1] - a[1])
    .map(([lang, count]) => `${lang} ${count}`)
    .join(' · ')
  lines.push(`文件 ${map.totals.files} 个 · 代码约 ${map.totals.lines} 行${map.truncated ? '（已截断）' : ''}${langSummary ? ` · ${langSummary}` : ''}`)

  const scriptNames = Object.keys(map.scripts)
  if (scriptNames.length > 0) {
    lines.push('脚本：' + scriptNames.map((name) => `npm run ${name}`).join('、'))
  }
  if (map.tests.length > 0) {
    lines.push(`测试文件：${map.tests.slice(0, 8).join('、')}${map.tests.length > 8 ? ` 等 ${map.tests.length} 个` : ''}`)
  }

  const ranked = [...map.files].sort((a, b) => score(b) - score(a))
  const shown: string[] = []
  let used = lines.join('\n').length
  let skipped = 0
  for (const file of ranked) {
    if (shown.length >= maxFiles) {
      skipped += 1
      continue
    }
    const symbols = file.symbols.length > 0 ? `: ${file.symbols.slice(0, 12).map((item) => item.name).join(', ')}${file.symbols.length > 12 ? ' …' : ''}` : ''
    const row = `- ${file.path}${file.lines ? ` (${file.lines} 行)` : ''}${symbols}`
    if (used + row.length + 1 > budget) {
      skipped += 1
      continue
    }
    used += row.length + 1
    shown.push(row)
  }
  lines.push(...shown)
  if (skipped > 0) lines.push(`…… 还有 ${skipped} 个文件没列出（用 read_file 按需看）`)
  return lines.join('\n')
}

/** 排序权重：入口/源码优先，测试次之，文档最后。 */
function score(file: FileInfo): number {
  let value = file.symbols.length
  if (file.test) value += 2
  if (/^(src|lib|app|packages)\//.test(file.path)) value += 6
  if (/^(index|main|app|cli)\.(ts|js|mjs|py)$/.test(file.path)) value += 8
  if (file.lang === 'md' || file.lang === 'json' || file.lang === 'css') value -= 3
  if (file.lang === 'other') value -= 6
  return value
}

/** 两版地图的差异（文件增删改），用于「地图过期」提示。 */
export function diffRepoMaps(prev: RepoMap, next: RepoMap): { added: string[]; removed: string[]; changed: string[] } {
  const before = new Map(prev.files.map((file) => [file.path, file]))
  const after = new Map(next.files.map((file) => [file.path, file]))
  const added: string[] = []
  const removed: string[] = []
  const changed: string[] = []
  for (const [path, file] of after) {
    const old = before.get(path)
    if (!old) added.push(path)
    else if (old.bytes !== file.bytes || old.symbols.length !== file.symbols.length) changed.push(path)
  }
  for (const path of before.keys()) if (!after.has(path)) removed.push(path)
  return { added: added.sort(), removed: removed.sort(), changed: changed.sort() }
}
