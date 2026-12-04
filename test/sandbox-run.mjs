// 沙箱与并行：Run 走注入沙箱（审计落盘）+ CLI 远程沙箱 + CLI --parallel。
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { exec as execCb } from 'node:child_process'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseRunSpec } from '../src/run.ts'
import { defaultRules } from '../src/permissions.ts'
import { executeRun } from '../src/runloop.ts'
import { createTools } from '../src/tools.ts'
import { createLocalSandbox } from '../src/sandbox-provider.ts'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const tmp = join(root, 'test', 'tmp-sandbox-run')

const checks = []
function check(name, ok, detail = '') {
  checks.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? `\n      ${String(detail).slice(0, 500)}` : ''}`)
}

function runCli(args, { env = {} } = {}) {
  return new Promise((done) => {
    const child = spawn(process.execPath, ['src/main.ts', ...args], { cwd: root, env: { ...process.env, ...env } })
    let out = ''
    child.stdout.on('data', (chunk) => (out += chunk.toString()))
    child.stderr.on('data', (chunk) => (out += chunk.toString()))
    child.on('close', (code) => done({ out, code }))
  })
}

const cfgBase = (workspace) => ({
  workspace,
  provider: 'mock',
  model: 'mock',
  system: '你是一个执行任务的助手。',
  maxSteps: 6,
  tools: true,
  autoCompact: false,
  contextLimit: 32_000,
  temperature: 0,
  permissionMode: 'yolo',
  rules: defaultRules(),
  yes: true,
  allowOutsideWrites: false,
  json: false,
})

function makeSpec(workspace, verify) {
  const parsed = parseRunSpec(
    { id: 'sandbox-run', task: '在沙箱里跑验收', verify, budget: { maxSteps: 4, maxRepairRounds: 0, maxStalls: 9, maxWallMs: 0 } },
    { workspace, provider: 'mock', model: 'mock', mode: 'yolo', sandbox: 'standard', temperature: 0 },
  )
  if (!parsed.ok) throw new Error(parsed.error)
  return parsed.spec
}

/** 假远程沙箱服务：内存文件 + 真执行命令。 */
function startFakeSandbox(workRoot) {
  const sandboxes = new Map()
  const requests = []
  const server = createServer((req, res) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', async () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      const body = raw ? JSON.parse(raw) : undefined
      requests.push({ method: req.method, url: req.url, body })
      const send = (status, payload) => {
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(payload === undefined ? '' : JSON.stringify(payload))
      }
      const url = new URL(req.url, 'http://127.0.0.1')
      const match = url.pathname.match(/^\/v1\/sandboxes(?:\/([^/]+))?(\/exec|\/files)?$/)
      if (!match) return send(404, {})
      const [, id, action] = match
      if (req.method === 'POST' && !id) {
        const sandboxId = `sbx-${sandboxes.size + 1}`
        const dir = join(workRoot, sandboxId)
        await mkdir(dir, { recursive: true })
        sandboxes.set(sandboxId, { dir, files: new Map() })
        return send(201, { id: sandboxId })
      }
      const sandbox = sandboxes.get(id)
      if (!sandbox) return send(404, {})
      if (req.method === 'POST' && action === '/exec') {
        const started = Date.now()
        execCb(body.command, { cwd: sandbox.dir, timeout: body.timeoutMs ?? 10_000, env: { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT } }, (error, stdout, stderr) => {
          send(200, {
            exitCode: error && typeof error.code === 'number' ? error.code : error ? null : 0,
            output: `${stdout ?? ''}${stderr ?? ''}`.trim(),
            durationMs: Date.now() - started,
            timedOut: Boolean(error && error.killed),
          })
        })
        return
      }
      if (req.method === 'PUT' && action === '/files') {
        sandbox.files.set(body.path, body.content)
        const abs = join(sandbox.dir, ...body.path.split('/'))
        await mkdir(dirname(abs), { recursive: true })
        await writeFile(abs, body.content, 'utf8')
        return send(204)
      }
      if (req.method === 'GET' && action === '/files') {
        const path = url.searchParams.get('path')
        if (path) {
          if (!sandbox.files.has(path)) return send(404, {})
          return send(200, { content: sandbox.files.get(path) })
        }
        return send(200, { files: [...sandbox.files.keys()] })
      }
      if (req.method === 'DELETE' && !action) {
        sandboxes.delete(id)
        return send(204)
      }
      return send(405, {})
    })
  })
  return new Promise((done) => server.listen(0, '127.0.0.1', () => done({ server, url: `http://127.0.0.1:${server.address().port}`, requests, sandboxes })))
}

await rm(tmp, { recursive: true, force: true })
await mkdir(tmp, { recursive: true })

// ============ 1. Run 注入沙箱：验收命令走沙箱 + 审计落盘 ============
{
  const ws = join(tmp, 'run-ws')
  await mkdir(ws, { recursive: true })
  await writeFile(join(ws, 'check.mjs'), "console.log('sandbox-check-ok')\n", 'utf8')
  const spec = makeSpec(ws, [{ id: 'V1', command: 'node check.mjs', level: 'L1' }])
  const provider = createLocalSandbox({ workspace: ws })
  const scriptedChat = (() => {
    let index = 0
    return async () => {
      index += 1
      if (index === 1) return { content: '', toolCalls: [{ id: 'c1', type: 'function', function: { name: 'list_dir', arguments: '{"path":"."}' } }], finishReason: 'tool_calls' }
      return { content: '看完了，验收命令能过。', toolCalls: [], finishReason: 'stop' }
    }
  })()
  const result = await executeRun({
    config: cfgBase(ws),
    spec,
    tools: createTools(cfgBase(ws)),
    chat: scriptedChat,
    sandbox: provider,
  })
  check('注入沙箱的 Run 通过', result.status === 'passed', result.reason)
  const execs = provider.audits().filter((item) => item.action === 'exec')
  check('验收命令走沙箱执行', execs.some((item) => item.command.includes('check.mjs')), JSON.stringify(execs))
  const auditPath = join(ws, '.mini-harness', 'runs', spec.id, 'artifacts', 'sandbox-audit.json')
  check('审计落盘 artifacts/sandbox-audit.json', existsSync(auditPath))
  if (existsSync(auditPath)) {
    const audit = JSON.parse(await readFile(auditPath, 'utf8'))
    check('审计记录了后端与命令', audit.backend === 'local' && audit.items.some((item) => item.action === 'exec'), JSON.stringify(audit).slice(0, 200))
  }
  const events = await readFile(join(ws, '.mini-harness', 'runs', spec.id, 'events.jsonl'), 'utf8')
  check('事件流里有 sandbox 事件', events.includes('"type":"sandbox"'), events.split('\n').filter((line) => line.includes('sandbox')).join('\n').slice(0, 300))
}

// ============ 2. CLI 远程沙箱：--sandbox-backend remote ============
{
  const fake = await startFakeSandbox(join(tmp, 'remote'))
  const ws = join(tmp, 'cli-ws')
  await mkdir(ws, { recursive: true })
  await writeFile(join(ws, 'check.mjs'), "console.log('remote-check-ok')\n", 'utf8')
  const specPath = join(ws, 'spec.json')
  await writeFile(
    specPath,
    JSON.stringify({ id: 'remote-run', task: '远程沙箱复核', verify: [{ id: 'V1', command: 'node check.mjs', level: 'L1' }] }),
    'utf8',
  )
  try {
    const result = await runCli(['--cwd', ws, '--run', specPath, '--verify-only', '--sandbox-backend', 'remote', '--sandbox-url', fake.url])
    check('远程沙箱复核通过', result.code === 0, result.out)
    check('CLI 提示用了远程沙箱', result.out.includes('沙箱 remote'), result.out.slice(0, 300))
    check('远程服务收到创建请求', fake.requests.some((item) => item.method === 'POST' && item.url === '/v1/sandboxes'), JSON.stringify(fake.requests.map((item) => `${item.method} ${item.url}`)))
    check('远程服务收到执行请求', fake.requests.some((item) => item.url.includes('/exec')), JSON.stringify(fake.requests.map((item) => item.url)))
    check('远程沙箱用完被销毁', fake.sandboxes.size === 0, String(fake.sandboxes.size))
    const auditPath = join(ws, '.mini-harness', 'runs', 'remote-run', 'artifacts', 'sandbox-audit.json')
    check('远程审计落盘', existsSync(auditPath))
    if (existsSync(auditPath)) {
      const audit = JSON.parse(await readFile(auditPath, 'utf8'))
      check('远程审计标明 backend=remote', audit.backend === 'remote' && audit.sandboxId.startsWith('sbx-'), JSON.stringify(audit).slice(0, 200))
    }
  } finally {
    fake.server.close()
  }

  const missing = await runCli(['--cwd', ws, '--run', specPath, '--verify-only', '--sandbox-backend', 'remote'])
  check('远程缺 url 直接报错', missing.code === 1 && missing.out.includes('--sandbox-url'), missing.out)
  const badBackend = await runCli(['--cwd', ws, '--run', specPath, '--verify-only', '--sandbox-backend', 'docker'])
  check('不支持的 backend 报错', badBackend.code === 1 && badBackend.out.includes('只支持 local | remote'), badBackend.out)
}

// ============ 3. CLI --parallel：目录里多个 RunSpec 一起跑 ============
{
  const ws = join(tmp, 'parallel-ws')
  const specsDir = join(ws, 'specs')
  await mkdir(specsDir, { recursive: true })
  await writeFile(join(ws, 'ok.mjs'), "console.log('ok')\n", 'utf8')
  for (const id of ['pa', 'pb']) {
    await writeFile(
      join(specsDir, `${id}.json`),
      JSON.stringify({ id, task: `并行任务 ${id}`, verify: [{ id: 'V1', command: 'node ok.mjs', level: 'L1' }] }),
      'utf8',
    )
  }
  const env = { APPDATA: join(tmp, 'appdata'), USERPROFILE: join(tmp, 'home') }
  const result = await runCli(['--cwd', ws, '--mock', '--yes', '--parallel', specsDir], { env })
  check('--parallel 退出码 0', result.code === 0, result.out.slice(-500))
  check('输出有并行标题与两个 Run', result.out.includes('并行执行') && result.out.includes('pa') && result.out.includes('pb'), result.out.slice(0, 400))
  check('输出有结果统计', result.out.includes('通过 2/2'), result.out.slice(-600))
  const reportsDir = join(ws, '.mini-harness', 'parallel')
  check('报告目录生成', existsSync(reportsDir))
  if (existsSync(reportsDir)) {
    const { readdir } = await import('node:fs/promises')
    const dirs = await readdir(reportsDir)
    const reportPath = join(reportsDir, dirs[0], 'report.json')
    check('report.json 存在', existsSync(reportPath), dirs.join(','))
    if (existsSync(reportPath)) {
      const report = JSON.parse(await readFile(reportPath, 'utf8'))
      check('报告里两个 Run 都通过', report.summary.passed === 2 && report.summary.total === 2, JSON.stringify(report.summary))
      check('报告记录了隔离与并发', report.isolate === true && report.concurrency >= 1, JSON.stringify({ isolate: report.isolate, concurrency: report.concurrency }))
    }
  }
}

await rm(tmp, { recursive: true, force: true })
const failed = checks.filter((item) => !item.ok)
console.log(`\n${checks.length - failed.length}/${checks.length} 通过`)
process.exitCode = failed.length ? 1 : 0
