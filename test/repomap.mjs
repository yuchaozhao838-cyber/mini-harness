// 仓库地图测试：文件遍历、忽略规则、符号抽取、文本压缩、缓存、地图差异。
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  buildRepoMap,
  diffRepoMaps,
  extractSymbols,
  langOf,
  loadRepoMap,
  repoMapCached,
  repoMapText,
  saveRepoMap,
  walkFiles,
} from '../src/repomap.ts'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const ws = join(root, 'test', 'tmp-repomap')

const checks = []
function check(name, ok, detail = '') {
  checks.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? `\n      ${String(detail).slice(0, 400)}` : ''}`)
}

await rm(ws, { recursive: true, force: true })
await mkdir(join(ws, 'src'), { recursive: true })
await mkdir(join(ws, 'test'), { recursive: true })
await mkdir(join(ws, 'node_modules', 'lib'), { recursive: true })
await mkdir(join(ws, 'dist'), { recursive: true })
await mkdir(join(ws, '.mini-harness'), { recursive: true })
await mkdir(join(ws, 'test', 'tmp-fixture'), { recursive: true })
await mkdir(join(ws, 'pkg'), { recursive: true })

await writeFile(
  join(ws, 'package.json'),
  JSON.stringify({ name: 'demo', version: '1.0.0', scripts: { test: 'node --test', build: 'node build.mjs' } }, null, 2),
  'utf8',
)
await writeFile(
  join(ws, 'src', 'core.ts'),
  [
    'export interface Options { verbose: boolean }',
    'export type Mode = "a" | "b"',
    'export const VERSION = "1.0.0"',
    'export class Engine {',
    '  start() {}',
    '}',
    'export async function run(task: string) {',
    '  return task',
    '}',
  ].join('\n'),
  'utf8',
)
await writeFile(join(ws, 'src', 'util.py'), 'def helper(x):\n    return x\n\nclass Tool:\n    pass\n', 'utf8')
await writeFile(join(ws, 'src', 'style.css'), '.a { color: red }\n', 'utf8')
await writeFile(join(ws, 'test', 'core.test.mjs'), "import { run } from '../src/core.ts'\n", 'utf8')
await writeFile(join(ws, 'README.md'), '# demo\n\n说明。\n', 'utf8')
await writeFile(join(ws, 'node_modules', 'lib', 'index.js'), 'export function hidden() {}\n', 'utf8')
await writeFile(join(ws, 'dist', 'bundle.js'), 'export function built() {}\n', 'utf8')
await writeFile(join(ws, '.mini-harness', 'repomap.json'), '{}\n', 'utf8')
await writeFile(join(ws, 'test', 'tmp-fixture', 'junk.js'), 'export function junk() {}\n', 'utf8')
await writeFile(join(ws, 'package-lock.json'), '{}\n', 'utf8')
await writeFile(join(ws, 'src', 'app.min.js'), 'export function minified(){}\n', 'utf8')

// ---------- 文件遍历 ----------
{
  const { files, truncated } = await walkFiles(ws)
  const paths = files.map((file) => file.path)
  check('遍历能列出源码文件', paths.includes('src/core.ts') && paths.includes('src/util.py'), JSON.stringify(paths))
  check('遍历跳过 node_modules', !paths.some((path) => path.startsWith('node_modules/')), JSON.stringify(paths))
  check('遍历跳过 dist', !paths.some((path) => path.startsWith('dist/')), JSON.stringify(paths))
  check('遍历跳过 .mini-harness', !paths.some((path) => path.startsWith('.mini-harness/')), JSON.stringify(paths))
  check('遍历跳过 test/tmp-*', !paths.some((path) => path.includes('tmp-fixture')), JSON.stringify(paths))
  check('遍历跳过锁文件与压缩产物', !paths.includes('package-lock.json') && !paths.includes('src/app.min.js'), JSON.stringify(paths))
  check('遍历结果按路径排序', paths.join(',') === [...paths].sort().join(','), paths.join(','))
  check('文件带语言标记', files.find((file) => file.path === 'src/core.ts')?.lang === 'ts')
  check('默认不截断', truncated === false)

  const capped = await walkFiles(ws, { maxFiles: 2 })
  check('maxFiles 生效并标记截断', capped.files.length === 2 && capped.truncated === true, JSON.stringify(capped.files.map((f) => f.path)))
  const shallow = await walkFiles(ws, { maxDepth: 0 })
  check('maxDepth 生效', shallow.files.every((file) => !file.path.includes('/')), JSON.stringify(shallow.files.map((f) => f.path)))
}

// ---------- 符号抽取 ----------
{
  const text = [
    'export interface Options { a: string }',
    'export type Mode = "x"',
    'export const VERSION = "1"',
    'export class Engine {}',
    'export async function run() {}',
    'function inner() {}',
  ].join('\n')
  const symbols = extractSymbols(text, 'ts')
  const names = symbols.map((item) => `${item.kind}:${item.name}`)
  check('抽到 interface', names.includes('interface:Options'), JSON.stringify(names))
  check('抽到 type', names.includes('type:Mode'), JSON.stringify(names))
  check('抽到 const', names.includes('const:VERSION'), JSON.stringify(names))
  check('抽到 class', names.includes('class:Engine'), JSON.stringify(names))
  check('抽到 function', names.includes('function:run') && names.includes('function:inner'), JSON.stringify(names))
  check('符号带行号', symbols.every((item) => item.line >= 1), JSON.stringify(symbols))

  const py = extractSymbols('def helper(x):\n    return x\n\nclass Tool:\n    pass\n', 'py')
  check('Python 抽到 def 与 class', py.some((s) => s.kind === 'def' && s.name === 'helper') && py.some((s) => s.kind === 'class' && s.name === 'Tool'), JSON.stringify(py))

  const md = extractSymbols('# 标题\n正文\n', 'md')
  check('非代码文件不抽符号', md.length === 0, JSON.stringify(md))
  const limited = extractSymbols(text, 'ts', 2)
  check('符号数受上限约束', limited.length === 2, String(limited.length))
  check('按扩展名认语言', langOf('a.ts') === 'ts' && langOf('a.mjs') === 'js' && langOf('a.py') === 'py' && langOf('a.xyz') === 'other')
}

// ---------- 地图 ----------
let map
{
  map = await buildRepoMap(ws)
  check('地图统计了文件数', map.totals.files > 0, String(map.totals.files))
  check('地图统计了代码行数', map.totals.lines > 0, String(map.totals.lines))
  check('地图统计了语言分布', (map.totals.byLang.ts ?? 0) >= 1 && (map.totals.byLang.py ?? 0) >= 1, JSON.stringify(map.totals.byLang))
  check('地图读到 npm 脚本', map.scripts.test === 'node --test' && map.scripts.build === 'node build.mjs', JSON.stringify(map.scripts))
  check('地图列出测试文件', map.tests.includes('test/core.test.mjs'), JSON.stringify(map.tests))
  const core = map.files.find((file) => file.path === 'src/core.ts')
  check('地图里文件带符号', core.symbols.length >= 4, JSON.stringify(core?.symbols))
  check('地图里文件带行数', core.lines > 0, String(core?.lines))
  check('测试文件被标记', map.files.find((file) => file.path === 'test/core.test.mjs')?.test === true)

  const text = repoMapText(map)
  check('地图文本有总览', text.includes('文件') && text.includes('行'), text.slice(0, 120))
  check('地图文本有脚本', text.includes('npm run test'), text.slice(0, 200))
  check('地图文本列出源码文件', text.includes('src/core.ts'), text.slice(0, 400))
  check('地图文本带符号名', text.includes('Engine') || text.includes('run'), text.slice(0, 400))
  check('地图文本不含依赖目录', !text.includes('node_modules'), text.slice(0, 400))

  const tiny = repoMapText(map, { budgetChars: 120 })
  check('预算小时会截断并说明', tiny.length < text.length && tiny.includes('没列出'), tiny)
  const fewFiles = repoMapText(map, { maxFiles: 2 })
  check('maxFiles 限制列出数量', fewFiles.includes('没列出'), fewFiles)

  const saved = await saveRepoMap(ws, map)
  check('地图落盘', saved.endsWith('repomap.json'))
  const loaded = await loadRepoMap(ws)
  check('地图能读回', loaded?.totals.files === map.totals.files, String(loaded?.totals.files))
}

// ---------- 缓存 ----------
{
  const cached1 = await repoMapCached(ws)
  check('缓存命中同一份地图', cached1.builtAt === map.builtAt || cached1.totals.files === map.totals.files)
  await writeFile(join(ws, 'src', 'extra.ts'), 'export function extra() {}\n', 'utf8')
  const cached2 = await repoMapCached(ws)
  check('缓存未过期时不再重扫', !cached2.files.some((file) => file.path === 'src/extra.ts'), JSON.stringify(cached2.files.map((f) => f.path)))
  const fresh = await repoMapCached(ws, { maxAgeMs: 0 })
  check('maxAge=0 强制重建', fresh.files.some((file) => file.path === 'src/extra.ts'), JSON.stringify(fresh.files.map((f) => f.path)))
  const forced = await repoMapCached(ws, { force: true })
  check('force 重建', forced.files.some((file) => file.path === 'src/extra.ts'))
}

// ---------- 地图差异 ----------
{
  const before = await buildRepoMap(ws)
  await writeFile(join(ws, 'src', 'extra.ts'), 'export function extra() {}\nexport function extra2() {}\n', 'utf8')
  await writeFile(join(ws, 'src', 'new.ts'), 'export const n = 1\n', 'utf8')
  await rm(join(ws, 'src', 'style.css'))
  const after = await buildRepoMap(ws)
  const diff = diffRepoMaps(before, after)
  check('差异：新增文件', diff.added.includes('src/new.ts'), JSON.stringify(diff.added))
  check('差异：删除文件', diff.removed.includes('src/style.css'), JSON.stringify(diff.removed))
  check('差异：改动文件', diff.changed.includes('src/extra.ts'), JSON.stringify(diff.changed))
}

await rm(ws, { recursive: true, force: true })
const failed = checks.filter((item) => !item.ok)
console.log(`\n${checks.length - failed.length}/${checks.length} 通过`)
process.exitCode = failed.length ? 1 : 0
