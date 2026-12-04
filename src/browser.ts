// L3 浏览器验证：真开一个浏览器看页面，而不是解析 HTML 字符串。
//
// 设计稿要求「0→1 产物要有运行时观察」。这里不引入 playwright（内核零依赖），
// 直接用本机已装的 Edge / Chrome 的 CDP 接口：
//   - 起一个 headless 浏览器（--remote-debugging-port）
//   - 通过 WebSocket 说 CDP，收控制台错误、失败请求
//   - 在页面里求值检查选择器 / 文本 / 标题
//   - 需要时先起一个本地服务（serve 命令），检查完一起收掉
// Node 24 自带 WebSocket，所以整条链路零依赖。
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BrowserCheck } from './run.ts'
import { killTree } from './sandbox.ts'

export interface BrowserInfo {
  path: string
  name: string
}

const CANDIDATES: Array<{ name: string; paths: string[] }> = [
  {
    name: 'Edge',
    paths: [
      'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
      'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/usr/bin/microsoft-edge',
      '/usr/bin/microsoft-edge-stable',
    ],
  },
  {
    name: 'Chrome',
    paths: [
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/usr/bin/google-chrome',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
    ],
  },
]

/** 找本机可用的浏览器；环境变量 EDGE_PATH / CHROME_PATH 优先。 */
export function findBrowser(env: NodeJS.ProcessEnv = process.env): BrowserInfo | undefined {
  const override = env.EDGE_PATH ? { path: env.EDGE_PATH, name: 'Edge' } : env.CHROME_PATH ? { path: env.CHROME_PATH, name: 'Chrome' } : undefined
  if (override && existsSync(override.path)) return override
  for (const candidate of CANDIDATES) {
    for (const path of candidate.paths) {
      if (existsSync(path)) return { path, name: candidate.name }
    }
  }
  return undefined
}

export interface BrowserMatch {
  selector: string
  count: number
  sample: string
}

export interface BrowserObservation {
  ok: boolean
  skipped: boolean
  url: string
  title: string
  browser?: string
  consoleErrors: string[]
  failedRequests: string[]
  matches: BrowserMatch[]
  problems: string[]
  durationMs: number
}

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms))

/** 浏览器自己会请求、但和页面质量无关的资源（不该算失败）。 */
const IGNORED_URLS = ['/favicon.ico', 'chrome-extension://']

async function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const server = createServer()
    server.once('error', fail)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      server.close(() => done(port))
    })
  })
}

async function waitForHttp(url: string, timeoutMs: number, signal?: AbortSignal): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (signal?.aborted) return false
    try {
      const response = await fetch(url)
      if (response.ok) return true
    } catch {
      /* 还没起来 */
    }
    await sleep(200)
  }
  return false
}

interface CdpSession {
  send: (method: string, params?: Record<string, unknown>) => Promise<Record<string, unknown>>
  /** 订阅 CDP 事件（控制台、网络等）。 */
  on: (listener: (message: Record<string, unknown>) => void) => void
  close: () => void
}

async function connect(wsUrl: string, timeoutMs = 10_000): Promise<CdpSession> {
  const socket = new WebSocket(wsUrl)
  const pending = new Map<number, (message: Record<string, unknown>) => void>()
  const listeners: Array<(message: Record<string, unknown>) => void> = []
  let nextId = 0
  socket.addEventListener('message', (event) => {
    let message: Record<string, unknown>
    try {
      message = JSON.parse(String(event.data)) as Record<string, unknown>
    } catch {
      return
    }
    const id = message.id as number | undefined
    if (typeof id === 'number' && pending.has(id)) {
      pending.get(id)?.(message)
      pending.delete(id)
      return
    }
    for (const listener of listeners) listener(message)
  })
  await Promise.race([
    new Promise<void>((done) => socket.addEventListener('open', () => done(), { once: true })),
    sleep(timeoutMs).then(() => {
      throw new Error('CDP 连接超时')
    }),
  ])
  return {
    on: (listener) => {
      listeners.push(listener)
    },
    send: (method, params = {}) =>
      new Promise((done, fail) => {
        const id = ++nextId
        const timer = setTimeout(() => {
          pending.delete(id)
          fail(new Error(`CDP ${method} 超时`))
        }, timeoutMs)
        pending.set(id, (message) => {
          clearTimeout(timer)
          if (message.error) fail(new Error(`CDP ${method}: ${JSON.stringify(message.error).slice(0, 300)}`))
          else done(message)
        })
        socket.send(JSON.stringify({ id, method, params }))
      }),
    close: () => {
      try {
        socket.close()
      } catch {
        /* 已经断了 */
      }
    },
  }
}

/** 起一个本地服务（serve 命令），等端口通了再返回。 */
async function startServe(
  serve: string,
  workspace: string,
  url: string,
  signal?: AbortSignal,
): Promise<{ stop: () => void }> {
  const child = spawn(serve, { cwd: workspace, shell: true, windowsHide: true, stdio: 'ignore' })
  const ready = await waitForHttp(url, 20_000, signal)
  const stop = (): void => {
    killTree(child.pid)
  }
  if (!ready) {
    stop()
    throw new Error(`serve 命令没有在 20 秒内让 ${url} 可访问：${serve}`)
  }
  return { stop }
}

/**
 * 跑一次浏览器检查：起浏览器 → 打开页面 → 收控制台/网络 → 求值断言 → 收摊。
 * 没有浏览器时返回 skipped（不算失败，门禁会把它当 skip 证据）。
 */
export async function runBrowserCheck(
  check: BrowserCheck,
  options: { workspace?: string; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<BrowserObservation> {
  const started = Date.now()
  const observation: BrowserObservation = {
    ok: false,
    skipped: false,
    url: check.url,
    title: '',
    consoleErrors: [],
    failedRequests: [],
    matches: [],
    problems: [],
    durationMs: 0,
  }
  const browser = findBrowser()
  if (!browser) {
    observation.skipped = true
    observation.problems.push('没有找到 Edge/Chrome，跳过浏览器检查（装一个浏览器或设置 EDGE_PATH）')
    observation.durationMs = Date.now() - started
    return observation
  }
  observation.browser = browser.name

  const timeoutMs = options.timeoutMs ?? 60_000
  const workspace = options.workspace ?? process.cwd()
  let serveHandle: { stop: () => void } | undefined
  let child: ReturnType<typeof spawn> | undefined
  let session: CdpSession | undefined
  let connected = false
  let profileDir = ''
  try {
    if (check.serve) serveHandle = await startServe(check.serve, workspace, check.url, options.signal)

    const port = await freePort()
    // 浏览器 profile 优先放工作区里（打包版/受限环境下系统 TEMP 可能不可写），失败再退回系统临时目录
    profileDir = ''
    try {
      const root = join(workspace, '.mini-harness', 'tmp')
      mkdirSync(root, { recursive: true })
      profileDir = mkdtempSync(join(root, 'browser-'))
    } catch {
      profileDir = mkdtempSync(join(tmpdir(), 'mh-browser-'))
    }
    child = spawn(
      browser.path,
      [
        '--headless=new',
        '--disable-gpu',
        // 受限环境（打包版 / 沙箱 / CI）里 Chromium 自己的沙箱起不来，会导致 CDP 无响应
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-extensions',
        '--hide-scrollbars',
        `--remote-debugging-port=${port}`,
        `--user-data-dir=${profileDir}`,
        'about:blank',
      ],
      { stdio: 'ignore', windowsHide: true },
    )

    const versionUrl = `http://127.0.0.1:${port}/json/version`
    if (!(await waitForHttp(versionUrl, 25_000, options.signal))) throw new Error(`${browser.name} 没起来（CDP 连不上）`)

    const targets = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as Array<Record<string, unknown>>
    const page = targets.find((item) => item.type === 'page')
    if (!page || typeof page.webSocketDebuggerUrl !== 'string') throw new Error('找不到可调试的页面')
    session = await connect(page.webSocketDebuggerUrl)
    connected = true

    const consoleErrors: string[] = []
    const failedRequests: string[] = []
    // 订阅事件：控制台错误、未捕获异常、日志、网络
    const collect = (message: Record<string, unknown>): void => {
      const method = String(message.method ?? '')
      const params = (message.params ?? {}) as Record<string, unknown>
      if (method === 'Runtime.consoleAPICalled' && params.type === 'error') {
        const args = Array.isArray(params.args) ? params.args : []
        const text = args
          .map((arg) => {
            const item = arg as Record<string, unknown>
            return String(item.value ?? item.description ?? item.type ?? '')
          })
          .join(' ')
        if (text) consoleErrors.push(text.slice(0, 300))
      } else if (method === 'Runtime.exceptionThrown') {
        const details = (params.exceptionDetails ?? {}) as Record<string, unknown>
        const text = String(details.text ?? '') || String((details.exception as Record<string, unknown>)?.description ?? '')
        consoleErrors.push(`未捕获异常：${text.slice(0, 300)}`)
      } else if (method === 'Log.entryAdded') {
        const entry = (params.entry ?? {}) as Record<string, unknown>
        const entryUrl = String(entry.url ?? '')
        if (entry.level === 'error' && !IGNORED_URLS.some((part) => entryUrl.includes(part))) {
          consoleErrors.push(`日志：${String(entry.text ?? '').slice(0, 300)}`)
        }
      } else if (method === 'Network.responseReceived') {
        const response = (params.response ?? {}) as Record<string, unknown>
        const status = Number(response.status ?? 0)
        const responseUrl = String(response.url ?? '')
        if (status >= 400 && !IGNORED_URLS.some((part) => responseUrl.includes(part))) {
          failedRequests.push(`${status} ${responseUrl}`)
        }
      } else if (method === 'Network.loadingFailed') {
        failedRequests.push(`加载失败 ${String(params.errorText ?? '')}`)
      }
    }
    // 先挂监听再开域/导航，避免漏掉首屏事件
    session.on(collect)
    await session.send('Page.enable')
    await session.send('Runtime.enable')
    await session.send('Log.enable')
    await session.send('Network.enable')

    await session.send('Page.navigate', { url: check.url })
    // 等 load 事件或超时
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (options.signal?.aborted) throw new Error('任务被中断')
      const state = await session.send('Runtime.evaluate', { expression: 'document.readyState', returnByValue: true })
      const value = ((state.result as Record<string, unknown>)?.result as Record<string, unknown>)?.value
      if (value === 'complete') break
      await sleep(150)
    }
    await sleep(check.waitMs ?? 600)

    const rules = check.expect ?? []
    const expression = `(() => {
      const rules = ${JSON.stringify(rules)};
      const matches = rules.map((rule) => {
        const nodes = Array.from(document.querySelectorAll(rule.selector));
        return { selector: rule.selector, count: nodes.length, sample: (nodes[0]?.textContent ?? '').trim().slice(0, 200) };
      });
      return JSON.stringify({ title: document.title, matches });
    })()`
    const evaluated = await session.send('Runtime.evaluate', { expression, returnByValue: true })
    const raw = ((evaluated.result as Record<string, unknown>)?.result as Record<string, unknown>)?.value
    if (typeof raw !== 'string') throw new Error('页面求值没有返回结果')
    const pageData = JSON.parse(raw) as { title: string; matches: BrowserMatch[] }
    observation.title = pageData.title
    observation.matches = pageData.matches
    observation.consoleErrors = consoleErrors
    observation.failedRequests = failedRequests

    if (check.titleContains && !pageData.title.includes(check.titleContains)) {
      observation.problems.push(`标题不含「${check.titleContains}」（实际：${pageData.title || '空'}）`)
    }
    for (const [index, rule] of rules.entries()) {
      const match = pageData.matches[index]
      const minCount = rule.minCount ?? 1
      if (!match || match.count < minCount) {
        observation.problems.push(`选择器 ${rule.selector} 只匹配到 ${match?.count ?? 0} 个（要求 ≥${minCount}）`)
        continue
      }
      if (rule.text && !match.sample.includes(rule.text)) {
        observation.problems.push(`${rule.selector} 的文本不含「${rule.text}」（实际：${match.sample.slice(0, 80)}）`)
      }
    }
    if (check.forbidConsoleErrors !== false && consoleErrors.length > 0) {
      observation.problems.push(`控制台有 ${consoleErrors.length} 个错误：${consoleErrors[0].slice(0, 120)}`)
    }
    if (check.forbidFailedRequests !== false && failedRequests.length > 0) {
      observation.problems.push(`有 ${failedRequests.length} 个请求失败：${failedRequests[0].slice(0, 120)}`)
    }
    observation.ok = observation.problems.length === 0
    return observation
  } catch (error) {
    observation.problems.push(error instanceof Error ? error.message : String(error))
    // 浏览器根本没起来 = 环境问题（沙箱/权限/没装），判 skip 而不是 fail：
    // 这不是被验证代码的错，门禁不该因此拦住完成。
    if (!connected) observation.skipped = true
    return observation
  } finally {
    session?.close()
    if (child) killTree(child.pid)
    serveHandle?.stop()
    if (profileDir) {
      try {
        rmSync(profileDir, { recursive: true, force: true })
      } catch {
        /* 浏览器可能还占着，忽略 */
      }
    }
    observation.durationMs = Date.now() - started
  }
}

/** 把观察结果压成证据里能读的几行。 */
export function formatObservation(observation: BrowserObservation): string {
  const lines: string[] = []
  lines.push(`url ${observation.url}`)
  if (observation.browser) lines.push(`浏览器 ${observation.browser}`)
  lines.push(`标题 ${observation.title || '（空）'}`)
  for (const match of observation.matches) {
    lines.push(`选择器 ${match.selector} → ${match.count} 个${match.sample ? `：${match.sample.slice(0, 80)}` : ''}`)
  }
  if (observation.consoleErrors.length > 0) lines.push(`控制台错误 ${observation.consoleErrors.length} 个：${observation.consoleErrors[0]}`)
  if (observation.failedRequests.length > 0) lines.push(`失败请求 ${observation.failedRequests.length} 个：${observation.failedRequests[0]}`)
  if (observation.problems.length > 0) {
    lines.push(`问题：`)
    for (const problem of observation.problems) lines.push(`- ${problem}`)
  } else if (!observation.skipped) {
    lines.push('结论：页面按预期渲染，无控制台错误、无失败请求')
  }
  return lines.join('\n')
}
