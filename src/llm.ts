import type { Config } from './config.ts'

export interface ToolSpec {
  type: 'function'
  function: {
    name: string
    description: string
    parameters: Record<string, unknown>
  }
}

export interface ToolCall {
  id: string
  type: 'function'
  function: { name: string; arguments: string }
}

export type Message =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string }
  | { role: 'assistant'; content: string | null; tool_calls?: ToolCall[] }
  | { role: 'tool'; tool_call_id: string; content: string }

export interface Usage {
  prompt_tokens?: number
  completion_tokens?: number
  total_tokens?: number
}

export interface ChatResult {
  content: string
  toolCalls: ToolCall[]
  finishReason: string
  usage?: Usage
}

export interface RetryInfo {
  attempt: number
  maxAttempts: number
  delayMs: number
  reason: string
}

export interface ChatOptions {
  config: Config
  messages: Message[]
  tools?: ToolSpec[]
  onText?: (chunk: string) => void
  signal?: AbortSignal
  onRetry?: (info: RetryInfo) => void
}

const MAX_ATTEMPTS = 3
const RETRY_BASE_MS = 400
const RETRY_CAP_MS = 8_000
/** 这些状态码值得重试：限流、超时、网关错误。 */
const RETRIABLE_STATUS = new Set([408, 409, 425, 429, 500, 502, 503, 504])

class HttpError extends Error {
  status: number
  retryAfterMs: number | null
  constructor(status: number, detail: string, retryAfterMs: number | null) {
    super(`模型接口返回 HTTP ${status}${detail ? `\n${detail}` : ''}`)
    this.status = status
    this.retryAfterMs = retryAfterMs
  }
}

export function parseRetryAfter(value: string | null): number | null {
  if (!value) return null
  const seconds = Number(value)
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, 20_000)
  const date = Date.parse(value)
  if (!Number.isNaN(date)) return Math.max(0, Math.min(date - Date.now(), 20_000))
  return null
}

function isRetriableNetworkError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const message = error.message.toLowerCase()
  return (
    message.includes('fetch failed') ||
    message.includes('network') ||
    message.includes('econnreset') ||
    message.includes('econnrefused') ||
    message.includes('etimedout') ||
    message.includes('socket') ||
    message.includes('terminated')
  )
}

/** 指数退避 + 抖动；有 Retry-After 就优先听它的。 */
export function retryDelayMs(attempt: number, retryAfterMs: number | null = null): number {
  if (retryAfterMs !== null) return retryAfterMs
  const base = Math.min(RETRY_BASE_MS * 2 ** (attempt - 1), RETRY_CAP_MS)
  return Math.min(Math.round(base * (0.8 + Math.random() * 0.4)), RETRY_CAP_MS)
}

/**
 * 调用模型并流式回传文本。
 * 只依赖 fetch，兼容任何 OpenAI 协议的 /chat/completions 端点。
 * 限流/网关错误会自动退避重试；一旦已经开始输出文本就不再重试，避免重复内容。
 */
export async function chatStream(opts: ChatOptions): Promise<ChatResult> {
  if (opts.config.provider === 'mock') return mockChat(opts)
  if (!opts.config.apiKey) {
    throw new Error(
      '还没配置 API key：在项目根目录的 .env 里写 DEEPSEEK_API_KEY=sk-xxx（参考 .env.example），或设置同名环境变量后重启。',
    )
  }

  let lastError: unknown
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    let emitted = false
    const wrapped: ChatOptions = {
      ...opts,
      onText: (chunk) => {
        emitted = true
        opts.onText?.(chunk)
      },
    }
    try {
      return await realChat(wrapped)
    } catch (error) {
      lastError = error
      const aborted = opts.signal?.aborted === true
      const status = error instanceof HttpError ? error.status : undefined
      const retriable = !aborted && !emitted && (status !== undefined ? RETRIABLE_STATUS.has(status) : isRetriableNetworkError(error))
      if (!retriable || attempt === MAX_ATTEMPTS) throw error

      const retryAfter = error instanceof HttpError ? error.retryAfterMs : null
      const delayMs = retryDelayMs(attempt, retryAfter)
      const reason = status !== undefined ? `HTTP ${status}` : '网络错误'
      opts.onRetry?.({ attempt, maxAttempts: MAX_ATTEMPTS, delayMs, reason })
      await sleep(delayMs)
    }
  }
  throw lastError
}

async function realChat(opts: ChatOptions): Promise<ChatResult> {
  const { config, messages, tools, onText, signal } = opts

  const body: Record<string, unknown> = {
    model: config.model,
    messages,
    stream: true,
    stream_options: { include_usage: true },
  }
  if (tools && tools.length > 0) {
    body.tools = tools
    body.tool_choice = 'auto'
  }
  // reasoning 类模型不接受 temperature，出错时由调用方降级
  if (config.temperature > 0) body.temperature = config.temperature

  const res = await fetch(config.url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${config.apiKey}`,
    },
    body: JSON.stringify(body),
    signal: signal ?? AbortSignal.timeout(180_000),
  })

  if (!res.ok) {
    const text = await res.text().catch(() => '')
    throw new HttpError(res.status, text.slice(0, 800), parseRetryAfter(res.headers.get('retry-after')))
  }
  if (!res.body) throw new Error('模型接口没有返回响应体（可能不支持流式）')

  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  const pending = new Map<number, ToolCall>()
  let buffer = ''
  let content = ''
  let finishReason = ''
  let usage: Usage | undefined

  const handleEvent = (raw: string): boolean => {
    for (const line of raw.split('\n')) {
      const trimmed = line.trim()
      if (!trimmed.startsWith('data:')) continue
      const payload = trimmed.slice(5).trim()
      if (!payload || payload === '[DONE]') {
        if (payload === '[DONE]') return true
        continue
      }
      let chunk: any
      try {
        chunk = JSON.parse(payload)
      } catch {
        continue
      }
      if (chunk.usage) usage = chunk.usage
      const choice = chunk.choices?.[0]
      if (!choice) continue
      if (choice.finish_reason) finishReason = choice.finish_reason
      const delta = choice.delta ?? {}
      if (typeof delta.content === 'string' && delta.content.length > 0) {
        content += delta.content
        onText?.(delta.content)
      }
      if (Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls) {
          const index = typeof tc.index === 'number' ? tc.index : 0
          let slot = pending.get(index)
          if (!slot) {
            slot = { id: '', type: 'function', function: { name: '', arguments: '' } }
            pending.set(index, slot)
          }
          if (tc.id) slot.id = tc.id
          if (tc.function?.name) slot.function.name += tc.function.name
          if (tc.function?.arguments) slot.function.arguments += tc.function.arguments
        }
      }
    }
    return false
  }

  let done = false
  while (!done) {
    const { done: finished, value } = await reader.read()
    if (finished) break
    buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n')
    let idx = buffer.indexOf('\n\n')
    while (idx !== -1) {
      const raw = buffer.slice(0, idx)
      buffer = buffer.slice(idx + 2)
      if (handleEvent(raw)) done = true
      idx = buffer.indexOf('\n\n')
    }
  }
  if (buffer.trim()) handleEvent(buffer)

  const toolCalls = [...pending.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, call], i) => ({ ...call, id: call.id || `call_${i}` }))
    .filter((call) => call.function.name)

  return { content, toolCalls, finishReason: finishReason || (toolCalls.length ? 'tool_calls' : 'stop'), usage }
}

/* ---------------------------------- mock ---------------------------------- */

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** 离线假模型：不发网络请求，用来验证 agent 循环和流式渲染。 */
async function mockChat(opts: ChatOptions): Promise<ChatResult> {
  const { messages, tools, onText } = opts
  const last = messages[messages.length - 1]
  const hasToolResult = messages.some((m) => m.role === 'tool')

  if (last?.role === 'tool') {
    const userMsg = [...messages].reverse().find((m) => m.role === 'user')
    const said = userMsg && 'content' in userMsg ? String(userMsg.content).slice(0, 60) : '(无)'
    const text = `（离线演示）你说的是：${said}\n工具返回了 ${last.content.length} 个字符，内容是：${last.content.slice(0, 120).replace(/\s+/g, ' ')}`
    await emit(text, onText)
    return { content: text, toolCalls: [], finishReason: 'stop' }
  }

  if (tools && tools.length > 0 && !hasToolResult) {
    const text = '我先看一下当前目录，确认环境。'
    await emit(text, onText)
    const call: ToolCall = {
      id: 'call_mock_1',
      type: 'function',
      function: { name: 'list_dir', arguments: JSON.stringify({ path: '.' }) },
    }
    return { content: text, toolCalls: [call], finishReason: 'tool_calls' }
  }

  const user = last?.role === 'user' ? last.content : ''
  const text =
    `（离线演示）收到你的消息：${user.slice(0, 80)}\n` +
    '当前是 --mock 模式，没有真的调用模型。填好 .env 里的 API key 后去掉 --mock 即可接入真模型。'
  await emit(text, onText)
  return { content: text, toolCalls: [], finishReason: 'stop' }
}

async function emit(text: string, onText?: (chunk: string) => void): Promise<void> {
  for (const ch of text) {
    onText?.(ch)
    if (ch !== '\n') await sleep(6)
  }
}
