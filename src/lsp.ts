import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { delimiter, extname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { killTree } from './sandbox.ts'

/**
 * 最小 LSP 客户端：只做「打开文件 → 收诊断」这一条链路。
 * 不引第三方库，JSON-RPC 走 stdio 的 Content-Length 分帧。
 */

export type DiagnosticSeverity = 'error' | 'warning' | 'info' | 'hint'

export interface Diagnostic {
  /** 相对工作目录的路径 */
  file: string
  line: number
  column: number
  severity: DiagnosticSeverity
  message: string
  source?: string
}

export interface LspServerSpec {
  command: string
  args: string[]
}

const LANGUAGE_IDS: Record<string, string> = {
  '.ts': 'typescript',
  '.mts': 'typescript',
  '.cts': 'typescript',
  '.tsx': 'typescriptreact',
  '.js': 'javascript',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.jsx': 'javascriptreact',
  '.vue': 'vue',
  '.svelte': 'svelte',
  '.py': 'python',
  '.rs': 'rust',
  '.go': 'go',
  '.c': 'c',
  '.h': 'c',
  '.cpp': 'cpp',
  '.cc': 'cpp',
  '.hpp': 'cpp',
  '.java': 'java',
  '.json': 'json',
  '.css': 'css',
  '.scss': 'scss',
  '.html': 'html',
  '.md': 'markdown',
  '.yaml': 'yaml',
  '.yml': 'yaml',
  '.sh': 'shellscript',
  '.ps1': 'powershell',
}

/** 扩展名 → LSP languageId。 */
export function languageIdFor(file: string, overrides: Record<string, string> = {}): string {
  const ext = extname(file).toLowerCase()
  return overrides[ext] ?? LANGUAGE_IDS[ext] ?? 'plaintext'
}

const SEVERITY: Record<number, DiagnosticSeverity> = {
  1: 'error',
  2: 'warning',
  3: 'info',
  4: 'hint',
}

/** 在 PATH 里找可执行文件（不 spawn，纯文件探测）。Windows 上优先 .cmd/.exe，无扩展名的 sh 脚本跑不了。 */
export function findExecutable(name: string): string | null {
  const exts = process.platform === 'win32' ? ['.cmd', '.exe', '.bat', ''] : ['']
  const dirs = (process.env.PATH ?? '').split(delimiter).filter(Boolean)
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = join(dir, `${name}${ext}`)
      try {
        if (existsSync(candidate)) return candidate
      } catch {
        /* ignore */
      }
    }
  }
  return null
}

/**
 * URI 归一化后再比较。
 * 不同服务器的写法不一致：`file:///C:/a.ts`、`file:///c%3A/a.ts`、`file:///c:/a.ts` 都要认。
 */
export function uriKey(uri: string): string {
  let text = uri
  try {
    text = decodeURIComponent(uri)
  } catch {
    /* 保持原样 */
  }
  return text
    .replace(/^file:\/{2,}/i, '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .toLowerCase()
}

/** 绝对路径 → 相对工作目录的路径（统一用 /）。 */
export function relOfPath(workspace: string, absPath: string): string {
  const norm = (p: string): string => p.replace(/\\/g, '/').replace(/\/+$/, '')
  const root = norm(workspace)
  const target = norm(absPath)
  const rel = target.toLowerCase().startsWith(root.toLowerCase()) ? target.slice(root.length) : target
  return rel.replace(/^[\\/]+/, '')
}

/** 项目本地的 node_modules/.bin（大多数语言服务器是装在项目里的，不在 PATH 上）。 */
export function findLocalExecutable(workspace: string, name: string): string | null {
  const exts = process.platform === 'win32' ? ['.cmd', '.exe', '.bat', ''] : ['']
  for (const ext of exts) {
    const candidate = join(workspace, 'node_modules', '.bin', `${name}${ext}`)
    try {
      if (existsSync(candidate)) return candidate
    } catch {
      /* ignore */
    }
  }
  return null
}

/** 按文件类型挑一个已安装的语言服务器：先看项目本地，再看 PATH。 */
export function detectServer(file: string, workspace?: string): LspServerSpec | null {
  const ext = extname(file).toLowerCase()
  const candidates: Array<{ command: string; args: string[]; exts: string[] }> = [
    { command: 'typescript-language-server', args: ['--stdio'], exts: ['.ts', '.mts', '.cts', '.tsx', '.js', '.mjs', '.cjs', '.jsx'] },
    { command: 'pyright-langserver', args: ['--stdio'], exts: ['.py'] },
    { command: 'pylsp', args: [], exts: ['.py'] },
    { command: 'rust-analyzer', args: [], exts: ['.rs'] },
    { command: 'gopls', args: [], exts: ['.go'] },
    { command: 'clangd', args: [], exts: ['.c', '.h', '.cpp', '.cc', '.hpp'] },
    { command: 'vscode-json-language-server', args: ['--stdio'], exts: ['.json'] },
  ]
  for (const candidate of candidates) {
    if (!candidate.exts.includes(ext)) continue
    const found = (workspace ? findLocalExecutable(workspace, candidate.command) : null) ?? findExecutable(candidate.command)
    if (found) return { command: found, args: candidate.args }
  }
  return null
}

/* ------------------------------- JSON-RPC 传输 ------------------------------ */

interface RpcMessage {
  jsonrpc: '2.0'
  id?: number
  method?: string
  params?: unknown
  result?: unknown
  error?: { code: number; message: string }
}

class RpcConnection {
  private child: ChildProcess
  private buffer = Buffer.alloc(0)
  private nextId = 1
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>()
  private listeners: Array<(msg: RpcMessage) => void> = []
  private stderrTail = ''
  private closed = false

  constructor(command: string, args: string[], cwd: string) {
    // Windows 上 .cmd/.bat 必须过 shell；过 shell 时路径要用反斜杠并整体加引号，
    // 否则 cmd.exe 会把 node_modules/.bin/xxx.cmd 里的 / 当成参数分隔符。
    const needsShell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(command)
    const quote = (s: string): string => (/[\s"]/.test(s) ? `"${s}"` : s)
    if (needsShell) {
      const commandLine = [quote(command.replace(/\//g, '\\')), ...args.map(quote)].join(' ')
      this.child = spawn(commandLine, { cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, shell: true })
    } else {
      this.child = spawn(command, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    }
    this.child.stdout?.on('data', (chunk: Buffer) => this.onData(chunk))
    this.child.stderr?.on('data', (chunk: Buffer) => {
      // 只留尾部，报错时能看出服务器为什么起不来
      this.stderrTail = `${this.stderrTail}${chunk.toString('utf8')}`.slice(-2000)
    })
    const fail = (message: string): void => {
      this.closed = true
      const detail = this.stderrTail.trim() ? `：${this.stderrTail.trim().split(/\r?\n/).slice(-3).join(' ')}` : ''
      for (const [, waiter] of this.pending) waiter.reject(new Error(`${message}${detail}`))
      this.pending.clear()
      this.release()
    }
    this.child.on('exit', () => fail('语言服务器已退出'))
    this.child.on('error', (error) => fail(`语言服务器启动失败：${error.message}`))
  }

  get alive(): boolean {
    return !this.closed
  }

  onMessage(listener: (msg: RpcMessage) => void): void {
    this.listeners.push(listener)
  }

  private onData(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk])
    for (;;) {
      const headerEnd = this.buffer.indexOf('\r\n\r\n')
      if (headerEnd === -1) return
      const header = this.buffer.subarray(0, headerEnd).toString('ascii')
      const match = /Content-Length:\s*(\d+)/i.exec(header)
      if (!match) {
        this.buffer = this.buffer.subarray(headerEnd + 4)
        continue
      }
      const length = Number(match[1])
      const start = headerEnd + 4
      if (this.buffer.length < start + length) return
      const body = this.buffer.subarray(start, start + length).toString('utf8')
      this.buffer = this.buffer.subarray(start + length)
      let message: RpcMessage
      try {
        message = JSON.parse(body) as RpcMessage
      } catch {
        continue
      }
      this.dispatch(message)
    }
  }

  private dispatch(message: RpcMessage): void {
    // 服务器发来的请求（如 workspace/configuration）一律回 null，避免它卡住
    if (message.method && typeof message.id === 'number') {
      this.send({ jsonrpc: '2.0', id: message.id, result: null })
      return
    }
    if (typeof message.id === 'number' && (message.result !== undefined || message.error !== undefined)) {
      const waiter = this.pending.get(message.id)
      if (!waiter) return
      this.pending.delete(message.id)
      if (message.error) waiter.reject(new Error(message.error.message))
      else waiter.resolve(message.result)
      return
    }
    for (const listener of this.listeners) listener(message)
  }

  send(message: RpcMessage): void {
    if (this.closed) return
    const body = JSON.stringify(message)
    const payload = `Content-Length: ${Buffer.byteLength(body, 'utf8')}\r\n\r\n${body}`
    try {
      this.child.stdin?.write(payload)
    } catch {
      /* ignore */
    }
  }

  request(method: string, params: unknown, timeoutMs = 10_000): Promise<unknown> {
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`LSP 请求超时：${method}`))
      }, timeoutMs)
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer)
          resolve(value)
        },
        reject: (error) => {
          clearTimeout(timer)
          reject(error)
        },
      })
      this.send({ jsonrpc: '2.0', id, method, params })
    })
  }

  notify(method: string, params: unknown): void {
    this.send({ jsonrpc: '2.0', method, params })
  }

  /** 断开 stdio 并 unref，避免服务器已退出但管道句柄还占着事件循环。 */
  private release(): void {
    for (const stream of [this.child.stdin, this.child.stdout, this.child.stderr]) {
      try {
        stream?.destroy()
      } catch {
        /* ignore */
      }
    }
    try {
      this.child.unref()
    } catch {
      /* ignore */
    }
  }

  dispose(): void {
    this.closed = true
    this.listeners = []
    // Windows 上 .cmd 只是壳，必须连子进程树一起杀，否则 tsserver 会一直活着把事件循环占住
    killTree(this.child.pid)
    this.release()
  }
}

/* --------------------------------- 客户端 --------------------------------- */

export interface LspClientOptions {
  spec: LspServerSpec
  workspace: string
  languageIds?: Record<string, string>
  /** 每个文件等诊断的超时；首次加载项目可能很慢，默认 15s */
  timeoutMs?: number
}

export interface DiagnoseOutcome {
  diagnostics: Diagnostic[]
  /** 超时没等到结果的文件（不能当成「没问题」） */
  pending: string[]
}

export class LspClient {
  private connection: RpcConnection
  private workspace: string
  private languageIds: Record<string, string>
  private timeoutMs: number
  /** uriKey → 该文件最近一次诊断的原始条目 */
  private received = new Map<string, unknown[]>()
  private waiters = new Map<string, () => void>()
  private initialized = false

  private constructor(options: LspClientOptions) {
    this.workspace = options.workspace
    this.languageIds = options.languageIds ?? {}
    this.timeoutMs = options.timeoutMs ?? 15_000
    this.connection = new RpcConnection(options.spec.command, options.spec.args, options.workspace)
    this.connection.onMessage((message) => {
      if (message.method !== 'textDocument/publishDiagnostics') return
      const params = message.params as { uri?: string; diagnostics?: unknown[] } | undefined
      if (!params?.uri) return
      const key = uriKey(params.uri)
      this.received.set(key, params.diagnostics ?? [])
      this.waiters.get(key)?.()
    })
  }

  static async start(options: LspClientOptions): Promise<LspClient> {
    const client = new LspClient(options)
    await client.initialize()
    return client
  }

  private toDiagnostic(absPath: string, raw: unknown): Diagnostic {
    const item = (raw ?? {}) as {
      range?: { start?: { line?: number; character?: number } }
      severity?: number
      message?: string
      source?: string
    }
    return {
      file: relOfPath(this.workspace, absPath),
      line: (item.range?.start?.line ?? 0) + 1,
      column: (item.range?.start?.character ?? 0) + 1,
      severity: SEVERITY[item.severity ?? 1] ?? 'error',
      message: (item.message ?? '').split('\n')[0].slice(0, 300),
      source: item.source,
    }
  }

  private async initialize(): Promise<void> {
    await this.connection.request(
      'initialize',
      {
        processId: process.pid,
        rootUri: pathToFileURL(this.workspace).href,
        workspaceFolders: [{ uri: pathToFileURL(this.workspace).href, name: 'workspace' }],
        capabilities: {
          textDocument: { publishDiagnostics: { relatedInformation: false } },
          workspace: { configuration: false, workspaceFolders: true },
        },
      },
      this.timeoutMs,
    )
    this.connection.notify('initialized', {})
    this.initialized = true
  }

  /** 打开文件并等它回诊断。超时的文件单独返回，不能当成「没问题」。 */
  async diagnose(files: Array<{ path: string; text: string }>): Promise<DiagnoseOutcome> {
    if (!this.initialized) throw new Error('LSP 客户端还没初始化')
    const keys: string[] = []
    for (const file of files) {
      const uri = pathToFileURL(file.path).href
      const key = uriKey(uri)
      keys.push(key)
      this.received.delete(key)
      this.connection.notify('textDocument/didOpen', {
        textDocument: {
          uri,
          languageId: languageIdFor(file.path, this.languageIds),
          version: 1,
          text: file.text,
        },
      })
    }

    const pending: string[] = []
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i]
      if (this.received.has(key)) continue
      const got = await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => {
          this.waiters.delete(key)
          resolve(false)
        }, this.timeoutMs)
        this.waiters.set(key, () => {
          clearTimeout(timer)
          this.waiters.delete(key)
          resolve(true)
        })
      })
      if (!got) pending.push(files[i].path)
    }

    const diagnostics: Diagnostic[] = []
    for (let i = 0; i < files.length; i++) {
      for (const raw of this.received.get(keys[i]) ?? []) diagnostics.push(this.toDiagnostic(files[i].path, raw))
      this.connection.notify('textDocument/didClose', { textDocument: { uri: pathToFileURL(files[i].path).href } })
    }
    return { diagnostics, pending }
  }

  async dispose(): Promise<void> {
    try {
      await this.connection.request('shutdown', null, 1_500)
      this.connection.notify('exit', null)
    } catch {
      /* 服务器可能已经不在 */
    }
    this.connection.dispose()
  }
}

/** 把诊断格式化成给模型/终端看的文本。 */
export function formatDiagnostics(diagnostics: Diagnostic[], options: { max?: number; backend?: string; pending?: string[] } = {}): string {
  const max = options.max ?? 20
  const backend = options.backend ? `（${options.backend}）` : ''
  const pending = options.pending ?? []
  if (diagnostics.length === 0) {
    if (pending.length > 0) {
      return `诊断未完成：${pending.length} 个文件在超时前没有返回结果${backend}。语言服务器可能还在加载项目，稍后重试，或调大 lsp.timeoutMs。`
    }
    return `诊断通过：没有发现问题${backend}`
  }
  const shown = diagnostics.slice(0, max)
  const lines = shown.map((d) => `  ${d.file}:${d.line}:${d.column}  ${d.severity}  ${d.message}`)
  const head = `发现 ${diagnostics.length} 个问题${backend}${diagnostics.length > max ? `，只显示前 ${max} 个` : ''}：`
  const tail = pending.length > 0 ? `\n（另有 ${pending.length} 个文件诊断超时，结果未知）` : ''
  return [head, ...lines].join('\n') + tail
}
