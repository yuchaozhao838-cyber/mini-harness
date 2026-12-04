// 无头 JSON 模式测试：NDJSON 事件流、退出码、确认拒绝
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, rm } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const tmp = join(root, 'test', 'tmp-json')

const checks = []
function check(name, ok, detail = '') {
  checks.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? `\n      ${String(detail).slice(0, 400)}` : ''}`)
}

function run(args, env = {}) {
  return new Promise((done) => {
    const child = spawn(process.execPath, ['src/main.ts', ...args], { cwd: root, env: { ...process.env, ...env } })
    let out = ''
    child.stdout.on('data', (d) => (out += d.toString()))
    child.stderr.on('data', (d) => (out += d.toString()))
    child.on('close', (code) => done({ out, code }))
  })
}

function parseEvents(out) {
  const events = []
  for (const line of out.split(/\r?\n/)) {
    if (!line.trim()) continue
    try {
      events.push(JSON.parse(line))
    } catch {
      return { events, bad: line }
    }
  }
  return { events, bad: null }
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

const fakeEnv = (port) => ({
  MINI_HARNESS_PROVIDER: 'deepseek',
  DEEPSEEK_API_KEY: 'test-key',
  MINI_HARNESS_BASE_URL: `http://127.0.0.1:${port}/v1`,
  MINI_HARNESS_MODEL: 'fake-model',
})

await rm(tmp, { recursive: true, force: true })
await mkdir(tmp, { recursive: true })

// 1) mock 下的完整事件流
{
  const { out, code } = await run(['--mock', '--json', '--cwd', tmp, '你好'])
  const { events, bad } = parseEvents(out)
  check('输出是逐行合法 JSON', bad === null, bad ?? '')
  check('有 start 事件', events.some((e) => e.type === 'start'), out.slice(0, 200))
  check('有 text 增量事件', events.some((e) => e.type === 'text'), '')
  check('有 tool_start / tool_end', events.some((e) => e.type === 'tool_start') && events.some((e) => e.type === 'tool_end'), '')
  const done = events.find((e) => e.type === 'done')
  check('有 done 事件', Boolean(done), '')
  check('done 带完整文本', typeof done?.text === 'string' && done.text.length > 0, JSON.stringify(done))
  check('done 带 session 与步数', typeof done?.session === 'string' && done.steps >= 1, JSON.stringify(done))
  check('退出码 0', code === 0, `exit=${code}`)
  check('没有 ANSI 颜色码', !out.includes('\u001b['), out.slice(0, 200))
}

// 2) 没有提示词时报错
{
  const { out, code } = await run(['--mock', '--json'])
  const { events } = parseEvents(out)
  check('缺提示词返回 error 事件', events.some((e) => e.type === 'error'), out)
  check('缺提示词退出码非 0', code !== 0, `exit=${code}`)
}

// 3) 写操作：没有 --yes → confirm 事件 + 拒绝
{
  const ws = join(tmp, 'deny')
  await mkdir(ws, { recursive: true })
  const { child, port } = await startFake('write')
  const { out } = await run(['--json', '--cwd', ws, '写个文件'], fakeEnv(port))
  child.kill()
  const { events } = parseEvents(out)
  const confirmEvent = events.find((e) => e.type === 'confirm')
  check('产生 confirm 事件', Boolean(confirmEvent), out.slice(0, 400))
  check('confirm 事件标记未允许', confirmEvent?.allowed === false, JSON.stringify(confirmEvent))
  check('没有 --yes 时文件不创建', !existsSync(join(ws, 'agent-out.txt')))
}

// 4) 写操作：带 --yes → 文件创建，done 里报告改动文件
{
  const ws = join(tmp, 'allow')
  await mkdir(ws, { recursive: true })
  const { child, port } = await startFake('write')
  const { out, code } = await run(['--json', '--yes', '--cwd', ws, '写个文件'], fakeEnv(port))
  child.kill()
  const { events } = parseEvents(out)
  const done = events.find((e) => e.type === 'done')
  check('--yes 时文件被创建', existsSync(join(ws, 'agent-out.txt')))
  check('done 报告改动文件', Array.isArray(done?.files) && done.files.includes('agent-out.txt'), JSON.stringify(done?.files))
  check('退出码 0', code === 0, `exit=${code}`)
}

// 5) 错误路径：接口不通
{
  const { out, code } = await run(['--json', 'hi'], {
    MINI_HARNESS_PROVIDER: 'deepseek',
    DEEPSEEK_API_KEY: 'x',
    MINI_HARNESS_BASE_URL: 'http://127.0.0.1:9/v1',
  })
  const { events } = parseEvents(out)
  check('接口错误产生 error 事件', events.some((e) => e.type === 'error'), out.slice(0, 300))
  check('接口错误退出码非 0', code !== 0, `exit=${code}`)
}

await rm(tmp, { recursive: true, force: true })

const failed = checks.filter((c) => !c.ok)
console.log(`\n${checks.length - failed.length}/${checks.length} 通过`)
process.exitCode = failed.length ? 1 : 0
