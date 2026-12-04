// 服务商预设 + 用户级设置（API key / base URL / 模型）的存取。
// 纯函数、零依赖：只碰 node:fs 和 fetch，方便单测。
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { Config } from './config.ts'

/** 预置服务商 id；`custom` 表示用户自己填 base URL 的 OpenAI 兼容端点。 */
export type ProviderId =
  | 'deepseek'
  | 'openai'
  | 'openrouter'
  | 'siliconflow'
  | 'moonshot'
  | 'zhipu'
  | 'dashscope'
  | 'groq'
  | 'ollama'
  | 'custom'

export interface ProviderPreset {
  id: ProviderId
  name: string
  /** 空字符串表示必须由用户自己填 */
  baseUrl: string
  models: string[]
  /** 本地服务（Ollama）不需要 key */
  needsKey: boolean
  /** 去哪里申请 key */
  keyUrl?: string
  hint: string
}

/**
 * 全部走 OpenAI 的 /chat/completions 协议，所以换服务商只是换 base URL + key + 模型名。
 * 顺序即界面里的展示顺序：先国内常用的，再国际的，最后本地/自定义。
 */
export const PRESETS: ProviderPreset[] = [
  {
    id: 'deepseek',
    name: 'DeepSeek 官方',
    baseUrl: 'https://api.deepseek.com',
    models: ['deepseek-chat', 'deepseek-reasoner'],
    needsKey: true,
    keyUrl: 'https://platform.deepseek.com/api_keys',
    hint: '便宜、中文好，默认选项',
  },
  {
    id: 'siliconflow',
    name: '硅基流动',
    baseUrl: 'https://api.siliconflow.cn/v1',
    models: ['deepseek-ai/DeepSeek-V3', 'Qwen/Qwen2.5-72B-Instruct', 'deepseek-ai/DeepSeek-R1'],
    needsKey: true,
    keyUrl: 'https://cloud.siliconflow.cn/account/ak',
    hint: '国内中转，模型多，常送额度',
  },
  {
    id: 'moonshot',
    name: '月之暗面 Kimi',
    baseUrl: 'https://api.moonshot.cn/v1',
    models: ['moonshot-v1-8k', 'moonshot-v1-32k', 'kimi-k2-0905-preview'],
    needsKey: true,
    keyUrl: 'https://platform.moonshot.cn/console/api-keys',
    hint: '长文本、中文写作',
  },
  {
    id: 'zhipu',
    name: '智谱 GLM',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    models: ['glm-4-plus', 'glm-4-flash', 'glm-4.6'],
    needsKey: true,
    keyUrl: 'https://bigmodel.cn/usercenter/apikeys',
    hint: 'glm-4-flash 免费额度大',
  },
  {
    id: 'dashscope',
    name: '通义千问（阿里）',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    models: ['qwen-plus', 'qwen-max', 'qwen2.5-coder-32b-instruct'],
    needsKey: true,
    keyUrl: 'https://bailian.console.aliyun.com/?apiKey=1',
    hint: '兼容模式地址，qwen-coder 写代码够用',
  },
  {
    id: 'openai',
    name: 'OpenAI 官方',
    baseUrl: 'https://api.openai.com/v1',
    models: ['gpt-4o-mini', 'gpt-4o', 'o3-mini', 'gpt-4.1-mini'],
    needsKey: true,
    keyUrl: 'https://platform.openai.com/api-keys',
    hint: '需要能直连 api.openai.com',
  },
  {
    id: 'openrouter',
    name: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    models: ['deepseek/deepseek-chat', 'google/gemini-2.0-flash-001', 'anthropic/claude-3.5-sonnet'],
    needsKey: true,
    keyUrl: 'https://openrouter.ai/keys',
    hint: '一个 key 调几十家模型',
  },
  {
    id: 'groq',
    name: 'Groq',
    baseUrl: 'https://api.groq.com/openai/v1',
    models: ['llama-3.3-70b-versatile', 'qwen-2.5-32b'],
    needsKey: true,
    keyUrl: 'https://console.groq.com/keys',
    hint: '速度快，适合小模型',
  },
  {
    id: 'ollama',
    name: '本地 Ollama',
    baseUrl: 'http://127.0.0.1:11434/v1',
    models: ['qwen2.5-coder:7b', 'llama3.1:8b', 'deepseek-r1:7b'],
    needsKey: false,
    hint: '不用 key、不花钱，先 ollama serve',
  },
  {
    id: 'custom',
    name: '自定义（OpenAI 兼容）',
    baseUrl: '',
    models: [],
    needsKey: false,
    hint: '任何 OpenAI 协议的地址，比如中转站、vLLM、LM Studio',
  },
]

export function presetOf(id: string | undefined): ProviderPreset | undefined {
  if (!id) return undefined
  return PRESETS.find((p) => p.id === id)
}

/** 把 base URL 归一化成完整的 chat/completions 地址。 */
export function toChatUrl(base: string): string {
  const b = base.replace(/\/+$/, '')
  if (/\/chat\/completions$/.test(b)) return b
  return `${b}/chat/completions`
}

/** 把 base URL 归一化成 /models 地址。 */
export function toModelsUrl(base: string): string {
  const b = base.replace(/\/+$/, '').replace(/\/chat\/completions$/, '')
  return `${b}/models`
}

export interface StoredSettings {
  provider?: ProviderId
  apiKey?: string
  /** 空表示用预设的默认地址 */
  baseUrl?: string
  model?: string
  updatedAt?: string
}

export interface SettingsInput {
  provider?: string
  apiKey?: string
  baseUrl?: string
  model?: string
  /** 明确清掉已存的 key */
  clearKey?: boolean
}

/**
 * 用户级设置文件：
 * - Windows: %APPDATA%\mini-harness\settings.json
 * - 其它: ~/.mini-harness/settings.json
 * 放在用户目录而不是项目目录，这样换项目不用重配。
 */
export function settingsFile(env: NodeJS.ProcessEnv = process.env): string {
  const base = env.APPDATA ?? env.XDG_CONFIG_HOME ?? join(env.HOME ?? env.USERPROFILE ?? homedir(), '.config')
  return join(base, 'mini-harness', 'settings.json')
}

export function loadSettings(file = settingsFile()): StoredSettings {
  if (!existsSync(file)) return {}
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as StoredSettings
    if (!parsed || typeof parsed !== 'object') return {}
    const out: StoredSettings = {}
    if (typeof parsed.provider === 'string' && presetOf(parsed.provider)) out.provider = parsed.provider
    if (typeof parsed.apiKey === 'string' && parsed.apiKey.trim()) out.apiKey = parsed.apiKey.trim()
    if (typeof parsed.baseUrl === 'string' && parsed.baseUrl.trim()) out.baseUrl = parsed.baseUrl.trim()
    if (typeof parsed.model === 'string' && parsed.model.trim()) out.model = parsed.model.trim()
    return out
  } catch {
    return {}
  }
}

/** 写设置文件；Windows 上顺手把 ACL 收一下（只有当前用户可读，避免 key 被别的账户看到）。 */
export function saveSettings(next: StoredSettings, file = settingsFile()): void {
  mkdirSync(dirname(file), { recursive: true })
  const payload: StoredSettings = { ...next, updatedAt: new Date().toISOString() }
  writeFileSync(file, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
}

/** 给界面看的 key 摘要：sk-abcd…wxyz，不泄露全文。 */
export function maskKey(key: string | undefined): string {
  if (!key) return ''
  const trimmed = key.trim()
  if (trimmed.length <= 8) return `${trimmed.slice(0, 2)}…`
  return `${trimmed.slice(0, 4)}…${trimmed.slice(-4)}`
}

export type NormalizeResult = { ok: true; value: StoredSettings } | { ok: false; error: string }

/**
 * 把界面/命令行交来的输入合并成一份完整设置。
 * - apiKey 留空表示「不改已存的」
 * - clearKey 为真表示明确清空
 * - baseUrl 留空时回落到预设地址
 */
export function normalizeSettings(input: SettingsInput, prev: StoredSettings = {}): NormalizeResult {
  const providerId = (input.provider ?? prev.provider ?? 'deepseek') as ProviderId
  const preset = presetOf(providerId)
  if (!preset) return { ok: false, error: `不认识的服务商：${providerId}` }

  const baseUrlInput = (input.baseUrl ?? prev.baseUrl ?? '').trim()
  const baseUrl = baseUrlInput || preset.baseUrl
  if (!baseUrl) return { ok: false, error: '自定义服务商必须填 base URL（比如 https://your-host/v1）' }
  if (!/^https?:\/\//i.test(baseUrl)) return { ok: false, error: 'base URL 必须以 http:// 或 https:// 开头' }
  if (/\s/.test(baseUrl)) return { ok: false, error: 'base URL 里不能有空格' }

  let apiKey = prev.apiKey ?? ''
  if (input.clearKey) apiKey = ''
  else if (typeof input.apiKey === 'string' && input.apiKey.trim()) apiKey = input.apiKey.trim()

  if (preset.needsKey && !apiKey) {
    return { ok: false, error: `${preset.name} 需要 API key${preset.keyUrl ? `，可以在这里申请：${preset.keyUrl}` : ''}` }
  }

  const modelInput = (input.model ?? prev.model ?? '').trim()
  const model = modelInput || preset.models[0] || ''

  const value: StoredSettings = { provider: providerId, baseUrl, model }
  if (apiKey) value.apiKey = apiKey
  return { ok: true, value }
}

/** 把设置灌进运行中的 config（同一个对象被 Agent 持有，改完立即生效）。 */
export function applyToConfig(config: Config, settings: StoredSettings): Config {
  const preset = presetOf(settings.provider)
  if (settings.provider) config.provider = settings.provider
  if (settings.baseUrl) config.url = toChatUrl(settings.baseUrl)
  if (settings.model) config.model = settings.model
  // 本地服务不校验 key，但协议上仍要带 Authorization，塞个占位串
  config.apiKey = settings.apiKey ?? (preset && !preset.needsKey ? 'local-no-key' : '')
  return config
}

export interface SettingsView {
  provider: string
  providerName: string
  baseUrl: string
  model: string
  hasKey: boolean
  keyMask: string
  /** 来源说明，界面上显示「来自环境变量 / 来自设置文件」 */
  keySource: 'settings' | 'env' | 'none'
  file: string
}

export function settingsView(settings: StoredSettings, config?: Config, file = settingsFile()): SettingsView {
  // mock 是离线演示，不算服务商；界面上默认落在 DeepSeek 上，方便直接填 key
  const providerId = settings.provider ?? (config?.provider === 'mock' ? 'deepseek' : config?.provider)
  const preset = presetOf(providerId)
  const envKey = process.env.MINI_HARNESS_API_KEY ?? process.env.DEEPSEEK_API_KEY ?? process.env.OPENAI_API_KEY
  const key = settings.apiKey ?? (envKey && envKey.trim() ? envKey.trim() : '')
  return {
    provider: providerId ?? 'deepseek',
    providerName: preset?.name ?? '自定义',
    baseUrl: settings.baseUrl ?? (preset?.baseUrl || ''),
    model: settings.model ?? (config?.provider === 'mock' ? (preset?.models[0] ?? '') : (config?.model ?? '')),
    hasKey: Boolean(key),
    keyMask: maskKey(key),
    keySource: settings.apiKey ? 'settings' : envKey ? 'env' : 'none',
    file,
  }
}

/** 拉取服务商的模型列表（OpenAI 的 GET /models）。失败返回空数组，不抛。 */
export async function listModels(
  opts: { baseUrl: string; apiKey?: string },
  timeoutMs = 10_000,
): Promise<{ models: string[]; error?: string }> {
  if (!opts.baseUrl) return { models: [], error: '还没填 base URL' }
  try {
    const res = await fetch(toModelsUrl(opts.baseUrl), {
      headers: opts.apiKey ? { authorization: `Bearer ${opts.apiKey}` } : {},
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      return { models: [], error: `HTTP ${res.status}${text ? `：${text.slice(0, 120)}` : ''}` }
    }
    const data = (await res.json()) as { data?: Array<{ id?: string }> }
    const models = (data.data ?? [])
      .map((m) => m.id)
      .filter((id): id is string => Boolean(id))
      .sort((a, b) => a.localeCompare(b))
    return { models }
  } catch (error) {
    return { models: [], error: error instanceof Error ? error.message : String(error) }
  }
}

export interface TestResult {
  ok: boolean
  latencyMs: number
  reply?: string
  model?: string
  error?: string
}

/**
 * 真发一次最小请求验证连通性：1 个 token、不流式、超时 20s。
 * 失败时把服务商返回的错误原文带回来——「401 就是 key 错」比「连不上」有用得多。
 */
export async function testConnection(
  opts: { baseUrl: string; apiKey?: string; model: string },
  timeoutMs = 20_000,
): Promise<TestResult> {
  const started = Date.now()
  if (!opts.baseUrl) return { ok: false, latencyMs: 0, error: '还没填 base URL' }
  if (!opts.model) return { ok: false, latencyMs: 0, error: '还没填模型名' }
  try {
    const res = await fetch(toChatUrl(opts.baseUrl), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(opts.apiKey ? { authorization: `Bearer ${opts.apiKey}` } : {}),
      },
      body: JSON.stringify({
        model: opts.model,
        messages: [{ role: 'user', content: 'ping' }],
        max_tokens: 8,
        stream: false,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    })
    const latencyMs = Date.now() - started
    const text = await res.text().catch(() => '')
    if (!res.ok) return { ok: false, latencyMs, error: `HTTP ${res.status}：${text.slice(0, 300)}` }
    let reply = ''
    try {
      const data = JSON.parse(text) as { choices?: Array<{ message?: { content?: string } }> }
      reply = data.choices?.[0]?.message?.content ?? ''
    } catch {
      /* 有的网关返回非 JSON，只要 2xx 也算通 */
    }
    return { ok: true, latencyMs, reply: reply.slice(0, 120), model: opts.model }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { ok: false, latencyMs: Date.now() - started, error: message.includes('aborted') ? '请求超时' : message }
  }
}
