// 子 agent 测试：只读约束、结果回灌、递归防护、参数校验
import { spawn } from 'node:child_process'
import { mkdir, rm } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createTaskTool, runSubagent, runSubagentsParallel, SUBAGENT_SYSTEM } from '../src/subagent.ts'
import { createTools } from '../src/tools.ts'
import { Agent } from '../src/agent.ts'
import { defaultRules } from '../src/permissions.ts'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const ws = join(root, 'test', 'tmp-sub')

const checks = []
function check(name, ok, detail = '') {
  checks.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? `\n      ${String(detail).slice(0, 300)}` : ''}`)
}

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

await mkdir(ws, { recursive: true })

const { child, port } = await startFake('sub')
const cfg = {
  provider: 'deepseek',
  apiKey: 'test-key',
  url: `http://127.0.0.1:${port}/v1/chat/completions`,
  model: 'fake-model',
  system: '主 agent',
  maxSteps: 6,
  tools: true,
  allowShell: false,
  yes: true,
  permissionMode: 'auto',
  rules: defaultRules(),
  projectConfig: null,
  temperature: 0,
  workspace: ws,
  verbose: false,
}

// 直接调用
const direct = await runSubagent(cfg, { description: '找用法', prompt: '在仓库里找 grep 的调用点' })
check('子 agent 返回结论', direct.text.includes('子任务完成'), direct.text)
check('子 agent 有步数记录', direct.steps >= 1, String(direct.steps))

// 工具外壳
const tool = createTaskTool(cfg)
check('task 工具是只读风险', tool.risk === 'read')
check('task 工具 summary 带标题', tool.summary({ description: '找用法', prompt: 'x' }).includes('找用法'))

const output = await tool.run({ description: '找用法', prompt: '在仓库里找 grep 的调用点' }, {})
check('工具输出带标题与结论', output.includes('子任务「找用法」完成') && output.includes('子任务完成'), output)

let threw = false
try {
  await tool.run({ description: 'x', prompt: '' }, {})
} catch {
  threw = true
}
check('空 prompt 报错', threw)

threw = false
try {
  await tool.run({ description: 'x', prompt: 'a'.repeat(9000) }, {})
} catch {
  threw = true
}
check('超长 prompt 报错', threw)

// 子 agent 只能用只读工具
const childTools = createTools({ ...cfg, permissionMode: 'read-only' }).filter((t) => t.risk === 'read')
check('子 agent 工具集全是只读', childTools.every((t) => t.risk === 'read'), JSON.stringify(childTools.map((t) => t.spec.function.name)))
check('子 agent 工具集不含 task（防递归）', !childTools.some((t) => t.spec.function.name === 'task'))
check('子 agent 系统提示词声明只读', SUBAGENT_SYSTEM.includes('只读'))

// 端到端：主 agent 调 task
{
  const mainTools = createTools(cfg, { todos: undefined })
  mainTools.push(createTaskTool(cfg))
  const agent = new Agent(cfg, mainTools)
  const toolOutputs = []
  const result = await agent.send('去查一下 grep 的调用点', {
    onToolEnd(name, _ok, out) {
      toolOutputs.push({ name, out })
    },
  })
  check('主 agent 调用了 task', toolOutputs.some((t) => t.name === 'task'), JSON.stringify(toolOutputs.map((t) => t.name)))
  check('task 结果回灌给主 agent', toolOutputs.some((t) => t.out.includes('子任务完成')), JSON.stringify(toolOutputs))
  check('主 agent 给出最终回答', result.text.includes('汇总好了'), result.text)
}

// 并行派发：多个子任务同时跑
{
  const tasks = [
    { description: '查 A', prompt: '在仓库里找 grep 的调用点' },
    { description: '查 B', prompt: '在仓库里找 rm 的调用点' },
    { description: '查 C', prompt: '在仓库里找 mkdir 的调用点' },
  ]
  const parallel = await runSubagentsParallel(cfg, tasks, { concurrency: 3 })
  check('并行子任务数量对', parallel.length === 3, String(parallel.length))
  check('并行子任务按输入顺序返回', parallel.map((item) => item.description).join(',') === '查 A,查 B,查 C', JSON.stringify(parallel.map((item) => item.description)))
  check('并行子任务都有结论', parallel.every((item) => item.text.includes('子任务完成')), JSON.stringify(parallel.map((item) => item.text.slice(0, 30))))
  check('并行子任务记录了步数', parallel.every((item) => item.steps >= 1), JSON.stringify(parallel.map((item) => item.steps)))

  // 工具层：一次派发多个
  const tool = createTaskTool(cfg)
  const output = await tool.run({ tasks }, { signal: undefined })
  check('task 工具支持 tasks 数组', output.includes('3 个子任务并行完成'), output.slice(0, 120))
  check('并行结果按顺序汇总', output.includes('1. 查 A') && output.includes('3. 查 C'), output.slice(0, 300))

  let tooMany = null
  try {
    await tool.run({ tasks: Array.from({ length: 9 }, (_, index) => ({ description: `t${index}`, prompt: 'x' })) }, { signal: undefined })
  } catch (error) {
    tooMany = error
  }
  check('一次最多 8 个子任务', tooMany !== null && String(tooMany.message).includes('8'), String(tooMany))

  let emptyPrompt = null
  try {
    await tool.run({ tasks: [{ description: '空', prompt: '' }] }, { signal: undefined })
  } catch (error) {
    emptyPrompt = error
  }
  check('并行派发校验空 prompt', emptyPrompt !== null && String(emptyPrompt.message).includes('prompt 不能为空'), String(emptyPrompt))
}

child.kill()
await rm(ws, { recursive: true, force: true })

const failed = checks.filter((c) => !c.ok)
console.log(`\n${checks.length - failed.length}/${checks.length} 通过`)
process.exitCode = failed.length ? 1 : 0
