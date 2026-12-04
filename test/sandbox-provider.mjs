// 沙箱后端：本地执行 + 远程 HTTP 沙箱契约（本地假服务模拟云端）。
import { createServer } from 'node:http'
import { exec as execCb } from 'node:child_process'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  SandboxError,
  checkDocker,
  createDockerSandbox,
  createLocalSandbox,
  createRemoteSandbox,
  createSandbox,
  formatAuditLine,
  pullWorkspace,
  pushWorkspace,
} from '../src/sandbox-provider.ts'

const checks = []
function check(name, ok, detail = '') {
  checks.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? `\n      ${String(detail).slice(0, 500)}` : ''}`)
}

const ws = await mkdtemp(join(tmpdir(), 'mh-sandbox-'))

// ============ 1. 本地沙箱 ============
{
  const provider = createLocalSandbox({ workspace: ws, mode: 'standard' })
  check('本地后端标识', provider.backend === 'local' && provider.sandboxId.startsWith('local-'))
  check('本地沙箱有默认限制对象', typeof provider.limits === 'object')

  const echo = await provider.exec('node -e "console.log(\'hello-sandbox\')"')
  check('本地执行成功', echo.exitCode === 0 && echo.output.includes('hello-sandbox'), JSON.stringify(echo))

  const fail = await provider.exec('node -e "process.exit(3)"')
  check('本地执行拿到非零退出码', fail.exitCode === 3, JSON.stringify(fail))

  const timed = await provider.exec('node -e "setTimeout(()=>{}, 5000)"', { timeoutMs: 800 })
  check('本地执行超时会杀掉', timed.timedOut === true && timed.error.includes('超时'), JSON.stringify(timed))

  const secret = await provider.exec('node -e "console.log(process.env.SECRET_KEY||\'none\')"', { env: { SECRET_KEY: 'leak' } })
  check('本地执行剔除密钥环境变量', secret.output.includes('none'), secret.output)

  await provider.putFile('src/a.txt', '内容A')
  check('本地写文件', (await readFile(join(ws, 'src', 'a.txt'), 'utf8')) === '内容A')
  check('本地读文件', (await provider.getFile('src/a.txt')) === '内容A')
  check('本地读不存在的文件返回 undefined', (await provider.getFile('nope.txt')) === undefined)
  check('本地列文件', (await provider.listFiles()).includes('src/a.txt'))

  let rejected = false
  try {
    await provider.putFile('../outside.txt', 'x')
  } catch {
    rejected = true
  }
  check('本地写文件不能越界', rejected)

  const audits = provider.audits()
  check('本地审计记录了 exec', audits.some((item) => item.action === 'exec' && item.exitCode === 0))
  check('本地审计记录了写文件', audits.some((item) => item.action === 'put-file' && item.path === 'src/a.txt'))
  check('审计行可读', formatAuditLine(audits[0]).startsWith('['), formatAuditLine(audits[0]))
  await provider.dispose()
}

// ============ 2. 假远程沙箱服务 ============
{
  const sandboxes = new Map()
  const requests = []
  const server = createServer((req, res) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', async () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      const body = raw ? JSON.parse(raw) : undefined
      requests.push({ method: req.method, url: req.url, auth: req.headers.authorization, body })
      const send = (status, payload) => {
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(payload === undefined ? '' : JSON.stringify(payload))
      }
      const url = new URL(req.url, 'http://127.0.0.1')
      const match = url.pathname.match(/^\/v1\/sandboxes(?:\/([^/]+))?(\/exec|\/files)?$/)
      if (!match) return send(404, { message: 'not found' })
      const [, id, action] = match

      if (req.method === 'POST' && !id) {
        if (req.headers.authorization !== 'Bearer test-token') return send(401, { message: 'unauthorized' })
        const sandboxId = `sbx-${sandboxes.size + 1}`
        const dir = join(ws, `.remote-${sandboxId}`)
        await mkdir(dir, { recursive: true })
        sandboxes.set(sandboxId, { id: sandboxId, dir, limits: body?.limits ?? {}, files: new Map() })
        return send(201, { id: sandboxId })
      }
      const sandbox = sandboxes.get(id)
      if (!sandbox) return send(404, { message: 'no sandbox' })

      if (req.method === 'POST' && action === '/exec') {
        if (typeof body.command !== 'string') return send(400, { message: 'command required' })
        const started = Date.now()
        execCb(body.command, { cwd: sandbox.dir, timeout: body.timeoutMs ?? 10_000, env: { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT } }, (error, stdout, stderr) => {
          const timedOut = Boolean(error && error.killed)
          send(200, {
            exitCode: error && typeof error.code === 'number' ? error.code : error ? null : 0,
            output: `${stdout ?? ''}${stderr ?? ''}`.trim(),
            durationMs: Date.now() - started,
            timedOut,
          })
        })
        return
      }
      if (req.method === 'PUT' && action === '/files') {
        sandbox.files.set(body.path, body.content)
        await mkdir(join(sandbox.dir, join(...body.path.split('/')).replace(/[^\\/]+$/, '')), { recursive: true }).catch(() => {})
        await writeFile(join(sandbox.dir, ...body.path.split('/')), body.content, 'utf8')
        return send(204)
      }
      if (req.method === 'GET' && action === '/files') {
        const path = url.searchParams.get('path')
        if (path) {
          if (!sandbox.files.has(path)) return send(404, { message: 'no file' })
          return send(200, { content: sandbox.files.get(path) })
        }
        return send(200, { files: [...sandbox.files.keys()] })
      }
      if (req.method === 'DELETE' && !action) {
        sandboxes.delete(id)
        return send(204)
      }
      return send(405, { message: 'method not allowed' })
    })
  })
  await new Promise((done) => server.listen(0, '127.0.0.1', done))
  const url = `http://127.0.0.1:${server.address().port}`
  try {
    const provider = await createRemoteSandbox({ url, token: 'test-token', limits: { network: 'none', ttlSec: 60 } })
    check('远程后端标识与 id', provider.backend === 'remote' && provider.sandboxId === 'sbx-1', JSON.stringify(provider.sandboxId))
    check('创建请求带 limits', requests[0].body.limits.network === 'none')
    check('请求带 Bearer token', requests[0].auth === 'Bearer test-token')

    await provider.putFile('a.txt', '远程内容')
    check('远程写文件', (await provider.getFile('a.txt')) === '远程内容')
    check('远程读不存在的文件返回 undefined', (await provider.getFile('missing.txt')) === undefined)
    check('远程列文件', (await provider.listFiles()).includes('a.txt'))

    const echo = await provider.exec('node -e "console.log(\'remote-hello\')"')
    check('远程执行成功', echo.exitCode === 0 && echo.output.includes('remote-hello'), JSON.stringify(echo))
    const fail = await provider.exec('node -e "process.exit(7)"')
    check('远程执行返回非零退出码', fail.exitCode === 7, JSON.stringify(fail))

    const audits = provider.audits()
    check('远程审计含 create/exec/put-file/get-file', ['create', 'exec', 'put-file', 'get-file'].every((action) => audits.some((item) => item.action === action)), JSON.stringify(audits.map((item) => item.action)))
    check('审计命令被截断摘要', audits.filter((item) => item.action === 'exec').every((item) => item.command.length <= 121))

    await provider.dispose()
    check('远程销毁后服务端删除', sandboxes.size === 0)
    check('审计记录 destroy', provider.audits().some((item) => item.action === 'destroy'))
  } finally {
    server.close()
  }
}

// ============ 3. 错误映射与工作区同步 ============
{
  const server = createServer((req, res) => {
    if (req.url === '/v1/sandboxes' && req.method === 'POST') {
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ message: 'boom' }))
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise((done) => server.listen(0, '127.0.0.1', done))
  const url = `http://127.0.0.1:${server.address().port}`
  try {
    let error = null
    try {
      await createRemoteSandbox({ url })
    } catch (caught) {
      error = caught
    }
    check('创建失败抛 SandboxError', error instanceof SandboxError && error.status === 500, String(error))
    check('错误信息带状态码', error && error.message.includes('500'), error?.message)
  } finally {
    server.close()
  }

  let missingUrl = null
  try {
    await createSandbox({ backend: 'remote', workspace: ws })
  } catch (caught) {
    missingUrl = caught
  }
  check('远程缺 url 直接报错', missingUrl && String(missingUrl.message).includes('--sandbox-url'), String(missingUrl))

  const local = await createSandbox({ backend: 'local', workspace: ws })
  check('工厂默认造本地沙箱', local.backend === 'local')
  await local.dispose()
}

// ============ 4. 工作区同步 ============
{
  const syncWs = await mkdtemp(join(tmpdir(), 'mh-sync-'))
  try {
    await mkdir(join(syncWs, 'src'), { recursive: true })
    await mkdir(join(syncWs, 'node_modules', 'pkg'), { recursive: true })
    await mkdir(join(syncWs, '.mini-harness'), { recursive: true })
    await writeFile(join(syncWs, 'src', 'index.mjs'), 'export const x = 1\n', 'utf8')
    await writeFile(join(syncWs, 'package.json'), '{}\n', 'utf8')
    await writeFile(join(syncWs, 'node_modules', 'pkg', 'index.js'), 'ignored', 'utf8')
    await writeFile(join(syncWs, '.mini-harness', 'state.json'), '{}', 'utf8')

    const remote = createLocalSandbox({ workspace: join(syncWs, 'remote') })
    const pushed = await pushWorkspace(remote, syncWs)
    check('同步跳过 node_modules 与 .mini-harness', pushed.files === 2 && pushed.skipped.length === 0, JSON.stringify(pushed))
    check('同步后远端有源文件', (await remote.getFile('src/index.mjs')) === 'export const x = 1\n')
    check('同步后远端没有 node_modules', !(await remote.listFiles()).some((path) => path.startsWith('node_modules')))

    const target = join(syncWs, 'pulled')
    await mkdir(target, { recursive: true })
    await writeFile(join(remote['backend'] === 'local' ? join(syncWs, 'remote') : target, 'result.txt'), 'ok', 'utf8').catch(() => {})
    const pulled = await pullWorkspace(remote, target)
    check('拉回文件数量大于 0', pulled.files >= 2, JSON.stringify(pulled))
    check('拉回的文件内容正确', existsSync(join(target, 'src', 'index.mjs')))
    await remote.dispose()
  } finally {
    await rm(syncWs, { recursive: true, force: true })
  }
}


// ============ 5. Docker 后端（假 docker CLI） ============
{
  const calls = []
  const fakeDocker = async (args) => {
    calls.push(args.join(' '))
    if (args[0] === '--version') return { code: 0, stdout: 'Docker version 27.1.0, build abc', stderr: '' }
    if (args[0] === 'info') return { code: 0, stdout: '27.1.0', stderr: '' }
    if (args[0] === 'image') return { code: 1, stdout: '', stderr: 'No such image' }
    if (args[0] === 'run') return { code: 0, stdout: 'container-id', stderr: '' }
    if (args[0] === 'exec') {
      const command = args[args.length - 1]
      if (command.includes('exit 3')) return { code: 3, stdout: '', stderr: '' }
      if (command.includes('sleep')) return { code: 124, stdout: '', stderr: '', error: 'docker 命令超时' }
      return { code: 0, stdout: 'docker-hello', stderr: '' }
    }
    if (args[0] === 'kill') return { code: 0, stdout: '', stderr: '' }
    if (args[0] === 'rm') return { code: 0, stdout: '', stderr: '' }
    return { code: 0, stdout: '', stderr: '' }
  }

  const dockerWs = await mkdtemp(join(tmpdir(), 'mh-docker-'))
  try {
    const provider = await createDockerSandbox({ workspace: dockerWs, image: 'node:20-slim', limits: { network: 'none', memoryMb: 512, cpuSec: 120 }, runDocker: fakeDocker })
    check('Docker 后端标识', provider.backend === 'docker' && provider.sandboxId.startsWith('mh-'), JSON.stringify(provider.sandboxId))
    const createCall = calls.find((call) => call.startsWith('run '))
    check('docker run 带资源限制与挂载', createCall.includes('--network none') && createCall.includes('--memory 512m') && createCall.includes('-v') && createCall.includes(':/workspace') && createCall.includes('--entrypoint sleep node:20-slim infinity'), createCall)
    const ok = await provider.exec('echo hi')
    check('Docker 执行成功', ok.exitCode === 0 && ok.output.includes('docker-hello'), JSON.stringify(ok))
    const execCall = calls.find((call) => call.startsWith('exec '))
    check('docker exec 在容器工作目录执行', execCall.includes('exec -w /workspace') && execCall.includes('sh -lc echo hi'), execCall)
    const fail = await provider.exec('exit 3')
    check('Docker 非零退出码透传', fail.exitCode === 3, JSON.stringify(fail))
    const timeout = await provider.exec('sleep 999')
    check('Docker 超时会 kill 容器', timeout.timedOut === true && calls.some((call) => call.startsWith('kill ')), JSON.stringify(timeout))
    await provider.putFile('a.txt', 'docker-file')
    check('Docker 后端文件落工作区', (await readFile(join(dockerWs, 'a.txt'), 'utf8')) === 'docker-file')
    check('Docker 后端读文件', (await provider.getFile('a.txt')) === 'docker-file')
    check('Docker 后端列文件', (await provider.listFiles()).includes('a.txt'))
    await provider.dispose()
    check('Docker 销毁容器', calls.some((call) => call.startsWith('rm -f ')), JSON.stringify(calls))
    const audits = provider.audits()
    check('Docker 审计含 create/exec/destroy', ['create', 'exec', 'destroy'].every((action) => audits.some((item) => item.action === action)), JSON.stringify(audits.map((item) => item.action)))

    // 创建失败：daemon 没跑
    let daemonError = null
    try {
      await createDockerSandbox({ workspace: dockerWs, runDocker: async () => ({ code: 1, stdout: '', stderr: 'Cannot connect to the Docker daemon' }) })
    } catch (error) {
      daemonError = error
    }
    check('daemon 没跑时给出提示', daemonError instanceof SandboxError && daemonError.message.includes('Docker daemon'), String(daemonError))

    // 镜像不存在
    let imageError = null
    try {
      await createDockerSandbox({ workspace: dockerWs, image: 'nope:1', runDocker: async () => ({ code: 125, stdout: '', stderr: 'No such image: nope:1' }) })
    } catch (error) {
      imageError = error
    }
    check('镜像不存在时提示先 pull', imageError instanceof SandboxError && imageError.message.includes('docker pull'), String(imageError))

    // doctor
    const doctor = await checkDocker({ image: 'node:20-slim', runDocker: fakeDocker })
    check('doctor 识别 CLI 与 daemon', doctor.cliAvailable === true && doctor.daemonAvailable === true && doctor.daemonVersion === '27.1.0', JSON.stringify(doctor))
    check('doctor 发现镜像缺失并提示', doctor.imageAvailable === false && doctor.hints.some((hint) => hint.includes('docker pull')), JSON.stringify(doctor))
    const noCli = await checkDocker({ runDocker: async () => ({ code: 127, stdout: '', stderr: '', error: 'spawn docker ENOENT' }) })
    check('doctor 识别没装 docker', noCli.cliAvailable === false && noCli.hints.some((hint) => hint.includes('Docker Desktop')), JSON.stringify(noCli))
    const noDaemon = await checkDocker({ runDocker: async (args) => (args[0] === '--version' ? { code: 0, stdout: 'Docker version 27', stderr: '' } : { code: 1, stdout: '', stderr: 'Cannot connect' }) })
    check('doctor 识别 daemon 没跑', noDaemon.daemonAvailable === false && noDaemon.hints.some((hint) => hint.includes('daemon')), JSON.stringify(noDaemon))

    const factoryDocker = await createSandbox({ backend: 'docker', workspace: dockerWs, image: 'node:20-slim', runDocker: fakeDocker })
    check('工厂能造 Docker 沙箱', factoryDocker.backend === 'docker')
    await factoryDocker.dispose()
  } finally {
    await rm(dockerWs, { recursive: true, force: true })
  }
}

await rm(ws, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => undefined)
const failed = checks.filter((item) => !item.ok)
console.log(`\n${checks.length - failed.length}/${checks.length} 通过`)
process.exitCode = failed.length ? 1 : 0
