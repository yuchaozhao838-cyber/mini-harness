// 并行工具执行测试：只读并发、写串行、消息顺序、并发上限、确认串行化
import { mkdir, rm } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Agent, MAX_PARALLEL_TOOLS, partitionToolCalls } from '../src/agent.ts'
import { defaultRules } from '../src/permissions.ts'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const ws = join(root, 'test', 'tmp-parallel')

const checks = []
function check(name, ok, detail = '') {
  checks.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? `\n      ${String(detail).slice(0, 300)}` : ''}`)
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const cfg = {
  provider: 'deepseek',
  apiKey: 'test-key',
  url: 'http://127.0.0.1:9/v1/chat/completions',
  model: 'fake-model',
  system: 's',
  maxSteps: 4,
  tools: true,
  allowShell: false,
  yes: true,
  permissionMode: 'auto',
  rules: defaultRules(),
  projectConfig: null,
  temperature: 0,
  workspace: ws,
  verbose: false,
  contextLimit: 64000,
  autoCompact: false,
  sandbox: 'standard',
  allowOutsideWrites: false,
  autoCheck: false,
}

function makeTool(name, risk, log, ms = 150) {
  return {
    spec: { type: 'function', function: { name, description: name, parameters: { type: 'object', properties: {} } } },
    risk,
    summary: () => name,
    async run() {
      log.push({ name, phase: 'start', at: Date.now() })
      await sleep(ms)
      log.push({ name, phase: 'end', at: Date.now() })
      return `${name} done`
    },
  }
}

function callOf(id, name) {
  return { id, type: 'function', function: { name, arguments: '{}' } }
}

function scriptedChat(batches) {
  let index = 0
  return async () => {
    const batch = batches[index++]
    if (!batch) return { content: 'done', toolCalls: [], finishReason: 'stop' }
    return { content: '', toolCalls: batch, finishReason: 'tool_calls' }
  }
}

await mkdir(ws, { recursive: true })

// partitionToolCalls
{
  const tools = [makeTool('r1', 'read', []), makeTool('w1', 'write', []), makeTool('e1', 'exec', [])]
  const split = partitionToolCalls(tools, [callOf('1', 'r1'), callOf('2', 'w1'), callOf('3', 'e1'), callOf('4', 'unknown')])
  check('只读进并发组', split.parallel.map((c) => c.id).join(',') === '1', JSON.stringify(split.parallel.map((c) => c.id)))
  check('写/命令/未知进串行组', split.serial.map((c) => c.id).join(',') === '2,3,4', JSON.stringify(split.serial.map((c) => c.id)))
}

// 只读并发 + 写串行
{
  const log = []
  const tools = [makeTool('read_a', 'read', log), makeTool('read_b', 'read', log), makeTool('write_c', 'write', log)]
  const batches = [[callOf('a', 'read_a'), callOf('b', 'read_b'), callOf('c', 'write_c')]]
  const agent = new Agent(cfg, tools, undefined, { chat: scriptedChat(batches) })
  const result = await agent.send('go')

  const starts = log.filter((e) => e.phase === 'start')
  const readEnds = log.filter((e) => e.phase === 'end' && e.name !== 'write_c')
  const writeStart = log.find((e) => e.name === 'write_c' && e.phase === 'start')
  const readStarts = log.filter((e) => e.phase === 'start' && e.name !== 'write_c')

  check('两个只读工具都启动了', readStarts.length === 2, JSON.stringify(log))
  check('两个只读工具并发（都在任一结束前启动）', readStarts[1].at < Math.min(...readEnds.map((e) => e.at)), JSON.stringify(log))
  check('写操作在只读之后才开始', writeStart.at >= Math.max(...readEnds.map((e) => e.at)), JSON.stringify(log))
  check('第一轮共 3 次工具启动', starts.length === 3, String(starts.length))
  check('最终回答正确', result.text === 'done', result.text)

  const toolMessages = agent.messages.filter((m) => m.role === 'tool')
  check('每条 tool_call 都有结果消息', toolMessages.length === 3, String(toolMessages.length))
  check('结果消息顺序与调用一致', toolMessages.map((m) => m.tool_call_id).join(',') === 'a,b,c', toolMessages.map((m) => m.tool_call_id).join(','))
  check('结果内容对应', toolMessages[0].content === 'read_a done' && toolMessages[2].content === 'write_c done', JSON.stringify(toolMessages.map((m) => m.content)))
}

// 并发上限
{
  const log = []
  let concurrent = 0
  let peak = 0
  const tools = Array.from({ length: 6 }, (_, i) => {
    const base = makeTool(`r${i}`, 'read', log, 80)
    return {
      ...base,
      async run() {
        concurrent++
        peak = Math.max(peak, concurrent)
        log.push({ name: `r${i}`, phase: 'start', at: Date.now() })
        await sleep(80)
        log.push({ name: `r${i}`, phase: 'end', at: Date.now() })
        concurrent--
        return 'ok'
      },
    }
  })
  const calls = tools.map((_, i) => callOf(`c${i}`, `r${i}`))
  const agent = new Agent(cfg, tools, undefined, { chat: scriptedChat([calls]) })
  await agent.send('go')
  check(`并发不超过 ${MAX_PARALLEL_TOOLS}`, peak <= MAX_PARALLEL_TOOLS, `peak=${peak}`)
  check('6 个只读工具都执行了', log.filter((e) => e.phase === 'end').length === 6, String(log.length))
  check('消息条数正确', agent.messages.filter((m) => m.role === 'tool').length === 6)
}

// 确认提示串行化
{
  const order = []
  const tools = [
    { ...makeTool('w1', 'write', []), async run() { order.push('run_w1'); return 'w1 done' } },
    { ...makeTool('w2', 'write', []), async run() { order.push('run_w2'); return 'w2 done' } },
  ]
  const agent = new Agent(
    { ...cfg, permissionMode: 'ask', yes: false },
    tools,
    undefined,
    { chat: scriptedChat([[callOf('1', 'w1'), callOf('2', 'w2')]]) },
  )
  let active = 0
  let maxActive = 0
  const result = await agent.send('go', {
    confirm: async () => {
      active++
      maxActive = Math.max(maxActive, active)
      order.push('confirm')
      await sleep(50)
      active--
      return true
    },
  })
  check('确认提示不会并发弹', maxActive === 1, `maxActive=${maxActive}`)
  check('两个写操作都执行了', order.filter((o) => o.startsWith('run_')).length === 2, JSON.stringify(order))
  check('写操作按调用顺序执行', order.join(',') === 'confirm,run_w1,confirm,run_w2', order.join(','))
  check('完成后正常返回', result.text === 'done', result.text)
}

// 中断：不留下没有结果的 tool_call
{
  const log = []
  const tools = [makeTool('read_a', 'read', log, 200), makeTool('read_b', 'read', log, 200), makeTool('write_c', 'write', log, 50)]
  const agent = new Agent(cfg, tools, undefined, { chat: scriptedChat([[callOf('a', 'read_a'), callOf('b', 'read_b'), callOf('c', 'write_c')]]) })
  const controller = new AbortController()
  setTimeout(() => controller.abort(), 80)
  const result = await agent.send('go', {}, controller.signal)
  const toolMessages = agent.messages.filter((m) => m.role === 'tool')
  check('中断后返回 aborted', result.aborted === true, JSON.stringify(result))
  check('中断后仍有 3 条工具消息', toolMessages.length === 3, String(toolMessages.length))
  check('未执行的写操作有占位说明', toolMessages.some((m) => String(m.content).includes('已中断')), JSON.stringify(toolMessages.map((m) => m.content)))
  check('中断后写操作没有执行', !log.some((e) => e.name === 'write_c'), JSON.stringify(log))
}

await rm(ws, { recursive: true, force: true })

const failed = checks.filter((c) => !c.ok)
console.log(`\n${checks.length - failed.length}/${checks.length} 通过`)
process.exitCode = failed.length ? 1 : 0
