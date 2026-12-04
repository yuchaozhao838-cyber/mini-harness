// 端到端验证：装好的 0.7.0 内核 + 一个假的第三方 OpenAI 兼容服务。
// 证明「配第三方 key/地址 → 真的能对话」这条链路是通的（不碰用户真实设置）。
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const installed = join(process.env.LOCALAPPDATA, 'Programs', 'mini-harness')
const nodeExe = join(installed, 'resources', 'node.exe')
const entry = join(installed, 'resources', 'app', 'src', 'main.ts')
const work = await mkdtemp(join(tmpdir(), 'mh-e2e-'))
const appdata = join(work, 'appdata')
await mkdir(appdata, { recursive: true })

let seenAuth = ''
let seenModel = ''
let seenPath = ''
const fake = createServer((req, res) => {
  seenPath = req.url ?? ''
  seenAuth = String(req.headers.authorization ?? '')
  const chunks = []
  req.on('data', (c) => chunks.push(c))
  req.on('end', () => {
    let body = {}
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    } catch {
      /* ignore */
    }
    seenModel = body.model ?? ''
    if (seenAuth !== 'Bearer sk-third-party') {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'bad key' } }))
      return
    }
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: [{ id: 'third-model' }, { id: 'other-model' }] }))
      return
    }
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' })
    const frames = [
      { choices: [{ delta: { content: '第三方' } }] },
      { choices: [{ delta: { content: '服务商' } }] },
      { choices: [{ delta: { content: '接通了。' }, finish_reason: 'stop' }] },
      { choices: [{ delta: {} }], usage: { prompt_tokens: 12, completion_tokens: 4 } },
    ]
    for (const frame of frames) res.write(`data: ${JSON.stringify(frame)}\n\n`)
    res.write('data: [DONE]\n\n')
    res.end()
  })
})
await new Promise((done) => fake.listen(0, '127.0.0.1', done))
const fakePort = fake.address().port

const env = { ...process.env, APPDATA: appdata }
delete env.ELECTRON_RUN_AS_NODE
delete env.DEEPSEEK_API_KEY
delete env.OPENAI_API_KEY
delete env.MINI_HARNESS_BASE_URL
delete env.MINI_HARNESS_PROVIDER

const port = 4350 + Math.floor(Math.random() * 40)
const child = spawn(nodeExe, [entry, '--ui', '--port', String(port), '--cwd', work], { env, stdio: 'ignore' })
let failures = 0
const check = (name, ok, detail = '') => {
  if (!ok) failures++
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? `\n      ${String(detail).slice(0, 300)}` : ''}`)
}

const base = `http://127.0.0.1:${port}`
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
async function until(fn, timeoutMs = 20_000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    try {
      const value = await fn()
      if (value) return value
    } catch {
      /* 还没起来 */
    }
    await wait(200)
  }
  throw new Error('等待超时')
}
const getJson = async (path) => (await fetch(base + path)).json()
const postJson = async (path, body) => (await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json()

try {
  await until(async () => (await fetch(`${base}/api/state`)).ok)
  const before = await getJson('/api/state')
  check('内核起来了（0.7.0）', before.version === '0.7.0', before.version)
  check('一开始没有 key', before.hasKey === false)

  const settings = await getJson('/api/settings')
  check('能拿到服务商预设', settings.presets.length >= 10, settings.presets.length)
  check('默认落在 DeepSeek', settings.view.provider === 'deepseek', settings.view.provider)

  // 配一个「第三方」：自定义地址 + 自己的 key + 自己的模型名
  const saved = await postJson('/api/settings', {
    provider: 'custom',
    baseUrl: `http://127.0.0.1:${fakePort}/v1`,
    apiKey: 'sk-third-party',
    model: 'third-model',
  })
  check('保存第三方服务商成功', saved.ok === true, JSON.stringify(saved).slice(0, 200))
  check('保存后状态显示已配置 key', saved.state.hasKey === true)
  check('状态里模型是第三方模型名', saved.state.model === 'third-model', saved.state.model)
  check('状态里服务商显示为自定义', saved.state.providerName.startsWith('自定义'), saved.state.providerName)
  check('key 在接口里是脱敏的', saved.state.keyMask === 'sk-t…arty', saved.state.keyMask)
  check('明文 key 没有出现在任何响应里', !JSON.stringify(saved).includes('sk-third-party'))

  const settingsFile = join(appdata, 'mini-harness', 'settings.json')
  const onDisk = JSON.parse(await readFile(settingsFile, 'utf8'))
  check('设置写到了用户目录', onDisk.provider === 'custom' && onDisk.model === 'third-model', JSON.stringify(onDisk))
  check('落盘的 key 是完整的（否则重启就用不了）', onDisk.apiKey === 'sk-third-party')

  const models = await postJson('/api/settings/models', { provider: 'custom', baseUrl: `http://127.0.0.1:${fakePort}/v1`, apiKey: 'sk-third-party' })
  check('能从第三方拉到模型列表', models.models.join(',') === 'other-model,third-model', JSON.stringify(models))

  const tested = await postJson('/api/settings/test', {
    provider: 'custom',
    baseUrl: `http://127.0.0.1:${fakePort}/v1`,
    apiKey: 'sk-third-party',
    model: 'third-model',
  })
  check('测试连接成功', tested.ok === true, JSON.stringify(tested))
  check('测试连接走的是第三方的地址', seenPath.includes('/chat/completions') && seenAuth === 'Bearer sk-third-party')

  // 真的发一条消息，验证对话链路
  await postJson('/api/message', { text: '你好' })
  const reply = await until(async () => {
    const history = await getJson('/api/history')
    const text = history.items.filter((i) => i.kind === 'assistant').map((i) => i.text ?? '').join('')
    return text.includes('接通了') ? text : ''
  })
  check('第三方模型真的回了话', reply.includes('第三方服务商接通了。'), reply)
  check('请求带的是第三方模型名', seenModel === 'third-model', seenModel)
  check('请求带的是第三方的 key', seenAuth === 'Bearer sk-third-party')

  const totals = (await getJson('/api/state')).totals
  check('用量统计记上了', totals.turns >= 1 && totals.completion >= 0, JSON.stringify(totals))
} finally {
  try {
    child.kill()
  } catch {
    /* ignore */
  }
  await new Promise((done) => fake.close(done))
  await rm(work, { recursive: true, force: true })
}

console.log(failures === 0 ? '\n端到端全通' : `\n${failures} 项失败`)
process.exit(failures === 0 ? 0 : 1)
