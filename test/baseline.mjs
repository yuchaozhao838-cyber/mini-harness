// 基线测试：文件指纹快照、改动对比、范围匹配、改动描述。
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  captureBaseline,
  describeChanges,
  diffBaseline,
  existsInBaseline,
  globToRegExp,
  matchScope,
} from '../src/baseline.ts'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const ws = join(root, 'test', 'tmp-baseline')

const checks = []
function check(name, ok, detail = '') {
  checks.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? `\n      ${String(detail).slice(0, 400)}` : ''}`)
}

async function reset() {
  await rm(ws, { recursive: true, force: true })
  await mkdir(join(ws, 'src'), { recursive: true })
  await writeFile(join(ws, 'src', 'a.ts'), 'export const a = 1\n', 'utf8')
  await writeFile(join(ws, 'README.md'), '# demo\n', 'utf8')
  await writeFile(join(ws, 'package.json'), '{ "name": "demo" }\n', 'utf8')
}

// ---------- 快照 ----------
{
  await reset()
  const snapshot = await captureBaseline(ws)
  const paths = snapshot.files.map((file) => file.path)
  check('快照包含源码文件', paths.includes('src/a.ts'), JSON.stringify(paths))
  check('快照包含文档', paths.includes('README.md'), JSON.stringify(paths))
  check('快照带哈希', snapshot.files.every((file) => /^[0-9a-f]{16}$/.test(file.hash)), JSON.stringify(snapshot.files[0]))
  check('快照带行数', snapshot.files.find((file) => file.path === 'src/a.ts')?.lines === 2, JSON.stringify(snapshot.files))
  check('没有 git 时 gitHead 为空', snapshot.gitHead === undefined, String(snapshot.gitHead))
  check('快照带时间戳', Number.isFinite(Date.parse(snapshot.at)), snapshot.at)

  // 伪造一个 git 仓库头，验证能读出来
  await mkdir(join(ws, '.git', 'refs', 'heads'), { recursive: true })
  await writeFile(join(ws, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8')
  await writeFile(join(ws, '.git', 'refs', 'heads', 'main'), 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678\n', 'utf8')
  const withGit = await captureBaseline(ws)
  check('能读出 git 提交号', withGit.gitHead === 'a1b2c3d4e5f6', String(withGit.gitHead))
  check('git 目录本身不进快照', !withGit.files.some((file) => file.path.startsWith('.git/')), JSON.stringify(withGit.files.map((f) => f.path)))

  const small = await captureBaseline(ws, { maxFiles: 2 })
  check('maxFiles 生效并标记截断', small.files.length === 2 && small.truncated === true, JSON.stringify(small.files.map((f) => f.path)))
}

// ---------- 改动对比 ----------
{
  await reset()
  const snapshot = await captureBaseline(ws)
  await writeFile(join(ws, 'src', 'a.ts'), 'export const a = 2\n', 'utf8') // 修改
  await writeFile(join(ws, 'src', 'b.ts'), 'export const b = 1\n', 'utf8') // 新增
  await rm(join(ws, 'README.md')) // 删除
  const changes = await diffBaseline(snapshot, ws)
  check('对比：识别修改', changes.modified.includes('src/a.ts'), JSON.stringify(changes))
  check('对比：识别新增', changes.added.includes('src/b.ts'), JSON.stringify(changes))
  check('对比：识别删除', changes.deleted.includes('README.md'), JSON.stringify(changes))
  check('对比：all 合并三类', changes.all.length === 3, JSON.stringify(changes.all))
  check('对比：没改的文件不出现', !changes.all.includes('package.json'), JSON.stringify(changes.all))

  const same = await diffBaseline(await captureBaseline(ws), ws)
  check('对比：没有改动时为空', same.all.length === 0, JSON.stringify(same))
  check('describeChanges 说清楚没改动', describeChanges(same) === '没有文件改动', describeChanges(same))
  check('describeChanges 汇总数量', describeChanges(changes).includes('新增 1') && describeChanges(changes).includes('修改 1'), describeChanges(changes))
}

// ---------- 通配符 ----------
{
  const cases = [
    ['src/**', 'src/a.ts', true],
    ['src/**', 'src/deep/b.ts', true],
    ['src/**', 'test/a.mjs', false],
    ['*.md', 'README.md', true],
    ['*.md', 'docs/README.md', false],
    ['test/*.mjs', 'test/a.mjs', true],
    ['test/*.mjs', 'test/sub/a.mjs', false],
    ['**/*.ts', 'src/a.ts', true],
    ['a?c.js', 'abc.js', true],
    ['a?c.js', 'ac.js', false],
    ['src/*/x.ts', 'src/one/x.ts', true],
    ['src/*/x.ts', 'src/one/two/x.ts', false],
    ['./src/**', 'src/a.ts', true],
  ]
  let ok = true
  const bad = []
  for (const [pattern, file, expected] of cases) {
    const actual = globToRegExp(pattern).test(file)
    if (actual !== expected) {
      ok = false
      bad.push(`${pattern} vs ${file} = ${actual}`)
    }
  }
  check('通配符匹配规则正确', ok, bad.join('; '))

  const scoped = matchScope(['src/a.ts', 'src/deep/b.ts', 'test/a.mjs'], ['src/**'])
  check('范围匹配：范围内', scoped.inside.join(',') === 'src/a.ts,src/deep/b.ts', JSON.stringify(scoped))
  check('范围匹配：范围外', scoped.outside.join(',') === 'test/a.mjs', JSON.stringify(scoped))
  const unlimited = matchScope(['anything.txt'], [])
  check('空 scope 不限制', unlimited.outside.length === 0 && unlimited.inside.length === 1, JSON.stringify(unlimited))
  const winPath = matchScope(['src\\a.ts'], ['src/**'])
  check('反斜杠路径也能匹配', winPath.inside.length === 1, JSON.stringify(winPath))
}

// ---------- 其他 ----------
{
  await reset()
  const snapshot = await captureBaseline(ws)
  check('existsInBaseline：命中已有文件', existsInBaseline(snapshot, 'src/a.ts') === true)
  check('existsInBaseline：未命中新文件', existsInBaseline(snapshot, 'src/nope.ts') === false)

  // 依赖与产物不进快照
  await mkdir(join(ws, 'node_modules', 'x'), { recursive: true })
  await writeFile(join(ws, 'node_modules', 'x', 'i.js'), 'export const x = 1\n', 'utf8')
  await mkdir(join(ws, 'dist'), { recursive: true })
  await writeFile(join(ws, 'dist', 'b.js'), 'export const b = 1\n', 'utf8')
  const filtered = await captureBaseline(ws)
  check('快照跳过 node_modules 与 dist', !filtered.files.some((file) => file.path.startsWith('node_modules/') || file.path.startsWith('dist/')), JSON.stringify(filtered.files.map((f) => f.path)))
}

await rm(ws, { recursive: true, force: true })
const failed = checks.filter((item) => !item.ok)
console.log(`\n${checks.length - failed.length}/${checks.length} 通过`)
process.exitCode = failed.length ? 1 : 0
