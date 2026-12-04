// Agent 层测试：审批、中断、最大步数、用量累计、上下文压缩。
// 全部走本地假模型服务，不需要 API key。
import { spawn } from 'node:child_process'
import { mkdir, readFile, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Agent } from '../src/agent.ts'
import { createTools } from '../src/tools.ts'
import { defaultRules } from '../src/permissions.ts'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const ws = join(root, 'test', 'tmp-agent')

const checks = []
function check(name, ok, detail = '') {
  checks.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? `\n      ${String(detail).slice(0, 400)}` : ''}`)
}

function startFake(mode) {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, ['test/fake-server.mjs'], {
      cwd: root,
      env: { ...process.env, FAKE_MODE: mode },
    })
    let buf = ''
    const timer = setTimeout(() => fail(new Error(`假服务启动超时（${mode}）`)), 6000)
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

function makeConfig(port, overrides = {}) {
  return {
    provider: 'deepseek',
    apiKey: 'test-key',
    url: `http://127.0.0.1:${port}/v1/chat/completions`,
    model: 'fake-model',
    system: 'test system',
    maxSteps: 6,
    tools: true,
    allowShell: false,
    yes: false,
    permissionMode: 'ask',
    rules: defaultRules(),
    projectConfig: null,
    temperature: 0,
    workspace: ws,
    verbose: false,
    ...overrides,
  }
}

await rm(ws, { recursive: true, force: true })
await mkdir(ws, { recursive: true })

// 1) 写文件：yes=true 自动批准
{
  const { child, port } = await startFake('write')
  const cfg = makeConfig(port, { yes: true })
  const agent = new Agent(cfg, createTools(cfg))
  const result = await agent.send('写个文件')
  check('自动批准后文件真的写出来了', existsSync(join(ws, 'agent-out.txt')), result.text)
  check('模型拿到了最终回答', result.text.includes('写好了'), result.text)
  check('用量被累计', agent.totals.prompt === 120 && agent.totals.completion === 20, JSON.stringify(agent.totals))
  child.kill()
}

// 2) 写文件：confirm 返回 false → 不写
{
  const { child, port } = await startFake('write')
  await rm(join(ws, 'agent-out.txt'), { force: true })
  const cfg = makeConfig(port)
  const agent = new Agent(cfg, createTools(cfg))
  const toolOutputs = []
  const result = await agent.send('写个文件', {
    confirm: async () => false,
    onToolEnd(_n, _ok, output) {
      toolOutputs.push(output)
    },
  })
  check('拒绝后文件没有创建', !existsSync(join(ws, 'agent-out.txt')), result.text)
  check('拒绝信息回灌给模型', toolOutputs.some((o) => o.includes('拒绝')), JSON.stringify(toolOutputs))
  child.kill()
}

// 2b) 确认提示里带差异预览
{
  const { child, port } = await startFake('write')
  const cfg = makeConfig(port)
  const agent = new Agent(cfg, createTools(cfg))
  let question = ''
  await agent.send('写个文件', {
    confirm: async (q) => {
      question = q
      return false
    },
  })
  check('确认提示包含文件名', question.includes('agent-out.txt'), question)
  check('确认提示包含差异预览', question.includes('新建文件'), question)
  child.kill()
}

// 3) 只读模式下写操作被策略拒绝
{
  const { child, port } = await startFake('write')
  await rm(join(ws, 'agent-out.txt'), { force: true })
  const cfg = makeConfig(port, { permissionMode: 'read-only' })
  const agent = new Agent(cfg, createTools(cfg))
  const outputs = []
  const result = await agent.send('写个文件', {
    confirm: async () => true,
    onToolEnd(_n, _ok, output) {
      outputs.push(output)
    },
  })
  check('只读模式拒绝写并说明原因', outputs.some((o) => o.includes('权限策略拒绝')), JSON.stringify(outputs))
  check('只读模式文件确实没被创建', !existsSync(join(ws, 'agent-out.txt')), result.text)
  child.kill()
}

// 4) 中断
{
  const { child, port } = await startFake('slow')
  const cfg = makeConfig(port)
  const agent = new Agent(cfg, [])
  const controller = new AbortController()
  setTimeout(() => controller.abort(), 500)
  const started = Date.now()
  const result = await agent.send('慢慢说', {}, controller.signal)
  const elapsed = Date.now() - started
  check('中断后返回 aborted', result.aborted === true, JSON.stringify(result))
  check('中断是即时的（<3s）', elapsed < 3000, `${elapsed}ms`)
  check('中断后不残留用户消息', !agent.messages.some((m) => m.role === 'user' && m.content === '慢慢说'), JSON.stringify(agent.messages))
  child.kill()
}

// 4) 最大步数保护
{
  const { child, port } = await startFake('loop')
  const cfg = makeConfig(port, { maxSteps: 3 })
  const agent = new Agent(cfg, createTools(cfg))
  const result = await agent.send('一直调工具')
  check('达到最大步数会停止', result.steps === 3 && result.text.includes('最大步数'), `${result.steps} / ${result.text}`)
  child.kill()
}

// 5) 上下文压缩
{
  const cfg = makeConfig(1)
  const agent = new Agent(cfg, [])
  for (let i = 0; i < 20; i++) {
    agent.messages.push({ role: 'user', content: `第 ${i} 条比较长的消息`.repeat(20) })
    agent.messages.push({ role: 'assistant', content: '好的，我记下了。'.repeat(20) })
  }
  const before = agent.contextTokens
  agent.compactTo('用户想做一个 mini harness；已经加了 write/edit/glob/grep；下一步是会话恢复。')
  const after = agent.contextTokens
  check('压缩后上下文显著变小', after < before / 3, `${before} -> ${after}`)
  check('压缩后保留 system 与摘要', agent.messages[0].role === 'system' && agent.messages.length === 3, JSON.stringify(agent.messages.length))
}

// 6) 未知工具不会崩
{
  const { child, port } = await startFake('loop')
  const cfg = makeConfig(port, { maxSteps: 2 })
  const agent = new Agent(cfg, [])
  const outputs = []
  await agent.send('调一个不存在的工具', {
    onToolEnd(_n, _ok, output) {
      outputs.push(output)
    },
  })
  check('没有工具时回灌错误而不是崩溃', outputs.some((o) => o.includes('没有名为')), JSON.stringify(outputs))
  child.kill()
}

await rm(ws, { recursive: true, force: true })

const failed = checks.filter((c) => !c.ok)
console.log(`\n${checks.length - failed.length}/${checks.length} 通过`)
process.exitCode = failed.length ? 1 : 0
