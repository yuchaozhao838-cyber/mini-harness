// 参考远程沙箱服务：实现 mini-harness 的沙箱 HTTP 契约，本地起一个就能当「云端」用。
//
//   node scripts/sandbox-server.mjs --port 8787 [--token secret] [--root 目录]
//
// 契约（与 src/sandbox-provider.ts 一致）：
//   POST   /v1/sandboxes                  { limits }          → { id }
//   POST   /v1/sandboxes/{id}/exec        { command, cwd, timeoutMs, env }
//                                                              → { exitCode, output, durationMs, timedOut }
//   PUT    /v1/sandboxes/{id}/files       { path, content }   → 204
//   GET    /v1/sandboxes/{id}/files?path=                     → { content } | 404
//   GET    /v1/sandboxes/{id}/files                           → { files: [path] }
//   DELETE /v1/sandboxes/{id}                                 → 204
//
// 说明：这是「进程级隔离」的参考实现（每个沙箱一个独立临时目录 + 清洗过的环境变量），
// 不是 OS 级隔离；真要上云请换成容器/微虚拟机实现同一套契约。
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

const argv = process.argv.slice(2)
const argValue = (name, fallback) => {
  const index = argv.indexOf(name)
  return index !== -1 ? argv[index + 1] : fallback
}
const port = Number(argValue('--port', '8787'))
const token = argValue('--token', '')
const root = resolve(argValue('--root', join(tmpdir(), 'mini-harness-sandboxes')))
const ttlSec = Number(argValue('--ttl', '900'))

const sandboxes = new Map()

async function createSandbox(limits = {}) {
  const id = `sbx-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  const dir = await mkdtemp(join(root, `${id}-`))
  const sandbox = { id, dir, limits, files: new Set(), createdAt: Date.now() }
  sandboxes.set(id, sandbox)
  return sandbox
}

async function destroySandbox(id) {
  const sandbox = sandboxes.get(id)
  if (!sandbox) return false
  sandboxes.delete(id)
  await rm(sandbox.dir, { recursive: true, force: true }).catch(() => {})
  return true
}

function runCommand(sandbox, body) {
  return new Promise((done) => {
    const started = Date.now()
    const cwd = body.cwd && body.cwd !== '.' ? resolve(sandbox.dir, body.cwd) : sandbox.dir
    const env = {
      PATH: process.env.PATH,
      SYSTEMROOT: process.env.SYSTEMROOT,
      TEMP: process.env.TEMP,
      TMP: process.env.TMP,
      ...(body.env ?? {}),
    }
    let stdout = ''
    let stderr = ''
    const child = spawn(body.command, { cwd, env, shell: true, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    const timer = setTimeout(() => {
      try {
        spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
      } catch {
        child.kill('SIGKILL')
      }
      done({ exitCode: null, output: `${stdout}${stderr}`.trim(), durationMs: Date.now() - started, timedOut: true })
    }, body.timeoutMs ?? 60_000)
    child.stdout.on('data', (chunk) => (stdout = (stdout + chunk.toString()).slice(-60_000)))
    child.stderr.on('data', (chunk) => (stderr = (stderr + chunk.toString()).slice(-60_000)))
    child.on('close', (code) => {
      clearTimeout(timer)
      done({ exitCode: code, output: `${stdout}${stderr}`.trim(), durationMs: Date.now() - started, timedOut: false })
    })
    child.on('error', (error) => {
      clearTimeout(timer)
      done({ exitCode: null, output: error.message, durationMs: Date.now() - started, timedOut: false })
    })
  })
}

const server = createServer(async (req, res) => {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const raw = Buffer.concat(chunks).toString('utf8')
  let body
  try {
    body = raw ? JSON.parse(raw) : {}
  } catch {
    res.writeHead(400, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ message: 'invalid json' }))
    return
  }
  const send = (status, payload) => {
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(payload === undefined ? '' : JSON.stringify(payload))
  }
  const url = new URL(req.url, 'http://127.0.0.1')
  const match = url.pathname.match(/^\/v1\/sandboxes(?:\/([^/]+))?(\/exec|\/files)?$/)
  if (!match) return send(404, { message: 'not found' })

  if (token && req.headers.authorization !== `Bearer ${token}`) return send(401, { message: 'unauthorized' })

  const [, id, action] = match
  if (req.method === 'POST' && !id) {
    const sandbox = await createSandbox(body.limits ?? {})
    console.log(`[create] ${sandbox.id} ${JSON.stringify(body.limits ?? {})}`)
    return send(201, { id: sandbox.id })
  }
  const sandbox = sandboxes.get(id)
  if (!sandbox) return send(404, { message: 'no sandbox' })

  if (req.method === 'POST' && action === '/exec') {
    if (typeof body.command !== 'string') return send(400, { message: 'command required' })
    const result = await runCommand(sandbox, body)
    console.log(`[exec] ${sandbox.id} exit=${result.exitCode} ${String(body.command).slice(0, 80)}`)
    return send(200, result)
  }
  if (req.method === 'PUT' && action === '/files') {
    if (typeof body.path !== 'string' || typeof body.content !== 'string') return send(400, { message: 'path/content required' })
    const abs = resolve(sandbox.dir, body.path)
    if (!abs.startsWith(sandbox.dir)) return send(400, { message: 'path escapes sandbox' })
    await mkdir(dirname(abs), { recursive: true })
    await writeFile(abs, body.content, 'utf8')
    sandbox.files.add(body.path)
    return send(204)
  }
  if (req.method === 'GET' && action === '/files') {
    const path = url.searchParams.get('path')
    if (path) {
      try {
        return send(200, { content: await readFile(resolve(sandbox.dir, path), 'utf8') })
      } catch {
        return send(404, { message: 'no file' })
      }
    }
    return send(200, { files: [...sandbox.files] })
  }
  if (req.method === 'DELETE' && !action) {
    await destroySandbox(id)
    console.log(`[destroy] ${id}`)
    return send(204)
  }
  return send(405, { message: 'method not allowed' })
})

// TTL 回收：过期的沙箱自动删，避免测试泄漏。
setInterval(() => {
  const now = Date.now()
  for (const sandbox of sandboxes.values()) {
    const limit = (sandbox.limits.ttlSec ?? ttlSec) * 1000
    if (now - sandbox.createdAt > limit) void destroySandbox(sandbox.id)
  }
}, 30_000).unref()

await mkdir(root, { recursive: true })
server.listen(port, '127.0.0.1', () => {
  console.log(`sandbox server: http://127.0.0.1:${port}  root=${root}${token ? '  token=***' : ''}`)
})
