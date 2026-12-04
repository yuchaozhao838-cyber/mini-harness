// 沙箱执行后端：本地（默认，零依赖）与云端（HTTP 服务，隔离执行 + 审计）。
//
// 设计稿第四阶段要求「云端隔离沙箱、权限与预算、全量审计和产物保存」。
// 这里把「命令在哪执行」抽成 Provider，本地行为不变，远程通过一套最小 HTTP 契约接入：
//   POST   {url}/v1/sandboxes                  { limits }            → { id }
//   POST   {url}/v1/sandboxes/{id}/exec        { command, cwd, timeoutMs, env }
//                                                                   → { exitCode, output, durationMs, timedOut }
//   PUT    {url}/v1/sandboxes/{id}/files       { path, content }    → 204
//   GET    {url}/v1/sandboxes/{id}/files?path= { path }             → { content } | 404
//   GET    {url}/v1/sandboxes/{id}/files                            → { files: [path] }
//   DELETE {url}/v1/sandboxes/{id}                                  → 204
// 鉴权：Authorization: Bearer <token>。每次调用都进审计（动作/路径/命令摘要/退出码/耗时）。
import { spawn } from 'node:child_process'
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import type { SandboxMode } from './sandbox.ts'
import { killTree, scrubEnv } from './sandbox.ts'

export type SandboxBackend = 'local' | 'remote' | 'docker'

export interface SandboxLimits {
  /** 单条命令 CPU 秒上限。 */
  cpuSec?: number
  /** 内存 MB 上限。 */
  memoryMb?: number
  /** 磁盘 MB 上限。 */
  diskMb?: number
  /** 网络策略：none 最严。 */
  network?: 'none' | 'restricted' | 'full'
  /** 沙箱存活秒数，到点自动回收。 */
  ttlSec?: number
}

export interface SandboxExecOptions {
  cwd?: string
  timeoutMs?: number
  signal?: AbortSignal
  env?: NodeJS.ProcessEnv
  mode?: SandboxMode
}

export interface SandboxExecResult {
  exitCode: number | null
  output: string
  durationMs: number
  timedOut: boolean
  error?: string
}

export interface SandboxAudit {
  at: string
  action: 'create' | 'exec' | 'put-file' | 'get-file' | 'list-files' | 'destroy'
  sandboxId: string
  /** 命令摘要（不存完整命令，避免把密钥写进审计）。 */
  command?: string
  path?: string
  exitCode?: number | null
  durationMs?: number
  ok?: boolean
  error?: string
}

export interface SandboxProvider {
  readonly backend: SandboxBackend
  readonly sandboxId: string
  readonly limits: SandboxLimits
  exec(command: string, options?: SandboxExecOptions): Promise<SandboxExecResult>
  putFile(path: string, content: string): Promise<void>
  getFile(path: string): Promise<string | undefined>
  listFiles(): Promise<string[]>
  dispose(): Promise<void>
  audits(): SandboxAudit[]
}

/** 远程沙箱返回非 2xx 时抛这个，带状态码和响应尾巴，方便排查。 */
export class SandboxError extends Error {
  status: number
  body: string
  constructor(message: string, status: number, body: string) {
    super(message)
    this.name = 'SandboxError'
    this.status = status
    this.body = body
  }
}

/** 审计里只留命令的前 120 个字符，避免把 token 之类的参数写进去。 */
function summarizeCommand(command: string): string {
  const compact = command.replace(/\s+/g, ' ').trim()
  return compact.length > 120 ? `${compact.slice(0, 120)}…` : compact
}

/** 同步工作区时要跳过的目录：这些要么是本地状态，要么体积大且可重建。 */
export const SYNC_EXCLUDES = ['.mini-harness', 'node_modules', '.git', 'dist', 'out', '.cache', 'coverage']

async function walkFiles(root: string, current = root, out: string[] = []): Promise<string[]> {
  let entries
  try {
    entries = await readdir(current, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    if (SYNC_EXCLUDES.includes(entry.name)) continue
    const abs = join(current, entry.name)
    if (entry.isDirectory()) await walkFiles(root, abs, out)
    else if (entry.isFile()) out.push(relative(root, abs).split('\\').join('/'))
  }
  return out
}

/** 把工作区文件推到沙箱里（远程执行前用）。 */
export async function pushWorkspace(provider: SandboxProvider, workspace: string, options: { maxFiles?: number; maxBytes?: number } = {}): Promise<{ files: number; bytes: number; skipped: string[] }> {
  const maxFiles = options.maxFiles ?? 2_000
  const maxBytes = options.maxBytes ?? 8 * 1024 * 1024
  const paths = await walkFiles(workspace)
  const skipped: string[] = []
  let files = 0
  let bytes = 0
  for (const path of paths) {
    const abs = join(workspace, path)
    let size = 0
    try {
      size = (await stat(abs)).size
    } catch {
      continue
    }
    if (files >= maxFiles || bytes + size > maxBytes) {
      skipped.push(path)
      continue
    }
    const content = await readFile(abs, 'utf8')
    await provider.putFile(path, content)
    files += 1
    bytes += size
  }
  return { files, bytes, skipped }
}

/** 把沙箱里的文件拉回本地工作区（执行后收集产物用）。 */
export async function pullWorkspace(provider: SandboxProvider, workspace: string, options: { only?: string[] } = {}): Promise<{ files: number }> {
  const paths = options.only ? options.only : await provider.listFiles()
  let files = 0
  for (const path of paths) {
    if (path.startsWith('.mini-harness/')) continue
    const content = await provider.getFile(path)
    if (content === undefined) continue
    const abs = join(workspace, path)
    await mkdir(dirname(abs), { recursive: true })
    await writeFile(abs, content, 'utf8')
    files += 1
  }
  return { files }
}

/* ------------------------------- 本地后端 ------------------------------- */

export interface LocalSandboxOptions {
  workspace: string
  mode?: SandboxMode
  limits?: SandboxLimits
  env?: NodeJS.ProcessEnv
}

/** 本地沙箱：就是现在这套（工作目录固定 + 环境变量清洗 + 进程树清理）。 */
export function createLocalSandbox(options: LocalSandboxOptions): SandboxProvider {
  const workspace = resolve(options.workspace)
  const mode = options.mode ?? 'standard'
  const limits = options.limits ?? {}
  const audit: SandboxAudit[] = []
  const sandboxId = `local-${process.pid}`

  return {
    backend: 'local',
    sandboxId,
    limits,
    audits: () => audit.slice(),
    async exec(command, execOptions = {}) {
      const timeoutMs = execOptions.timeoutMs ?? (limits.cpuSec ? limits.cpuSec * 1000 : 180_000)
      const cwd = execOptions.cwd ? resolve(workspace, execOptions.cwd) : workspace
      const { env } = scrubEnv({ ...process.env, ...options.env, ...execOptions.env }, execOptions.mode ?? mode)
      const started = Date.now()
      const result = await new Promise<SandboxExecResult>((done) => {
        let settled = false
        const finish = (value: SandboxExecResult): void => {
          if (settled) return
          settled = true
          done(value)
        }
        let child: ReturnType<typeof spawn> | null = null
        try {
          child = spawn(command, {
            cwd,
            env,
            shell: true,
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true,
          })
        } catch (error) {
          finish({ exitCode: null, output: '', durationMs: 0, timedOut: false, error: error instanceof Error ? error.message : String(error) })
          return
        }
        let stdout = ''
        let stderr = ''
        const cap = (text: string): string => (text.length > 60_000 ? text.slice(-60_000) : text)
        child.stdout?.on('data', (chunk: Buffer) => {
          stdout = cap(stdout + chunk.toString('utf8'))
        })
        child.stderr?.on('data', (chunk: Buffer) => {
          stderr = cap(stderr + chunk.toString('utf8'))
        })
        const timer = setTimeout(() => {
          killTree(child?.pid)
          finish({ exitCode: null, output: `${stdout}${stderr}`.trim(), durationMs: Date.now() - started, timedOut: true, error: `命令超时（${timeoutMs}ms）` })
        }, timeoutMs)
        child.on('error', (error) => {
          clearTimeout(timer)
          finish({ exitCode: null, output: `${stdout}${stderr}`.trim(), durationMs: Date.now() - started, timedOut: false, error: error.message })
        })
        child.on('close', (code) => {
          clearTimeout(timer)
          finish({ exitCode: code, output: `${stdout}${stderr}`.trim(), durationMs: Date.now() - started, timedOut: false })
        })
        execOptions.signal?.addEventListener('abort', () => {
          killTree(child?.pid)
          finish({ exitCode: null, output: `${stdout}${stderr}`.trim(), durationMs: Date.now() - started, timedOut: false, error: '任务被中断' })
        })
      })
      audit.push({
        at: new Date().toISOString(),
        action: 'exec',
        sandboxId,
        command: summarizeCommand(command),
        exitCode: result.exitCode,
        durationMs: result.durationMs,
        ok: result.exitCode === 0,
        error: result.error,
      })
      return result
    },
    async putFile(path, content) {
      const abs = resolve(workspace, path)
      const rel = relative(workspace, abs)
      if (rel.startsWith('..') || isAbsolute(rel)) throw new Error(`拒绝写入工作区之外的路径：${path}`)
      await mkdir(dirname(abs), { recursive: true })
      await writeFile(abs, content, 'utf8')
      audit.push({ at: new Date().toISOString(), action: 'put-file', sandboxId, path, ok: true })
    },
    async getFile(path) {
      const abs = resolve(workspace, path)
      try {
        const content = await readFile(abs, 'utf8')
        audit.push({ at: new Date().toISOString(), action: 'get-file', sandboxId, path, ok: true })
        return content
      } catch {
        audit.push({ at: new Date().toISOString(), action: 'get-file', sandboxId, path, ok: false })
        return undefined
      }
    },
    async listFiles() {
      const files = await walkFiles(workspace)
      audit.push({ at: new Date().toISOString(), action: 'list-files', sandboxId, ok: true })
      return files
    },
    async dispose() {
      audit.push({ at: new Date().toISOString(), action: 'destroy', sandboxId, ok: true })
    },
  }
}

/* ------------------------------- Docker 后端 ------------------------------- */

export interface DockerRunResult {
  code: number
  stdout: string
  stderr: string
  error?: string
}

export type DockerRunner = (args: string[], options?: { timeoutMs?: number }) => Promise<DockerRunResult>

/** 默认 Docker 执行器：spawn docker CLI，超时杀进程。 */
export const spawnDocker: DockerRunner = (args, options = {}) =>
  new Promise((done) => {
    const child = spawn('docker', args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    let stdout = ''
    let stderr = ''
    let settled = false
    const finish = (value: DockerRunResult): void => {
      if (settled) return
      settled = true
      done(value)
    }
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL')
      } catch {
        /* ignore */
      }
      finish({ code: 124, stdout, stderr, error: 'docker 命令超时' })
    }, options.timeoutMs ?? 300_000)
    child.stdout.on('data', (chunk) => (stdout = (stdout + chunk.toString()).slice(-60_000)))
    child.stderr.on('data', (chunk) => (stderr = (stderr + chunk.toString()).slice(-60_000)))
    child.on('error', (error) => {
      clearTimeout(timer)
      finish({ code: 127, stdout, stderr, error: error.message })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      finish({ code: code ?? 1, stdout, stderr })
    })
  })

export interface DockerSandboxOptions {
  workspace: string
  /** 容器镜像，默认 node:20-slim（自带 node/npm，适合 JS/TS 项目）。 */
  image?: string
  limits?: SandboxLimits
  /** 注入 Docker 执行器（测试用）。 */
  runDocker?: DockerRunner
}

function dockerNetwork(limits: SandboxLimits): string {
  return limits.network === 'none' ? 'none' : limits.network === 'full' ? 'bridge' : 'none'
}

/**
 * Docker 后端：命令在容器里执行，工作区以卷挂载进容器。
 * 隔离边界 = 容器（独立进程/文件系统命名空间），不是本机进程。
 * 需要本机有 docker CLI 和可用的 daemon；没有时 create 直接报错并给出提示。
 */
export async function createDockerSandbox(options: DockerSandboxOptions): Promise<SandboxProvider> {
  const workspace = resolve(options.workspace)
  const image = options.image ?? 'node:20-slim'
  const limits = options.limits ?? { network: 'none', ttlSec: 900, cpuSec: 300 }
  const run = options.runDocker ?? spawnDocker
  const containerName = `mh-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`
  const audit: SandboxAudit[] = []

  const record = (item: Omit<SandboxAudit, 'at' | 'sandboxId'>): void => {
    audit.push({ at: new Date().toISOString(), sandboxId: containerName, ...item })
  }

  const runArgs = [
    'run', '-d', '--rm', '--name', containerName,
    '--network', dockerNetwork(limits),
    '--cpus', String(limits.cpuSec ? Math.max(0.25, Math.min(4, limits.cpuSec / 60)) : 1),
    '--memory', `${limits.memoryMb ?? 1024}m`,
    '--pids-limit', '512',
    '-v', `${workspace}:/workspace`,
    '-w', '/workspace',
    '--entrypoint', 'sleep', image, 'infinity',
  ]
  const created = await run(runArgs, { timeoutMs: 120_000 })
  if (created.code !== 0) {
    const combined = `${created.stderr}${created.error ?? ''}`
    const hint = /ENOENT|not recognized|不是内部或外部命令|无法将/i.test(combined)
      ? '（没找到 docker CLI：Windows 装 Docker Desktop，Linux 装 docker.io / docker-ce；装好先跑 docker run --rm hello-world）'
      : /Cannot connect|daemon|not running|dockerDesktopLinuxEngine/i.test(combined)
        ? '（Docker daemon 没在跑：Windows 装 Docker Desktop 并启动；Linux 起 docker.service）'
        : /No such image|pull access denied|not found/i.test(created.stderr)
          ? `（镜像 ${image} 不存在：先 docker pull ${image}，或换 --sandbox-image）`
          : ''
    throw new SandboxError(`创建 Docker 容器失败（docker ${runArgs[0]} 退出码 ${created.code}）${hint}`, created.code, created.stderr.slice(-800))
  }
  record({ action: 'create', ok: true, command: `image=${image}` })

  const fileProvider = createLocalSandbox({ workspace, mode: 'standard', limits })

  const provider: SandboxProvider = {
    backend: 'docker',
    sandboxId: containerName,
    limits,
    audits: () => [...audit, ...fileProvider.audits().filter((item) => item.action !== 'exec')],
    async exec(command, execOptions = {}) {
      const timeoutMs = execOptions.timeoutMs ?? (limits.cpuSec ? limits.cpuSec * 1000 : 180_000)
      const cwd = execOptions.cwd && execOptions.cwd !== '.' ? `/workspace/${execOptions.cwd.replace(/^[.][/\\]/, '')}` : '/workspace'
      const envArgs: string[] = []
      for (const [key, value] of Object.entries(execOptions.env ?? {})) {
        if (typeof value === 'string') envArgs.push('-e', `${key}=${value}`)
      }
      const started = Date.now()
      const result = await run(['exec', '-w', cwd, ...envArgs, containerName, 'sh', '-lc', command], { timeoutMs })
      const timedOut = result.code === 124
      const value: SandboxExecResult = {
        exitCode: timedOut ? null : result.code,
        output: `${result.stdout}${result.stderr}`.trim(),
        durationMs: Date.now() - started,
        timedOut,
        error: result.error,
      }
      if (timedOut) {
        await run(['kill', containerName], { timeoutMs: 30_000 }).catch(() => undefined)
        value.error = `命令超时（${timeoutMs}ms），已 kill 容器`
      }
      record({ action: 'exec', command: summarizeCommand(command), exitCode: value.exitCode, durationMs: value.durationMs, ok: value.exitCode === 0, error: value.error })
      return value
    },
    putFile: (path, content) => fileProvider.putFile(path, content),
    getFile: (path) => fileProvider.getFile(path),
    listFiles: () => fileProvider.listFiles(),
    async dispose() {
      const removed = await run(['rm', '-f', containerName], { timeoutMs: 60_000 })
      record({ action: 'destroy', ok: removed.code === 0, error: removed.code === 0 ? undefined : removed.stderr.slice(-300) })
    },
  }
  return provider
}

export interface DockerDoctorReport {
  cliAvailable: boolean
  cliVersion?: string
  daemonAvailable: boolean
  daemonVersion?: string
  image?: string
  imageAvailable?: boolean
  hints: string[]
}

/** 检查 Docker 是否可用（--sandbox-check 用），不创建容器。 */
export async function checkDocker(options: { image?: string; runDocker?: DockerRunner } = {}): Promise<DockerDoctorReport> {
  const run = options.runDocker ?? spawnDocker
  const hints: string[] = []
  const version = await run(['--version'], { timeoutMs: 20_000 })
  const cliAvailable = version.code === 0 && /docker/i.test(`${version.stdout}${version.stderr}`)
  const report: DockerDoctorReport = { cliAvailable, daemonAvailable: false, hints }
  if (!cliAvailable) {
    hints.push('没找到 docker CLI：Windows 装 Docker Desktop（含 WSL2），Linux 装 docker.io / docker-ce')
    hints.push('装好后运行 docker run --rm hello-world 确认 daemon 正常')
    return report
  }
  report.cliVersion = version.stdout.trim().split('\n')[0]
  const info = await run(['info', '--format', '{{.ServerVersion}}'], { timeoutMs: 30_000 })
  report.daemonAvailable = info.code === 0 && info.stdout.trim().length > 0
  if (!report.daemonAvailable) {
    hints.push('docker daemon 没在跑：Windows 启动 Docker Desktop；Linux systemctl start docker')
    return report
  }
  report.daemonVersion = info.stdout.trim()
  if (options.image) {
    report.image = options.image
    const inspect = await run(['image', 'inspect', options.image], { timeoutMs: 30_000 })
    report.imageAvailable = inspect.code === 0
    if (!report.imageAvailable) hints.push(`镜像 ${options.image} 不存在：docker pull ${options.image}`)
  }
  return report
}

/* ------------------------------- 远程后端 ------------------------------- */

export interface RemoteSandboxOptions {
  url: string
  token?: string
  limits?: SandboxLimits
  fetchImpl?: typeof fetch
  timeoutMs?: number
}

interface RemoteSandboxState {
  provider: SandboxProvider
  sandboxId: string
}

/** 远程沙箱：命令发到 HTTP 服务执行，工作区文件按需同步。 */
export async function createRemoteSandbox(options: RemoteSandboxOptions): Promise<SandboxProvider> {
  const base = options.url.replace(/\/+$/, '')
  const doFetch = options.fetchImpl ?? fetch
  const limits = options.limits ?? { network: 'restricted', ttlSec: 900 }
  const timeoutMs = options.timeoutMs ?? 30_000
  const audit: SandboxAudit[] = []
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (options.token) headers.authorization = `Bearer ${options.token}`

  const request = async (method: string, path: string, body?: unknown): Promise<{ status: number; json: unknown; text: string }> => {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const response = await doFetch(`${base}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      })
      const text = await response.text()
      let json: unknown = undefined
      if (text) {
        try {
          json = JSON.parse(text)
        } catch {
          json = undefined
        }
      }
      return { status: response.status, json, text }
    } finally {
      clearTimeout(timer)
    }
  }

  const created = await request('POST', '/v1/sandboxes', { limits })
  if (created.status < 200 || created.status >= 300) {
    throw new SandboxError(`创建远程沙箱失败（HTTP ${created.status}）`, created.status, created.text.slice(-500))
  }
  const sandboxId = String((created.json as Record<string, unknown> | undefined)?.id ?? '')
  if (!sandboxId) throw new SandboxError('远程沙箱没有返回 id', created.status, created.text.slice(-500))

  const provider: SandboxProvider = {
    backend: 'remote',
    sandboxId,
    limits,
    audits: () => audit.slice(),
    async exec(command, execOptions = {}) {
      const started = Date.now()
      try {
        const response = await request('POST', `/v1/sandboxes/${encodeURIComponent(sandboxId)}/exec`, {
          command,
          cwd: execOptions.cwd,
          timeoutMs: execOptions.timeoutMs ?? (limits.cpuSec ? limits.cpuSec * 1000 : 180_000),
          env: execOptions.env,
        })
        if (response.status < 200 || response.status >= 300) {
          throw new SandboxError(`远程执行失败（HTTP ${response.status}）`, response.status, response.text.slice(-500))
        }
        const payload = (response.json ?? {}) as Record<string, unknown>
        const result: SandboxExecResult = {
          exitCode: typeof payload.exitCode === 'number' ? payload.exitCode : null,
          output: typeof payload.output === 'string' ? payload.output : '',
          durationMs: typeof payload.durationMs === 'number' ? payload.durationMs : Date.now() - started,
          timedOut: payload.timedOut === true,
          error: typeof payload.error === 'string' ? payload.error : undefined,
        }
        audit.push({
          at: new Date().toISOString(),
          action: 'exec',
          sandboxId,
          command: summarizeCommand(command),
          exitCode: result.exitCode,
          durationMs: result.durationMs,
          ok: result.exitCode === 0,
          error: result.error,
        })
        return result
      } catch (error) {
        audit.push({
          at: new Date().toISOString(),
          action: 'exec',
          sandboxId,
          command: summarizeCommand(command),
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        })
        throw error
      }
    },
    async putFile(path, content) {
      const response = await request('PUT', `/v1/sandboxes/${encodeURIComponent(sandboxId)}/files`, { path, content })
      const ok = response.status >= 200 && response.status < 300
      audit.push({ at: new Date().toISOString(), action: 'put-file', sandboxId, path, ok, error: ok ? undefined : `HTTP ${response.status}` })
      if (!ok) throw new SandboxError(`远程写文件失败（HTTP ${response.status}）`, response.status, response.text.slice(-500))
    },
    async getFile(path) {
      const response = await request('GET', `/v1/sandboxes/${encodeURIComponent(sandboxId)}/files?path=${encodeURIComponent(path)}`)
      if (response.status === 404) {
        audit.push({ at: new Date().toISOString(), action: 'get-file', sandboxId, path, ok: false })
        return undefined
      }
      const ok = response.status >= 200 && response.status < 300
      audit.push({ at: new Date().toISOString(), action: 'get-file', sandboxId, path, ok })
      if (!ok) throw new SandboxError(`远程读文件失败（HTTP ${response.status}）`, response.status, response.text.slice(-500))
      const payload = (response.json ?? {}) as Record<string, unknown>
      return typeof payload.content === 'string' ? payload.content : undefined
    },
    async listFiles() {
      const response = await request('GET', `/v1/sandboxes/${encodeURIComponent(sandboxId)}/files`)
      const ok = response.status >= 200 && response.status < 300
      audit.push({ at: new Date().toISOString(), action: 'list-files', sandboxId, ok })
      if (!ok) throw new SandboxError(`远程列文件失败（HTTP ${response.status}）`, response.status, response.text.slice(-500))
      const payload = (response.json ?? {}) as Record<string, unknown>
      return Array.isArray(payload.files) ? payload.files.map((item) => String(item)) : []
    },
    async dispose() {
      try {
        await request('DELETE', `/v1/sandboxes/${encodeURIComponent(sandboxId)}`)
        audit.push({ at: new Date().toISOString(), action: 'destroy', sandboxId, ok: true })
      } catch (error) {
        audit.push({ at: new Date().toISOString(), action: 'destroy', sandboxId, ok: false, error: error instanceof Error ? error.message : String(error) })
      }
    },
  }
  audit.push({ at: new Date().toISOString(), action: 'create', sandboxId, ok: true })
  return provider
}

/* ------------------------------- 工厂 ------------------------------- */

export interface CreateSandboxOptions {
  backend: SandboxBackend
  workspace: string
  mode?: SandboxMode
  limits?: SandboxLimits
  /** 远程后端必填。 */
  url?: string
  token?: string
  fetchImpl?: typeof fetch
  env?: NodeJS.ProcessEnv
  /** Docker 后端用。 */
  image?: string
  runDocker?: DockerRunner
}

/** 按 backend 创建沙箱；远程缺 url / docker 不可用时直接报错（不静默退回本地）。 */
export async function createSandbox(options: CreateSandboxOptions): Promise<SandboxProvider> {
  if (options.backend === 'docker') {
    return createDockerSandbox({ workspace: options.workspace, image: options.image, limits: options.limits, runDocker: options.runDocker })
  }
  if (options.backend === 'remote') {
    if (!options.url) throw new Error('远程沙箱需要 --sandbox-url（例如 http://127.0.0.1:8080）')
    return createRemoteSandbox({ url: options.url, token: options.token, limits: options.limits, fetchImpl: options.fetchImpl })
  }
  return createLocalSandbox({ workspace: options.workspace, mode: options.mode, limits: options.limits, env: options.env })
}

/** 审计写进 Run 目录用的一行摘要。 */
export function formatAuditLine(item: SandboxAudit): string {
  const parts = [`[${item.action}]`, item.sandboxId]
  if (item.path) parts.push(item.path)
  if (item.command) parts.push(`"${item.command}"`)
  if (item.exitCode !== undefined) parts.push(`exit=${item.exitCode}`)
  if (item.durationMs !== undefined) parts.push(`${item.durationMs}ms`)
  if (item.ok === false) parts.push(`FAILED${item.error ? `: ${item.error}` : ''}`)
  return parts.join(' ')
}
