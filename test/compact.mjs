// 自动压缩测试：阈值判断、摘要替换历史、失败不影响主流程
import { spawn } from 'node:child_process'
import { mkdir, rm } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Agent, estimateTokens } from '../src/agent.ts'
import { compactThreshold } from '../src/config.ts'
import { summarize, transcriptOf } from '../src/compact.ts'
import { defaultRules } from '../src/permissions.ts'
import { createTools } from '../src/tools.ts'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const ws = join(root, 'test', 'tmp-compact')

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

await rm(ws, { recursive: true, force: true })
await mkdir(ws, { recursive: true })

// 纯函数
const transcript = transcriptOf([
  { role: 'system', content: '系统提示' },
  { role: 'user', content: '你好' },
  { role: 'assistant', content: null, tool_calls: [{ id: '1', type: 'function', function: { name: 'read_file', arguments: '{}' } }] },
  { role: 'tool', tool_call_id: '1', content: '文件内容'.repeat(200) },
])
check('transcript 跳过 system', !transcript.includes('系统提示'), transcript.slice(0, 120))
check('transcript 标注角色', transcript.includes('[用户] 你好') && transcript.includes('[助手]'), transcript.slice(0, 120))
check('transcript 截断工具结果', transcript.includes('文件内容'.repeat(200)) === false, transcript.slice(0, 200))

const tokens = estimateTokens([{ role: 'user', content: 'x'.repeat(3000) }])
check('estimateTokens 约为字符数 1/3', tokens >= 900 && tokens <= 1100, String(tokens))

// 阈值
const { child, port } = await startFake('compact')
const baseCfg = {
  provider: 'deepseek',
  apiKey: 'test-key',
  url: `http://127.0.0.1:${port}/v1/chat/completions`,
  model: 'fake-model',
  system: '你是助手',
  maxSteps: 3,
  tools: false,
  allowShell: false,
  yes: true,
  permissionMode: 'auto',
  rules: defaultRules(),
  projectConfig: null,
  temperature: 0,
  workspace: ws,
  verbose: false,
  contextLimit: 3000,
  autoCompact: true,
}
check('阈值取上下文 70%', compactThreshold(baseCfg) === 2100, String(compactThreshold(baseCfg)))
check('阈值有下限 2000', compactThreshold({ ...baseCfg, contextLimit: 100 }) === 2000)

// summarize 本身
const summary = await summarize(baseCfg, [
  { role: 'system', content: 's' },
  { role: 'user', content: '帮我加一个功能' },
  { role: 'assistant', content: '好' },
])
check('summarize 返回摘要', summary.includes('摘要'), summary)

let threw = false
try {
  await summarize(baseCfg, [{ role: 'system', content: 's' }])
} catch {
  threw = true
}
check('没有历史时 summarize 报错', threw)

// 自动压缩真的发生
{
  const agent = new Agent({ ...baseCfg, tools: true }, createTools(baseCfg))
  const events = []
  await agent.send('长'.repeat(7000), { onCompact: (a, b) => events.push([a, b]) })
  check('第一次对话不触发压缩（历史太短）', events.length === 0, JSON.stringify(events))
  const before = agent.contextTokens
  const result = await agent.send('继续', { onCompact: (a, b) => events.push([a, b]) })
  check('第二次对话触发压缩', events.length === 1, JSON.stringify(events))
  check('压缩后 token 变少', events[0] && events[0][1] < events[0][0], JSON.stringify(events[0]))
  check('压缩后历史被重建', agent.messages.length === 4, String(agent.messages.length))
  check('摘要被放进历史', String(agent.messages[1].content).includes('摘要'), String(agent.messages[1].content).slice(0, 120))
  check('压缩后继续正常回答', result.text.includes('继续'), result.text)
  check('压缩确实发生在膨胀之后', before > compactThreshold(baseCfg), String(before))
}

// 关闭自动压缩
{
  const agent = new Agent({ ...baseCfg, autoCompact: false }, [])
  await agent.send('长'.repeat(7000))
  const events = []
  await agent.send('继续', { onCompact: (a, b) => events.push([a, b]) })
  check('--no-auto-compact 时不压缩', events.length === 0 && agent.messages.length === 5, String(agent.messages.length))
}

// 压缩失败不影响本轮
{
  const { child: brokenChild, port: brokenPort } = await startFake('compactfail')
  const brokenCfg = { ...baseCfg, url: `http://127.0.0.1:${brokenPort}/v1/chat/completions` }
  const agent = new Agent(brokenCfg, [])
  const compactEvents = []
  await agent.send('长'.repeat(7000))
  const result = await agent.send('继续', { onCompact: (a, b) => compactEvents.push([a, b]) })
  brokenChild.kill()
  check('压缩失败时不触发 onCompact', compactEvents.length === 0, JSON.stringify(compactEvents))
  check('压缩失败不抛出，历史保留', agent.messages.length === 5, String(agent.messages.length))
  check('压缩失败时本轮仍然结束', result.text.includes('继续'), JSON.stringify(result))
}

child.kill()
await rm(ws, { recursive: true, force: true })

const failed = checks.filter((c) => !c.ok)
console.log(`\n${checks.length - failed.length}/${checks.length} 通过`)
process.exitCode = failed.length ? 1 : 0
