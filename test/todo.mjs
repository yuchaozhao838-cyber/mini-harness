// 待办清单测试：规整、存储、工具、以及和 agent 的联动。
import { spawn } from 'node:child_process'
import { mkdir, rm } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { normalizeTodos, TodoStore } from '../src/todo.ts'
import { createTools } from '../src/tools.ts'
import { Agent } from '../src/agent.ts'
import { defaultRules } from '../src/permissions.ts'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const ws = join(root, 'test', 'tmp-todo')

const checks = []
function check(name, ok, detail = '') {
  checks.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? `\n      ${String(detail).slice(0, 300)}` : ''}`)
}

// normalizeTodos
const normalized = normalizeTodos([
  { content: '  A  ', status: 'completed' },
  { content: '', status: 'pending' },
  { content: 'B', status: 'bogus' },
  { nope: 1 },
  'string',
])
check('过滤空内容与非法项', normalized.length === 2, JSON.stringify(normalized))
check('未知状态回落 pending', normalized[1].status === 'pending', JSON.stringify(normalized))
check('内容去空白', normalized[0].content === 'A', JSON.stringify(normalized))
check('非数组返回空', normalizeTodos('x').length === 0 && normalizeTodos(null).length === 0)

const long = normalizeTodos([{ content: 'x'.repeat(500), status: 'pending' }])
check('超长内容被截断', long[0].content.length === 200, long[0].content.length)

const many = normalizeTodos(Array.from({ length: 50 }, (_, i) => ({ content: `t${i}`, status: 'pending' })))
check('条数上限 30', many.length === 30, many.length)

// TodoStore
const store = new TodoStore()
check('初始为空', store.isEmpty && store.counts.total === 0)
store.set(normalizeTodos([
  { content: '读代码', status: 'completed' },
  { content: '改实现', status: 'in_progress' },
  { content: '跑测试', status: 'pending' },
]))
check('计数正确', store.counts.total === 3 && store.counts.completed === 1 && store.counts.inProgress === 1, JSON.stringify(store.counts))
const text = store.toText()
check('渲染带三种符号', text.includes('●') && text.includes('◐') && text.includes('○'), text)
check('渲染带进度', text.includes('待办 1/3'), text)
check('revision 递增', store.revision === 1)
store.set([])
check('清空后文本正确', store.toText() === '待办已清空。', store.toText())

// 工具
const cfg = {
  provider: 'mock',
  apiKey: 'x',
  url: 'mock://',
  model: 'm',
  system: 's',
  maxSteps: 5,
  tools: true,
  allowShell: false,
  yes: false,
  permissionMode: 'ask',
  rules: defaultRules(),
  projectConfig: null,
  temperature: 0,
  workspace: ws,
  verbose: false,
}
await mkdir(ws, { recursive: true })
const shared = new TodoStore()
const tools = createTools(cfg, { todos: shared })
const tool = tools.find((t) => t.spec.function.name === 'todo_write')
check('todo_write 已注册', Boolean(tool))
check('todo_write 是只读风险（不触发确认）', tool.risk === 'read')
const output = await tool.run(
  { items: [{ content: '一', status: 'completed' }, { content: '二', status: 'pending' }] },
  {},
)
check('工具写入共享 store', shared.counts.total === 2 && shared.counts.completed === 1, JSON.stringify(shared.counts))
check('工具返回清单文本', output.includes('待办 1/2'), output)
check('summary 反映进度', tool.summary({ items: [{ content: '一', status: 'completed' }, { content: '二', status: 'pending' }] }).includes('1'), tool.summary({ items: [] }))

let threw = false
try {
  await tool.run({ items: [] }, {})
} catch {
  threw = true
}
check('空数组报错', threw)

// 与 agent 联动
function startFake(mode) {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, ['test/fake-server.mjs'], { cwd: root, env: { ...process.env, FAKE_MODE: mode } })
    let buf = ''
    const timer = setTimeout(() => fail(new Error('假服务启动超时')), 6000)
    child.stdout.on('data', (d) => {
      buf += d.toString()
      const m = buf.match(/PORT=(\d+)/)
      if (m) {
        clearTimeout(timer)
        done({ child, port: Number(m[1]) })
      }
    })
  })
}

{
  const { child, port } = await startFake('todo')
  const agentTodos = new TodoStore()
  const agentCfg = {
    ...cfg,
    provider: 'deepseek',
    apiKey: 'test-key',
    url: `http://127.0.0.1:${port}/v1/chat/completions`,
    model: 'fake-model',
    yes: true,
  }
  const agent = new Agent(agentCfg, createTools(agentCfg, { todos: agentTodos }))
  const result = await agent.send('拆个任务')
  check('agent 调用后待办被写入', agentTodos.counts.total === 3, JSON.stringify(agentTodos.items))
  check('agent 收到最终回答', result.text.includes('计划列好了'), result.text)
  child.kill()
}

await rm(ws, { recursive: true, force: true })

const failed = checks.filter((c) => !c.ok)
console.log(`\n${checks.length - failed.length}/${checks.length} 通过`)
process.exitCode = failed.length ? 1 : 0
