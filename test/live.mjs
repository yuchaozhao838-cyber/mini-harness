// 真实链路 live 测试：真实语言服务器 + 真实工具 + 快照回滚 + 确认流程。
// 不依赖模型 API：模型那一层用脚本化的 chat 替代，其余全部走真实实现。
// 环境里没有语言服务器时自动 SKIP（不算失败）。
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Agent } from '../src/agent.ts'
import { diagnoseFiles } from '../src/diagnostics.ts'
import { detectServer } from '../src/lsp.ts'
import { defaultRules } from '../src/permissions.ts'
import { SnapshotStore } from '../src/snapshot.ts'
import { createTools } from '../src/tools.ts'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const demo = join(root, 'workspace', 'ts-demo')
const target = join(demo, 'src', 'live-demo.ts')

const checks = []
function check(name, ok, detail = '') {
  checks.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? `\n      ${String(detail).slice(0, 400)}` : ''}`)
}

const server = detectServer(target, demo)
if (!server) {
  console.log('SKIP  项目里没有语言服务器（先 npm i -D typescript@5 typescript-language-server）')
  process.exit(0)
}

const ORIGINAL = `const total: number = 'not a number'

export function add(a: number, b: number): number {
  return a + b + total + missingHelper()
}
`
const EXPECTED = `const total: number = 123

export function add(a: number, b: number): number {
  return a + b + total
}
`

await mkdir(dirname(target), { recursive: true })
await writeFile(target, ORIGINAL, 'utf8')

const cfg = {
  provider: 'deepseek',
  apiKey: 'unused',
  url: 'http://127.0.0.1:9/v1/chat/completions',
  model: 'scripted',
  system: 's',
  maxSteps: 8,
  tools: true,
  allowShell: false,
  yes: false,
  permissionMode: 'ask',
  rules: defaultRules(),
  projectConfig: null,
  temperature: 0,
  workspace: demo,
  verbose: false,
  contextLimit: 64000,
  autoCompact: false,
  sandbox: 'standard',
  allowOutsideWrites: false,
  autoCheck: true,
  lsp: { command: server.command, args: server.args },
}

const diagnose = async (paths) => {
  const result = await diagnoseFiles(cfg, paths)
  return result.ok ? result.report : result.report
}

const todos = new (await import('../src/todo.ts')).TodoStore()
const tools = createTools(cfg, { todos, diagnose })
const snapshots = new SnapshotStore(demo, 'live-demo')
snapshots.setSession('live-demo')

// 脚本化的模型：读 → 修类型错误 → 主动诊断 → 修未定义函数 → 收尾
const batches = [
  [{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: 'src/live-demo.ts' }) } }],
  [
    {
      id: 'c2',
      type: 'function',
      function: {
        name: 'edit_file',
        arguments: JSON.stringify({ path: 'src/live-demo.ts', old_string: "'not a number'", new_string: '123' }),
      },
    },
  ],
  [{ id: 'c3', type: 'function', function: { name: 'diagnostics', arguments: JSON.stringify({ path: 'src/live-demo.ts' }) } }],
  [
    {
      id: 'c4',
      type: 'function',
      function: {
        name: 'edit_file',
        arguments: JSON.stringify({
          path: 'src/live-demo.ts',
          old_string: 'return a + b + total + missingHelper()',
          new_string: 'return a + b + total',
        }),
      },
    },
  ],
  [],
]

let batchIndex = 0
const chat = async () => {
  const batch = batches[batchIndex++]
  if (!batch || batch.length === 0) return { content: '两处错误都修好了。', toolCalls: [], finishReason: 'stop' }
  return { content: '', toolCalls: batch, finishReason: 'tool_calls' }
}

const agent = new Agent(cfg, tools, undefined, { chat })
const confirms = []
const started = Date.now()
const result = await agent.send(
  '修一下 src/live-demo.ts 里的类型错误',
  {
    onToolStart: (name, summary, risk) => console.log(`  ⚙ ${name} ${risk === 'read' ? '读' : '写'}  ${summary}`),
    onToolEnd: (name, ok) => console.log(`  ⤷ ${ok ? 'ok' : 'fail'} ${name}`),
    confirm: async (question) => {
      confirms.push(question)
      return true
    },
    async onBeforeMutate(name, args) {
      const tool = tools.find((t) => t.spec.function.name === name)
      const abs = tool?.pathOf?.(args)
      if (abs) await snapshots.capture(abs, 1)
    },
  },
)
const elapsed = Date.now() - started

const toolMessages = agent.messages.filter((m) => m.role === 'tool')
const byId = new Map(toolMessages.map((m) => [m.tool_call_id, String(m.content)]))

console.log(`\n--- 一回合 ${elapsed}ms，${result.steps} 步 ---`)
console.log(`最终回答：${result.text}`)

// 断言
const allCalls = agent.messages.filter((m) => m.role === 'assistant').flatMap((m) => m.tool_calls ?? [])
check('每个 tool_call 都有结果消息', allCalls.every((c) => byId.has(c.id)), `${allCalls.length} 调用 / ${toolMessages.length} 结果`)
check('文件被改成预期内容', (await readFile(target, 'utf8')) === EXPECTED, await readFile(target, 'utf8'))
check('两处写操作都走了确认', confirms.length === 2, String(confirms.length))
check('确认里带差异预览', confirms.every((q) => q.includes('live-demo.ts')), confirms.map((q) => q.slice(0, 60)).join(' | '))

const edit1 = byId.get('c2') ?? ''
const diagMid = byId.get('c3') ?? ''
const edit2 = byId.get('c4') ?? ''
check('第一次编辑后自动诊断出剩余错误', edit1.includes("Cannot find name 'missingHelper'"), edit1)
check('主动 diagnostics 也看到同一个错误', diagMid.includes("Cannot find name 'missingHelper'"), diagMid)
check('第二次编辑后自动诊断通过', edit2.includes('诊断通过'), edit2)

const finalCheck = await diagnoseFiles(cfg, [target])
check('最终文件在真实 LSP 下无问题', finalCheck.ok && finalCheck.report.includes('诊断通过'), finalCheck.report)

const undone = await snapshots.undo(1)
check('快照回滚把文件还原', (await readFile(target, 'utf8')) === ORIGINAL, `${JSON.stringify(undone)} / ${await readFile(target, 'utf8')}`)

await rm(target, { force: true })
await rm(join(demo, '.mini-harness'), { recursive: true, force: true })

const failed = checks.filter((c) => !c.ok)
console.log(`\n${checks.length - failed.length}/${checks.length} 通过`)
process.exitCode = failed.length ? 1 : 0
