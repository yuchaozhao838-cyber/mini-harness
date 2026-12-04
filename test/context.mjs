// 项目上下文与自定义命令测试
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadProjectContext, stripProjectContext, withProjectContext } from '../src/context.ts'
import { expandCommand, findCommand, loadCommands } from '../src/commands.ts'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const tmp = join(root, 'test', 'tmp-ctx')
const projectRoot = join(tmp, 'repo')
const workspace = join(projectRoot, 'packages', 'app')

const checks = []
function check(name, ok, detail = '') {
  checks.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? `\n      ${String(detail).slice(0, 300)}` : ''}`)
}

await rm(tmp, { recursive: true, force: true })
await mkdir(workspace, { recursive: true })
await mkdir(join(workspace, '.mini-harness', 'commands'), { recursive: true })

await writeFile(join(projectRoot, 'AGENTS.md'), '# 仓库约定\n所有提交必须通过 npm test。\n')
await writeFile(join(workspace, 'AGENTS.md'), '# 子包说明\n这个包用 TypeScript，不要引入新依赖。\n')
await writeFile(join(workspace, '.mini-harness', 'AGENTS.md'), '# 本机备注\n本地用 pnpm。\n')

// 上下文加载
const ctx = await loadProjectContext(workspace)
check('加载到仓库级 AGENTS.md', ctx.text.includes('所有提交必须通过 npm test'), ctx.text)
check('加载到子包级 AGENTS.md', ctx.text.includes('不要引入新依赖'), ctx.text)
check('加载到 .mini-harness/AGENTS.md', ctx.text.includes('本地用 pnpm'), ctx.text)
check('近的在后（优先级更高）', ctx.text.indexOf('不要引入新依赖') > ctx.text.indexOf('所有提交必须通过'), ctx.text)
check('记录了来源文件', ctx.sources.some((s) => s.path.endsWith('AGENTS.md')), JSON.stringify(ctx.sources))
check('来源路径用 / 分隔', ctx.sources.every((s) => !s.path.includes('\\')), JSON.stringify(ctx.sources))

// 拼接与剥离
const composed = withProjectContext('BASE PROMPT', ctx)
check('拼接后保留基础提示词', composed.startsWith('BASE PROMPT'), composed)
check('拼接后带自动加载标记', composed.includes('项目上下文（自动加载'), composed)
check('剥离后还原基础提示词', stripProjectContext(composed) === 'BASE PROMPT', stripProjectContext(composed))
check('没有上下文时不改动', withProjectContext('BASE', { sources: [], text: '' }) === 'BASE')

// 去重与截断
await writeFile(join(workspace, '.mini-harness', 'AGENTS.md'), '# 本机备注\n本地用 pnpm。\n')
const big = await loadProjectContext(workspace)
check('重复内容不会重复拼接', big.text.split('本地用 pnpm').length - 1 === 1, big.text)

const hugeWorkspace = join(tmp, 'huge')
await mkdir(hugeWorkspace, { recursive: true })
await writeFile(join(hugeWorkspace, 'AGENTS.md'), 'x'.repeat(50_000))
const huge = await loadProjectContext(hugeWorkspace)
check('超长文件被截断', huge.text.length < 20_000 && huge.text.includes('已截断'), huge.text.length)

const empty = await loadProjectContext(join(tmp, 'nope'))
check('没有 AGENTS.md 时返回空', empty.text === '' && empty.sources.length === 0)

// 自定义命令
await writeFile(join(workspace, '.mini-harness', 'commands', 'review.md'), '# 代码审查\n请审查 $ARGUMENTS 这个文件，指出可读性问题。\n')
await writeFile(join(workspace, '.mini-harness', 'commands', 'explain.md'), '解释下面这段代码。\n')
await writeFile(join(workspace, '.mini-harness', 'commands', 'ignore.txt'), '不该被加载\n')

const commands = await loadCommands(workspace)
check('加载 .md 命令', commands.length === 2, JSON.stringify(commands.map((c) => c.name)))
check('忽略非 .md 文件', !commands.some((c) => c.name === 'ignore'), JSON.stringify(commands.map((c) => c.name)))
check('命令名取自文件名', commands.some((c) => c.name === 'review'), JSON.stringify(commands.map((c) => c.name)))
check('描述取自首行并去掉 #', commands.find((c) => c.name === 'review')?.description === '代码审查', JSON.stringify(commands))
check('按名称排序', commands[0].name === 'explain', JSON.stringify(commands.map((c) => c.name)))

const review = findCommand(commands, 'review')
check('findCommand 忽略大小写', Boolean(findCommand(commands, 'REVIEW')))
check('findCommand 容忍前导斜杠', Boolean(findCommand(commands, '/review')))
check('$ARGUMENTS 被替换', expandCommand(review, 'src/a.ts').includes('请审查 src/a.ts 这个文件'), expandCommand(review, 'src/a.ts'))
const explain = findCommand(commands, 'explain')
check('没有占位符时追加参数', expandCommand(explain, 'let x = 1').endsWith('let x = 1'), expandCommand(explain, 'let x = 1'))
check('没有参数时保持原样', expandCommand(explain, '').trim() === '解释下面这段代码。', expandCommand(explain, ''))

await rm(tmp, { recursive: true, force: true })

const failed = checks.filter((c) => !c.ok)
console.log(`\n${checks.length - failed.length}/${checks.length} 通过`)
process.exitCode = failed.length ? 1 : 0
