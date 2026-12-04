// 工具层单元测试：直接 import src/tools.ts，不需要模型和 API key。
// 运行：node test/tools.mjs
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createTools } from '../src/tools.ts'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const ws = join(root, 'test', 'tmp-ws')

await rm(ws, { recursive: true, force: true })
await mkdir(join(ws, 'src', 'deep'), { recursive: true })
await writeFile(join(ws, 'src', 'a.ts'), 'export const a = 1\nconst dup = "same"\nconst dup2 = "same"\n')
await writeFile(join(ws, 'src', 'deep', 'b.ts'), 'export function hello() {\n  return "world"\n}\n')
await writeFile(join(ws, 'notes.md'), '# notes\nTODO: write tests\n')

const cfg = {
  provider: 'mock',
  apiKey: 'x',
  url: 'mock://',
  model: 'm',
  system: 's',
  maxSteps: 5,
  tools: true,
  allowShell: false,
  yes: true,
  temperature: 0,
  workspace: ws,
  verbose: false,
}

const tools = createTools(cfg)
const get = (name) => {
  const tool = tools.find((t) => t.spec.function.name === name)
  if (!tool) throw new Error(`工具不存在：${name}`)
  return tool
}
const allow = {}

const checks = []
function check(name, ok, detail = '') {
  checks.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? `\n      ${String(detail).slice(0, 300)}` : ''}`)
}
async function expectError(name, fn, pattern) {
  try {
    await fn()
    check(name, false, '预期抛错但没有')
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    check(name, pattern ? pattern.test(msg) : true, msg)
  }
}

// read_file
const read = await get('read_file').run({ path: 'src/a.ts' }, allow)
check('read_file 带行号', /1 \| export const a = 1/.test(read), read)
const readLimited = await get('read_file').run({ path: 'src/a.ts', limit: 2 }, allow)
check('read_file 截断时显示总行数', /共 4 行/.test(readLimited) && !readLimited.includes('dup2'), readLimited)
const offset = await get('read_file').run({ path: 'src/a.ts', offset: 2, limit: 1 }, allow)
check('read_file 支持 offset/limit', /2 \| const dup/.test(offset) && !offset.includes('export const a'), offset)

// list_dir
const list = await get('list_dir').run({ path: '.' }, allow)
check('list_dir 目录带斜杠且排前面', list.startsWith('src/'), list)

// glob
const globbed = await get('glob').run({ pattern: '**/*.ts' }, allow)
check('glob 递归匹配', globbed.includes('src/a.ts') && globbed.includes('src/deep/b.ts'), globbed)
const globShort = await get('glob').run({ pattern: '*.md' }, allow)
check('glob 无斜杠模式自动全目录', globShort.includes('notes.md'), globShort)
const globNone = await get('glob').run({ pattern: '**/*.rs' }, allow)
check('glob 无匹配给出提示', /没有匹配/.test(globNone), globNone)

// grep
const grepped = await get('grep').run({ pattern: 'world' }, allow)
check('grep 返回 文件:行号', /src\/deep\/b\.ts:2:/.test(grepped.replace(/\\/g, '/')), grepped)
const greppedInclude = await get('grep').run({ pattern: 'TODO', include: '*.md' }, allow)
check('grep include 过滤生效', greppedInclude.includes('notes.md') && !greppedInclude.includes('.ts'), greppedInclude)
const greppedMiss = await get('grep').run({ pattern: 'zzzz-not-here' }, allow)
check('grep 无匹配给出提示', /没有匹配/.test(greppedMiss), greppedMiss)
await expectError('grep 非法正则报错', () => get('grep').run({ pattern: '([' }, allow), /正则不合法/)

// write_file
const wrote = await get('write_file').run({ path: 'out/new/deep.txt', content: 'hello\nworld' }, allow)
check('write_file 自动建目录', wrote.includes('已新建') && existsSync(join(ws, 'out', 'new', 'deep.txt')), wrote)
check('write_file 内容正确', (await readFile(join(ws, 'out', 'new', 'deep.txt'), 'utf8')) === 'hello\nworld')
const overwrite = await get('write_file').run({ path: 'out/new/deep.txt', content: 'x' }, allow)
check('write_file 覆盖时提示已覆盖', overwrite.includes('已覆盖'), overwrite)

// edit_file
const edited = await get('edit_file').run(
  { path: 'src/deep/b.ts', old_string: 'return "world"', new_string: 'return "there"' },
  allow,
)
check('edit_file 精确替换', edited.includes('已修改') && (await readFile(join(ws, 'src/deep/b.ts'), 'utf8')).includes('"there"'), edited)
await expectError('edit_file 找不到原文时报错', () => get('edit_file').run({ path: 'src/a.ts', old_string: 'nope' }, allow), /没有找到/)
await expectError('edit_file 多处匹配时要求更精确', () => get('edit_file').run({ path: 'src/a.ts', old_string: 'same' }, allow), /出现了 2 次/)
const editedAll = await get('edit_file').run(
  { path: 'src/a.ts', old_string: 'same', new_string: 'changed', replace_all: true },
  allow,
)
check('edit_file replace_all 生效', editedAll.includes('替换 2 处') && !(await readFile(join(ws, 'src/a.ts'), 'utf8')).includes('same'), editedAll)

// run_command 默认不注册
check('默认不注册 run_command', !tools.some((t) => t.spec.function.name === 'run_command'))
const shellTools = createTools({ ...cfg, allowShell: true })
const shell = shellTools.find((t) => t.spec.function.name === 'run_command')
check('--allow-shell 后注册 run_command', Boolean(shell))
const echoed = await shell.run({ command: 'echo hi-from-shell' }, allow)
check('run_command 能执行并回传输出', echoed.includes('hi-from-shell'), echoed)
const failed = await shell.run({ command: 'node -e "process.exit(3)"' }, allow)
check('run_command 带退出码', /退出码 3/.test(failed), failed)

// 越界路径不会被静默改写
const abs = await get('read_file').run({ path: join(ws, 'notes.md') }, allow)
check('绝对路径可用', abs.includes('TODO'), abs)

await rm(ws, { recursive: true, force: true })

const failedChecks = checks.filter((c) => !c.ok)
console.log(`\n${checks.length - failedChecks.length}/${checks.length} 通过`)
process.exitCode = failedChecks.length ? 1 : 0
