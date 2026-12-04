// 限流/网关错误的重试与退避测试
import { spawn } from 'node:child_process'
import { mkdir, rm } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chatStream, parseRetryAfter, retryDelayMs } from '../src/llm.ts'
import { defaultRules } from '../src/permissions.ts'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const tmp = join(root, 'test', 'tmp-retry')

const checks = []
function check(name, ok, detail = '') {
  checks.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? `\n      ${String(detail).slice(0, 300)}` : ''}`)
}

function startFake(mode, extraEnv = {}) {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, ['test/fake-server.mjs'], {
      cwd: root,
      env: { ...process.env, FAKE_MODE: mode, ...extraEnv },
    })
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

function makeConfig(port) {
  return {
    provider: 'deepseek',
    apiKey: 'test-key',
    url: `http://127.0.0.1:${port}/v1/chat/completions`,
    model: 'fake-model',
    system: 's',
    maxSteps: 3,
    tools: false,
    allowShell: false,
    yes: true,
    permissionMode: 'auto',
    rules: defaultRules(),
    projectConfig: null,
    temperature: 0,
    workspace: tmp,
    verbose: false,
    contextLimit: 64000,
    autoCompact: false,
  }
}

await rm(tmp, { recursive: true, force: true })
await mkdir(tmp, { recursive: true })

// 退避算法
const d1 = retryDelayMs(1)
const d2 = retryDelayMs(2)
check('第一次退避约 400ms（含抖动）', d1 >= 300 && d1 <= 500, String(d1))
check('第二次退避约 800ms（含抖动）', d2 >= 600 && d2 <= 1000, String(d2))
check('退避有上限', retryDelayMs(10) <= 8000, String(retryDelayMs(10)))
check('优先使用 Retry-After', retryDelayMs(1, 1500) === 1500)
check('解析秒数形式的 Retry-After', parseRetryAfter('5') === 5000)
check('Retry-After 上限 20 秒', parseRetryAfter('999') === 20_000)
check('无 Retry-After 返回 null', parseRetryAfter(null) === null)

// 429 两次后成功
{
  const { child, port } = await startFake('flaky', { FAKE_FAILS: '2' })
  const retries = []
  const result = await chatStream({
    config: makeConfig(port),
    messages: [{ role: 'user', content: 'hi' }],
    onRetry: (info) => retries.push(info),
  })
  child.kill()
  check('429 之后最终成功', result.content.includes('package.json') && result.toolCalls.length === 1, JSON.stringify(result))
  check('重试了两次', retries.length === 2, JSON.stringify(retries))
  check('重试原因标为 HTTP 429', retries.every((r) => r.reason === 'HTTP 429'), JSON.stringify(retries))
  check('重试信息带 attempt/maxAttempts', retries[1]?.attempt === 2 && retries[1]?.maxAttempts === 3, JSON.stringify(retries))
}

// 一直 429 → 抛错
{
  const { child, port } = await startFake('flaky', { FAKE_FAILS: '99' })
  const retries = []
  let message = ''
  try {
    await chatStream({
      config: makeConfig(port),
      messages: [{ role: 'user', content: 'hi' }],
      onRetry: (info) => retries.push(info),
    })
  } catch (error) {
    message = error instanceof Error ? error.message : String(error)
  }
  child.kill()
  check('超过上限后抛错', message.includes('HTTP 429'), message)
  check('最多重试 2 次（共 3 次尝试）', retries.length === 2, JSON.stringify(retries))
}

// 401 不重试
{
  const { child, port } = await startFake('deny')
  const retries = []
  let message = ''
  try {
    await chatStream({
      config: makeConfig(port),
      messages: [{ role: 'user', content: 'hi' }],
      onRetry: (info) => retries.push(info),
    })
  } catch (error) {
    message = error instanceof Error ? error.message : String(error)
  }
  child.kill()
  check('401 直接失败不重试', retries.length === 0 && message.includes('HTTP 401'), `${retries.length} ${message}`)
}

// 网络错误重试
{
  const retries = []
  let message = ''
  const started = Date.now()
  try {
    await chatStream({
      config: { ...makeConfig(0), url: 'http://127.0.0.1:9/v1/chat/completions' },
      messages: [{ role: 'user', content: 'hi' }],
      onRetry: (info) => retries.push(info),
    })
  } catch (error) {
    message = error instanceof Error ? error.message : String(error)
  }
  const elapsed = Date.now() - started
  check('网络错误会重试', retries.length === 2, JSON.stringify(retries))
  check('网络错误最终抛错', message.length > 0, message)
  check('退避确实等待了', elapsed >= 900, `${elapsed}ms`)
}

// 界面层：终端里能看到重试提示
{
  const { child, port } = await startFake('flaky', { FAKE_FAILS: '1' })
  const out = await new Promise((done) => {
    const proc = spawn(process.execPath, ['src/main.ts', '--cwd', tmp, 'hi'], {
      cwd: root,
      env: {
        ...process.env,
        MINI_HARNESS_PROVIDER: 'deepseek',
        DEEPSEEK_API_KEY: 'test-key',
        MINI_HARNESS_BASE_URL: `http://127.0.0.1:${port}/v1`,
        MINI_HARNESS_MODEL: 'fake-model',
      },
    })
    let buf = ''
    proc.stdout.on('data', (d) => (buf += d.toString()))
    proc.stderr.on('data', (d) => (buf += d.toString()))
    proc.on('close', (code) => done({ out: buf, code }))
  })
  child.kill()
  check('终端显示重试提示', out.out.includes('↻') && out.out.includes('HTTP 429'), out.out)
  check('重试后正常结束', out.code === 0 && out.out.includes('读到了 package.json'), `exit=${out.code}`)
}

await rm(tmp, { recursive: true, force: true })

const failed = checks.filter((c) => !c.ok)
console.log(`\n${checks.length - failed.length}/${checks.length} 通过`)
process.exitCode = failed.length ? 1 : 0
