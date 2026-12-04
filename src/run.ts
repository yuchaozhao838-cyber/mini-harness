// Run 协议：一次「任务执行」的完整定义、事件流、产物和结果。
//
// 设计稿要求（第 9.1 节）统一 RunSpec / Event / Artifact / Result 四个数据模型，
// 让真实开发和离线评测复用同一套记录。这里只做数据与落盘，不掺业务逻辑。
//
// 落盘布局（跟着工作区走，方便随项目一起备份/回放）：
//   <workspace>/.mini-harness/runs/<runId>/
//     spec.json       RunSpec（冻结的任务定义）
//     events.jsonl    追加写的事件流（seq 单调递增）
//     result.json     最终结果（状态、证据、产物、指标）
//     artifacts/      日志、补丁、报告等产物
//     checkpoints/    检查点
import { appendFile, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { SandboxMode } from './sandbox.ts'
import type { PermissionMode } from './permissions.ts'

/** 验证层级：L0 语法/补丁 → L4 人工确认（对应设计稿 5.3 节）。 */
export const VERIFY_LEVELS = ['L0', 'L1', 'L2', 'L3', 'L4'] as const
export type VerifyLevel = (typeof VERIFY_LEVELS)[number]

export type RunStatus = 'running' | 'passed' | 'failed' | 'paused' | 'aborted'

/** 状态机的阶段（设计稿 5.1：每个阶段有允许的工具、退出条件和预算）。 */
export const RUN_PHASES = ['prepare', 'baseline', 'implement', 'verify', 'repair', 'checkpoint', 'done'] as const
export type RunPhase = (typeof RUN_PHASES)[number]

export interface AcceptanceCriterion {
  id: string
  text: string
  /** 这条验收条件由哪一层验证背书，缺省 L1。 */
  level?: VerifyLevel
}

/** 浏览器观察项：页面加载后要成立的事实。 */
export interface BrowserExpect {
  /** CSS 选择器，默认至少 1 个。 */
  selector: string
  /** 至少匹配几个（默认 1）。 */
  minCount?: number
  /** 匹配元素的文本里必须包含这个子串。 */
  text?: string
}

/** L3 浏览器检查：真开浏览器看页面，不是解析 HTML 字符串。 */
export interface BrowserCheck {
  /** 要打开的地址。 */
  url: string
  /** 先起服务的命令（如 `node scripts/serve.mjs 5180`），检查完自动关掉。 */
  serve?: string
  /** 等页面加载后额外等多久（毫秒），默认 600。 */
  waitMs?: number
  /** 页面标题必须包含。 */
  titleContains?: string
  /** 必须成立的页面事实。 */
  expect?: BrowserExpect[]
  /** 是否把控制台 error 当成失败（默认 true）。 */
  forbidConsoleErrors?: boolean
  /** 是否把 4xx/5xx 与加载失败请求当成失败（默认 true）。 */
  forbidFailedRequests?: boolean
}

export interface VerifyCommand {
  id: string
  /** 要执行的命令，在工作区里跑（例如 `npm test`）。浏览器检查时可以为空。 */
  command: string
  /** 浏览器检查（L3）：有它就跑浏览器观察，不跑 shell 命令。 */
  browser?: BrowserCheck
  level: VerifyLevel
  /** 超时毫秒，默认 180000。 */
  timeoutMs?: number
  /** 可选命令：失败只记录，不阻断完成门禁（用于 lint 之类）。 */
  optional?: boolean
  /** 这条命令想证明什么，写进证据里便于人看。 */
  proves?: string
}

export interface RunBudget {
  /** 最多几个「模型 → 工具」步，含修复轮。 */
  maxSteps: number
  /** 最多几轮「验证失败 → 喂回证据 → 再修」。 */
  maxRepairRounds: number
  /** 无进展检测触发几次后暂停。 */
  maxStalls: number
  /** 墙钟上限（毫秒），0 表示不限。 */
  maxWallMs: number
}

export interface RunSpec {
  id: string
  createdAt: string
  /** 任务描述（人话，直接喂给模型）。 */
  task: string
  workspace: string
  /** 0→1 用模板名；存量仓库留空。 */
  template?: string
  /** 任务类型：影响策略（设计稿第 6 章双任务）。 */
  kind: 'new-app' | 'repo-change'
  acceptance: AcceptanceCriterion[]
  verify: VerifyCommand[]
  budget: RunBudget
  model: { provider: string; model: string; temperature?: number }
  permissions: { mode: PermissionMode; sandbox: SandboxMode }
  /** 允许改动的路径 glob（空 = 不限制）。超出范围算门禁不通过。 */
  scope?: string[]
  /** 这次任务引入/参考的第三方来源（固定版本 + 许可证证据）。 */
  sources?: SourceRef[]
  seed?: number
  notes?: string
}

export interface RunEvent {
  seq: number
  at: string
  type: string
  data?: unknown
}

export type EvidenceVerdict = 'pass' | 'fail' | 'skip' | 'error'

export interface Evidence {
  commandId: string
  command: string
  level: VerifyLevel
  verdict: EvidenceVerdict
  exitCode: number | null
  durationMs: number
  /** 输出尾部（够看错误，不撑爆结果文件）。 */
  outputTail: string
  /** 这条证据相对基线是「原有失败」还是「本次引入的回归」。 */
  baseline?: 'passed-before' | 'failed-before' | 'unknown'
  proves?: string
  at: string
}

export interface Artifact {
  id: string
  kind: 'log' | 'report' | 'patch' | 'screenshot' | 'file'
  /** 相对 run 目录的路径。 */
  path: string
  bytes: number
  createdAt: string
}

export interface RunChanges {
  added: string[]
  modified: string[]
  deleted: string[]
  /** 落在 spec.scope 之外的改动（scope 为空时永远是空数组）。 */
  outside: string[]
}

export interface RunMetrics {
  steps: number
  repairRounds: number
  stalls: number
  promptTokens: number
  completionTokens: number
  wallMs: number
}

export interface RunResult {
  runId: string
  status: RunStatus
  phase: RunPhase
  startedAt: string
  endedAt: string
  /** 一句话说明为什么是这个状态（人看的，不作为完成依据）。 */
  reason: string
  metrics: RunMetrics
  /** 验收条件逐条是否被证据覆盖。 */
  acceptance: { id: string; text: string; met: boolean; evidenceIds: string[] }[]
  evidence: Evidence[]
  artifacts: Artifact[]
  checkpoints: string[]
  /** 相对基线的工作区改动（范围外改动会让门禁不通过）。 */
  changes?: RunChanges
}

const MAX_TAIL = 4_000

export function runsDir(workspace: string): string {
  return join(workspace, '.mini-harness', 'runs')
}

export function runDir(workspace: string, runId: string): string {
  return join(runsDir(workspace), runId)
}

/** 生成按时间排序、可读的 run id。 */
export function newRunId(date = new Date()): string {
  const pad = (n: number): string => String(n).padStart(2, '0')
  const stamp = `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(
    date.getMinutes(),
  )}${pad(date.getSeconds())}`
  return `${stamp}-${Math.random().toString(36).slice(2, 6)}`
}

export function defaultBudget(): RunBudget {
  return { maxSteps: 30, maxRepairRounds: 3, maxStalls: 2, maxWallMs: 0 }
}

export interface SpecDefaults {
  workspace: string
  provider: string
  model: string
  mode: PermissionMode
  sandbox: SandboxMode
  temperature?: number
}

/**
 * 校验并补全 RunSpec。所有错误都用「人能照着改」的中文，不抛异常。
 */
type ParseResult<T> = { ok: true; value: T } | { ok: false; error: string }

/** 解析并校验 browser 字段。 */
export function parseBrowserCheck(raw: unknown): ParseResult<BrowserCheck | undefined> {
  if (raw === undefined) return { ok: true, value: undefined }
  if (!raw || typeof raw !== 'object') return { ok: false, error: '必须是对象' }
  const entry = raw as Record<string, unknown>
  const url = typeof entry.url === 'string' ? entry.url.trim() : ''
  if (!url) return { ok: false, error: '缺少 url' }
  if (!/^https?:\/\//.test(url)) return { ok: false, error: 'url 必须是 http(s) 地址' }
  const expect: BrowserExpect[] = []
  if (entry.expect !== undefined) {
    if (!Array.isArray(entry.expect)) return { ok: false, error: 'expect 必须是数组' }
    for (const [index, item] of entry.expect.entries()) {
      if (!item || typeof item !== 'object') return { ok: false, error: `expect[${index}] 必须是对象` }
      const rule = item as Record<string, unknown>
      const selector = typeof rule.selector === 'string' ? rule.selector.trim() : ''
      if (!selector) return { ok: false, error: `expect[${index}] 缺少 selector` }
      expect.push({
        selector,
        minCount: typeof rule.minCount === 'number' && rule.minCount > 0 ? Math.floor(rule.minCount) : undefined,
        text: typeof rule.text === 'string' ? rule.text : undefined,
      })
    }
  }
  return {
    ok: true,
    value: {
      url,
      serve: typeof entry.serve === 'string' && entry.serve.trim() ? entry.serve.trim() : undefined,
      waitMs: typeof entry.waitMs === 'number' && entry.waitMs >= 0 ? Math.floor(entry.waitMs) : undefined,
      titleContains: typeof entry.titleContains === 'string' ? entry.titleContains : undefined,
      expect: expect.length > 0 ? expect : undefined,
      forbidConsoleErrors: entry.forbidConsoleErrors !== false,
      forbidFailedRequests: entry.forbidFailedRequests !== false,
    },
  }
}

export function parseRunSpec(input: unknown, defaults: SpecDefaults): { ok: true; spec: RunSpec } | { ok: false; error: string } {
  if (!input || typeof input !== 'object') return { ok: false, error: 'RunSpec 必须是一个 JSON 对象' }
  const raw = input as Record<string, unknown>

  const task = typeof raw.task === 'string' ? raw.task.trim() : ''
  if (!task) return { ok: false, error: 'RunSpec 缺少 task（要做什么，一句话也行）' }

  const workspace = typeof raw.workspace === 'string' && raw.workspace.trim() ? raw.workspace.trim() : defaults.workspace

  const kind = raw.kind === 'new-app' || raw.kind === 'repo-change' ? raw.kind : 'repo-change'

  const acceptance: AcceptanceCriterion[] = []
  if (raw.acceptance !== undefined) {
    if (!Array.isArray(raw.acceptance)) return { ok: false, error: 'acceptance 必须是数组' }
    raw.acceptance.forEach((item, index) => {
      if (typeof item === 'string') {
        acceptance.push({ id: `A${index + 1}`, text: item.trim() })
        return
      }
      if (!item || typeof item !== 'object') return
      const entry = item as Record<string, unknown>
      const text = typeof entry.text === 'string' ? entry.text.trim() : ''
      if (!text) return
      const level = VERIFY_LEVELS.includes(entry.level as VerifyLevel) ? (entry.level as VerifyLevel) : undefined
      acceptance.push({ id: typeof entry.id === 'string' && entry.id ? entry.id : `A${index + 1}`, text, level })
    })
  }
  if (acceptance.length === 0) acceptance.push({ id: 'A1', text: task })

  const verify: VerifyCommand[] = []
  if (raw.verify !== undefined) {
    if (!Array.isArray(raw.verify)) return { ok: false, error: 'verify 必须是数组' }
    for (const [index, item] of raw.verify.entries()) {
      if (!item || typeof item !== 'object') return { ok: false, error: `verify[${index}] 必须是对象` }
      const entry = item as Record<string, unknown>
      const command = typeof entry.command === 'string' ? entry.command.trim() : ''
      const browser = parseBrowserCheck(entry.browser)
      if (!browser.ok) return { ok: false, error: `verify[${index}].browser ${browser.error}` }
      if (!command && !browser.value) return { ok: false, error: `verify[${index}] 缺少 command（或写 browser 做浏览器检查）` }
      const level = entry.level as VerifyLevel
      if (!VERIFY_LEVELS.includes(level)) {
        return { ok: false, error: `verify[${index}].level 必须是 ${VERIFY_LEVELS.join('/')} 之一` }
      }
      verify.push({
        id: typeof entry.id === 'string' && entry.id ? entry.id : `V${index + 1}`,
        command: command || `browser ${browser.value?.url ?? ''}`,
        browser: browser.value,
        level,
        timeoutMs: typeof entry.timeoutMs === 'number' && entry.timeoutMs > 0 ? entry.timeoutMs : undefined,
        optional: entry.optional === true,
        proves: typeof entry.proves === 'string' ? entry.proves : undefined,
      })
    }
  }

  const sources: SourceRef[] = []
  if (raw.sources !== undefined) {
    if (!Array.isArray(raw.sources)) return { ok: false, error: 'sources 必须是数组' }
    for (const [index, item] of raw.sources.entries()) {
      if (!item || typeof item !== 'object') return { ok: false, error: `sources[${index}] 必须是对象` }
      const entry = item as Record<string, unknown>
      const repo = typeof entry.repo === 'string' ? entry.repo.trim() : ''
      const url = typeof entry.url === 'string' ? entry.url.trim() : ''
      if (!repo || !url) return { ok: false, error: `sources[${index}] 需要 repo 和 url` }
      const verdict = entry.licenseVerdict as LicenseVerdict
      if (!['allow', 'review', 'block'].includes(verdict)) {
        return { ok: false, error: `sources[${index}].licenseVerdict 必须是 allow/review/block` }
      }
      sources.push({
        repo,
        url,
        ref: typeof entry.ref === 'string' ? entry.ref : undefined,
        commit: typeof entry.commit === 'string' ? entry.commit : undefined,
        license: typeof entry.license === 'string' ? entry.license : undefined,
        licenseVerdict: verdict,
        retrievedAt: typeof entry.retrievedAt === 'string' ? entry.retrievedAt : new Date().toISOString(),
        note: typeof entry.note === 'string' ? entry.note : undefined,
      })
    }
  }

  const budgetRaw = (raw.budget ?? {}) as Record<string, unknown>
  const budget: RunBudget = {
    maxSteps:
      typeof budgetRaw.maxSteps === 'number' && budgetRaw.maxSteps > 0 ? Math.floor(budgetRaw.maxSteps) : defaultBudget().maxSteps,
    maxRepairRounds:
      typeof budgetRaw.maxRepairRounds === 'number' && budgetRaw.maxRepairRounds >= 0
        ? Math.floor(budgetRaw.maxRepairRounds)
        : defaultBudget().maxRepairRounds,
    maxStalls:
      typeof budgetRaw.maxStalls === 'number' && budgetRaw.maxStalls >= 1 ? Math.floor(budgetRaw.maxStalls) : defaultBudget().maxStalls,
    maxWallMs: typeof budgetRaw.maxWallMs === 'number' && budgetRaw.maxWallMs > 0 ? Math.floor(budgetRaw.maxWallMs) : 0,
  }

  const modelRaw = (raw.model ?? {}) as Record<string, unknown>
  const permissionsRaw = (raw.permissions ?? {}) as Record<string, unknown>

  const spec: RunSpec = {
    id: typeof raw.id === 'string' && raw.id ? raw.id : newRunId(),
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : new Date().toISOString(),
    task,
    workspace,
    template: typeof raw.template === 'string' ? raw.template : undefined,
    kind,
    acceptance,
    verify,
    budget,
    model: {
      provider: typeof modelRaw.provider === 'string' ? modelRaw.provider : defaults.provider,
      model: typeof modelRaw.model === 'string' ? modelRaw.model : defaults.model,
      temperature: typeof modelRaw.temperature === 'number' ? modelRaw.temperature : defaults.temperature,
    },
    permissions: {
      mode: (permissionsRaw.mode as PermissionMode) ?? defaults.mode,
      sandbox: (permissionsRaw.sandbox as SandboxMode) ?? defaults.sandbox,
    },
    scope: Array.isArray(raw.scope) ? raw.scope.map((item) => String(item)) : typeof raw.scope === 'string' ? [raw.scope] : undefined,
    sources: sources.length > 0 ? sources : undefined,
    seed: typeof raw.seed === 'number' ? raw.seed : undefined,
    notes: typeof raw.notes === 'string' ? raw.notes : undefined,
  }
  return { ok: true, spec }
}

/** 从文件读 RunSpec（也接受 .json 里包一层 `{ spec: ... }`）。 */
export async function loadRunSpec(
  file: string,
  defaults: SpecDefaults,
): Promise<{ ok: true; spec: RunSpec } | { ok: false; error: string }> {
  let text: string
  try {
    text = await readFile(file, 'utf8')
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
  } catch (error) {
    return { ok: false, error: `读不到 RunSpec 文件：${file}（${error instanceof Error ? error.message : String(error)}）` }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    return { ok: false, error: `RunSpec 不是合法 JSON：${error instanceof Error ? error.message : String(error)}` }
  }
  if (parsed && typeof parsed === 'object' && 'spec' in (parsed as Record<string, unknown>)) {
    parsed = (parsed as Record<string, unknown>).spec
  }
  return parseRunSpec(parsed, defaults)
}

/** 一次 Run 的落盘句柄：事件追加、产物保存、结果读写。 */
export class RunStore {
  readonly workspace: string
  readonly runId: string
  readonly dir: string
  private seq = 0
  /** 写事件串行化：并发 append 也不能让序号和落盘顺序错位。 */
  private writeQueue: Promise<void> = Promise.resolve()

  constructor(workspace: string, runId: string) {
    this.workspace = workspace
    this.runId = runId
    this.dir = runDir(workspace, runId)
  }

  get specPath(): string {
    return join(this.dir, 'spec.json')
  }

  get eventsPath(): string {
    return join(this.dir, 'events.jsonl')
  }

  get resultPath(): string {
    return join(this.dir, 'result.json')
  }

  get artifactsDir(): string {
    return join(this.dir, 'artifacts')
  }

  get checkpointsDir(): string {
    return join(this.dir, 'checkpoints')
  }

  async init(spec: RunSpec): Promise<void> {
    await mkdir(this.artifactsDir, { recursive: true })
    await mkdir(this.checkpointsDir, { recursive: true })
    await writeFile(this.specPath, `${JSON.stringify(spec, null, 2)}\n`, 'utf8')
    await writeFile(this.eventsPath, '', 'utf8')
  }

  /** 追加一条事件。事件是审计与回放的唯一来源，写失败不阻断执行。 */
  async append(type: string, data?: unknown): Promise<RunEvent> {
    const event: RunEvent = { seq: ++this.seq, at: new Date().toISOString(), type, data }
    const line = `${JSON.stringify(event)}\n`
    this.writeQueue = this.writeQueue.then(async () => {
      try {
        await appendFile(this.eventsPath, line, 'utf8')
      } catch {
        /* 事件写不进去也不该让任务失败 */
      }
    })
    await this.writeQueue
    return event
  }

  async readEvents(): Promise<RunEvent[]> {
    if (!existsSync(this.eventsPath)) return []
    const text = await readFile(this.eventsPath, 'utf8')
    const events: RunEvent[] = []
    for (const line of text.split('\n')) {
      const trimmed = line.trim()
      if (!trimmed) continue
      try {
        events.push(JSON.parse(trimmed) as RunEvent)
      } catch {
        /* 半行（进程被杀）直接跳过 */
      }
    }
    this.seq = events.length
    return events
  }

  async saveArtifact(kind: Artifact['kind'], name: string, content: string | Buffer): Promise<Artifact> {
    await mkdir(this.artifactsDir, { recursive: true })
    const safe = name.replace(/[\\/:*?"<>|]/g, '-')
    const path = join(this.artifactsDir, safe)
    await writeFile(path, content)
    const size = typeof content === 'string' ? Buffer.byteLength(content) : content.length
    return { id: `${kind}-${safe}`, kind, path: `artifacts/${safe}`, bytes: size, createdAt: new Date().toISOString() }
  }

  async saveResult(result: RunResult): Promise<void> {
    await writeFile(this.resultPath, `${JSON.stringify(result, null, 2)}\n`, 'utf8')
  }

  async loadResult(): Promise<RunResult | null> {
    if (!existsSync(this.resultPath)) return null
    try {
      return JSON.parse(await readFile(this.resultPath, 'utf8')) as RunResult
    } catch {
      return null
    }
  }

  async loadSpec(): Promise<RunSpec | null> {
    if (!existsSync(this.specPath)) return null
    try {
      return JSON.parse(await readFile(this.specPath, 'utf8')) as RunSpec
    } catch {
      return null
    }
  }
}

export interface RunSummary {
  runId: string
  status: RunStatus | 'unknown'
  task: string
  startedAt: string
  endedAt?: string
  phase?: RunPhase
  reason?: string
  steps?: number
}

/** 列出工作区里的所有 run（新的在前）。 */
export async function listRuns(workspace: string, limit = 20): Promise<RunSummary[]> {
  const root = runsDir(workspace)
  if (!existsSync(root)) return []
  const names = (await readdir(root, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name)
  const summaries: RunSummary[] = []
  for (const runId of names) {
    const store = new RunStore(workspace, runId)
    const spec = await store.loadSpec()
    const result = await store.loadResult()
    summaries.push({
      runId,
      status: result?.status ?? (spec ? 'running' : 'unknown'),
      task: spec?.task ?? '',
      startedAt: result?.startedAt ?? spec?.createdAt ?? '',
      endedAt: result?.endedAt,
      phase: result?.phase,
      reason: result?.reason,
      steps: result?.metrics.steps,
    })
  }
  summaries.sort((a, b) => (a.startedAt < b.startedAt ? 1 : -1))
  return summaries.slice(0, limit)
}

/** 把证据压成一段给模型看的文本（修复轮喂回去的就是这个）。 */
export function formatEvidence(evidence: Evidence[]): string {
  if (evidence.length === 0) return '（没有验证证据）'
  const lines: string[] = []
  for (const item of evidence) {
    const mark = item.verdict === 'pass' ? '通过' : item.verdict === 'skip' ? '跳过' : item.verdict === 'error' ? '执行出错' : '失败'
    const note = item.baseline === 'failed-before' ? '（基线就失败，不算本次回归）' : ''
    lines.push(`[${item.level}] ${item.commandId}：${mark}${note} · 退出码 ${item.exitCode ?? 'n/a'} · ${item.durationMs}ms`)
    if (item.verdict !== 'pass' && item.outputTail.trim()) {
      lines.push(indent(clipTail(item.outputTail), '    '))
    }
  }
  return lines.join('\n')
}

function indent(text: string, prefix: string): string {
  return text
    .split('\n')
    .map((line) => `${prefix}${line}`)
    .join('\n')
}

/** 只留尾部：错误一般在最后。 */
export function clipTail(text: string, limit = MAX_TAIL): string {
  const trimmed = text.replace(/\r\n/g, '\n').trimEnd()
  if (trimmed.length <= limit) return trimmed
  return `…（前面省略 ${trimmed.length - limit} 字符）\n${trimmed.slice(-limit)}`
}

export { MAX_TAIL }
