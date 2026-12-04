// 评测任务包：把「一个任务」连同起始文件、验收命令、期望结果打包，批量跑、批量比。
//
// 设计稿第三阶段要求：可复现的评测、A/B 对比、指标落盘。这里做最小闭环：
//   - 任务包 JSON：fixture（起始文件）+ verify（验收命令）+ expect（期望状态）
//   - 每个包跑在独立临时工作区，互不污染
//   - --mock 时用包里的 mockScript 驱动假模型，离线可复现；接真模型时去掉 --mock
//   - 结果落盘 JSON，可 --eval-compare 两份做 A/B
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import type { Config } from './config.ts'
import type { ChatResult, ToolCall } from './llm.ts'
import type { RunBudget, RunResult, RunSpec, VerifyCommand } from './run.ts'
import { parseRunSpec } from './run.ts'
import { executeRun } from './runloop.ts'
import { createTools } from './tools.ts'

export interface EvalMockStep {
  /** 调一个工具。 */
  tool?: string
  args?: Record<string, unknown>
  /** 或者直接说一句话（结束这一轮）。 */
  text?: string
}

export interface EvalExpectation {
  status: 'passed' | 'failed' | 'paused'
  /** 步数上限（防跑飞）。 */
  maxSteps?: number
  /** 至少要有一条通过的证据（commandId）。 */
  requireEvidence?: string[]
}

export interface EvalPack {
  id: string
  name: string
  description?: string
  kind: 'new-app' | 'repo-change'
  template?: string
  task: string
  acceptance?: string[]
  verify: VerifyCommand[]
  scope?: string[]
  budget?: Partial<RunBudget>
  /** 起始文件：相对路径 → 内容。 */
  fixture?: Record<string, string>
  expect: EvalExpectation
  /** 离线（--mock）跑时喂给假模型的脚本。 */
  mockScript?: EvalMockStep[]
}

export interface EvalPackResult {
  packId: string
  name: string
  expected: EvalExpectation['status']
  actual: RunResult['status']
  matched: boolean
  reason: string
  /** 具体哪条期望没满足。 */
  mismatches: string[]
  metrics: { steps: number; repairRounds: number; wallMs: number; tokensIn: number; tokensOut: number }
  evidence: { pass: number; fail: number; skip: number; total: number }
  runId: string
}

export interface EvalReport {
  version: 1
  startedAt: string
  finishedAt: string
  mode: 'mock' | 'model'
  model: { provider: string; model: string }
  packs: EvalPackResult[]
  summary: { total: number; matched: number; passRate: number; avgSteps: number; totalWallMs: number }
}

type ParseResult<T> = { ok: true; value: T } | { ok: false; error: string }

function str(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

/** 解析一个任务包。 */
export function parseEvalPack(raw: unknown, index = 0): ParseResult<EvalPack> {
  if (!raw || typeof raw !== 'object') return { ok: false, error: `pack[${index}] 必须是对象` }
  const entry = raw as Record<string, unknown>
  const id = str(entry.id).trim()
  if (!id) return { ok: false, error: `pack[${index}] 缺少 id` }
  const task = str(entry.task).trim()
  if (!task) return { ok: false, error: `${id} 缺少 task` }
  const kind = entry.kind === 'new-app' ? 'new-app' : entry.kind === 'repo-change' ? 'repo-change' : undefined
  if (!kind) return { ok: false, error: `${id}.kind 必须是 new-app 或 repo-change` }

  const verifyRaw = entry.verify
  if (!Array.isArray(verifyRaw)) return { ok: false, error: `${id}.verify 必须是数组` }
  const verify: VerifyCommand[] = []
  for (const [vi, item] of verifyRaw.entries()) {
    if (!item || typeof item !== 'object') return { ok: false, error: `${id}.verify[${vi}] 必须是对象` }
    const command = item as Record<string, unknown>
    const text = str(command.command).trim()
    if (!text) return { ok: false, error: `${id}.verify[${vi}] 缺少 command` }
    const level = command.level
    if (!['L0', 'L1', 'L2', 'L3', 'L4'].includes(String(level))) {
      return { ok: false, error: `${id}.verify[${vi}].level 必须是 L0–L4` }
    }
    verify.push({
      id: str(command.id) || `V${vi + 1}`,
      command: text,
      level: level as VerifyCommand['level'],
      timeoutMs: typeof command.timeoutMs === 'number' ? command.timeoutMs : undefined,
      optional: command.optional === true,
      proves: str(command.proves) || undefined,
    })
  }

  const expectRaw = (entry.expect ?? {}) as Record<string, unknown>
  const status = expectRaw.status
  if (status !== 'passed' && status !== 'failed' && status !== 'paused') {
    return { ok: false, error: `${id}.expect.status 必须是 passed/failed/paused` }
  }
  const fixtureRaw = (entry.fixture ?? {}) as Record<string, unknown>
  const fixture: Record<string, string> = {}
  for (const [path, content] of Object.entries(fixtureRaw)) {
    if (typeof content !== 'string') return { ok: false, error: `${id}.fixture.${path} 必须是字符串` }
    fixture[path] = content
  }

  const mockScript: EvalMockStep[] = []
  if (entry.mockScript !== undefined) {
    if (!Array.isArray(entry.mockScript)) return { ok: false, error: `${id}.mockScript 必须是数组` }
    for (const [mi, item] of entry.mockScript.entries()) {
      if (!item || typeof item !== 'object') return { ok: false, error: `${id}.mockScript[${mi}] 必须是对象` }
      const step = item as Record<string, unknown>
      mockScript.push({
        tool: str(step.tool) || undefined,
        args: step.args && typeof step.args === 'object' ? (step.args as Record<string, unknown>) : undefined,
        text: str(step.text) || undefined,
      })
    }
  }

  const budgetRaw = (entry.budget ?? {}) as Record<string, unknown>
  const budget: Partial<RunBudget> = {}
  for (const key of ['maxSteps', 'maxRepairRounds', 'maxStalls', 'maxWallMs'] as const) {
    if (typeof budgetRaw[key] === 'number') budget[key] = budgetRaw[key] as number
  }

  return {
    ok: true,
    value: {
      id,
      name: str(entry.name) || id,
      description: str(entry.description) || undefined,
      kind,
      template: str(entry.template) || undefined,
      task,
      acceptance: Array.isArray(entry.acceptance) ? entry.acceptance.map((item) => String(item)) : undefined,
      verify,
      scope: Array.isArray(entry.scope) ? entry.scope.map((item) => String(item)) : undefined,
      budget: Object.keys(budget).length > 0 ? budget : undefined,
      fixture: Object.keys(fixture).length > 0 ? fixture : undefined,
      expect: {
        status,
        maxSteps: typeof expectRaw.maxSteps === 'number' ? expectRaw.maxSteps : undefined,
        requireEvidence: Array.isArray(expectRaw.requireEvidence) ? expectRaw.requireEvidence.map((item) => String(item)) : undefined,
      },
      mockScript: mockScript.length > 0 ? mockScript : undefined,
    },
  }
}

export interface LoadPacksResult {
  packs: EvalPack[]
  errors: string[]
  /** 包的来源文件，便于报告里注明。 */
  files: string[]
}

/** 从目录（或单个 .json）加载任务包，按 id 排序。 */
export async function loadEvalPacks(target: string): Promise<LoadPacksResult> {
  const abs = resolve(target)
  const errors: string[] = []
  const packs: EvalPack[] = []
  const files: string[] = []
  if (!existsSync(abs)) return { packs, errors: [`找不到评测目录：${target}`], files }

  const entries = abs.endsWith('.json') ? [abs] : (await readdir(abs, { withFileTypes: true })).filter((entry) => entry.isFile() && entry.name.endsWith('.json')).map((entry) => join(abs, entry.name))
  for (const file of entries.sort()) {
    let raw: unknown
    try {
      raw = JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''))
    } catch (error) {
      errors.push(`${file}：不是合法 JSON（${error instanceof Error ? error.message : String(error)}）`)
      continue
    }
    // 允许一个文件里放数组
    const list = Array.isArray(raw) ? raw : [raw]
    for (const [index, item] of list.entries()) {
      const parsed = parseEvalPack(item, index)
      if (!parsed.ok) errors.push(`${file}：${parsed.error}`)
      else {
        if (packs.some((pack) => pack.id === parsed.value.id)) errors.push(`${file}：任务包 id 重复（${parsed.value.id}）`)
        else packs.push(parsed.value)
      }
    }
    files.push(file)
  }
  packs.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  return { packs, errors, files }
}

/** 用包里的脚本造一个假模型（离线可复现）。 */
export function mockChatFromScript(script: EvalMockStep[]): (options: { messages: Array<Record<string, unknown>>; tools?: unknown[] }) => Promise<ChatResult> {
  let index = 0
  return async () => {
    const step = script[index]
    index += 1
    if (!step) return { content: '（评测脚本已结束）', toolCalls: [], finishReason: 'stop' }
    if (step.tool) {
      const call: ToolCall = {
        id: `call_eval_${index}`,
        type: 'function',
        function: { name: step.tool, arguments: JSON.stringify(step.args ?? {}) },
      }
      return { content: '', toolCalls: [call], finishReason: 'tool_calls' }
    }
    return { content: step.text ?? '完成', toolCalls: [], finishReason: 'stop' }
  }
}

export interface EvalRunOptions {
  config: Config
  /** 临时工作区放哪。 */
  workDir: string
  /** true = 用包里的 mockScript 当模型。 */
  mock?: boolean
  signal?: AbortSignal
  onPackStart?: (pack: EvalPack, index: number, total: number) => void
  onPackEnd?: (result: EvalPackResult) => void
}

/** 跑一个任务包：独立工作区 → 铺 fixture → 执行 Run → 比对期望。 */
export async function runEvalPack(pack: EvalPack, options: EvalRunOptions): Promise<EvalPackResult> {
  const suffix = randomBytes(3).toString('hex')
  const workspace = join(options.workDir, `${pack.id}-${suffix}`)
  await rm(workspace, { recursive: true, force: true })
  await mkdir(workspace, { recursive: true })
  for (const [path, content] of Object.entries(pack.fixture ?? {})) {
    const abs = join(workspace, path)
    await mkdir(dirname(abs), { recursive: true })
    await writeFile(abs, content, 'utf8')
  }

  const defaults = {
    workspace,
    provider: options.mock ? 'mock' : options.config.provider,
    model: options.mock ? 'mock' : options.config.model,
    mode: 'yolo' as const,
    sandbox: options.config.sandbox,
    temperature: options.config.temperature,
  }
  const parsed = parseRunSpec(
    {
      task: pack.task,
      kind: pack.kind,
      template: pack.template,
      acceptance: pack.acceptance,
      verify: pack.verify,
      scope: pack.scope,
      budget: pack.budget,
    },
    defaults,
  )
  if (!parsed.ok) {
    return {
      packId: pack.id,
      name: pack.name,
      expected: pack.expect.status,
      actual: 'failed',
      matched: false,
      reason: `任务包本身不合法：${parsed.error}`,
      mismatches: [parsed.error],
      metrics: { steps: 0, repairRounds: 0, wallMs: 0, tokensIn: 0, tokensOut: 0 },
      evidence: { pass: 0, fail: 0, skip: 0, total: 0 },
      runId: '',
    }
  }
  const spec: RunSpec = parsed.spec
  const runConfig: Config = {
    ...options.config,
    workspace,
    provider: defaults.provider,
    model: defaults.model,
    permissionMode: 'yolo',
  }
  const tools = createTools(runConfig, {})
  const started = Date.now()
  let result: RunResult
  try {
    result = await executeRun({
      config: runConfig,
      spec,
      tools,
      chat: options.mock ? (mockChatFromScript(pack.mockScript ?? []) as never) : undefined,
      signal: options.signal,
    })
  } catch (error) {
    result = {
      runId: spec.id,
      task: spec.task,
      status: 'failed',
      phase: 'implement',
      startedAt: new Date().toISOString(),
      endedAt: new Date().toISOString(),
      reason: `评测执行抛错：${error instanceof Error ? error.message : String(error)}`,
      acceptance: [],
      evidence: [],
      artifacts: [],
      checkpoints: [],
      metrics: { steps: 0, repairRounds: 0, wallMs: 0, tokensIn: 0, tokensOut: 0 },
    }
  }
  const wallMs = Date.now() - started
  const mismatches: string[] = []
  if (result.status !== pack.expect.status) mismatches.push(`状态：期望 ${pack.expect.status}，实际 ${result.status}`)
  if (pack.expect.maxSteps !== undefined && result.metrics.steps > pack.expect.maxSteps) {
    mismatches.push(`步数 ${result.metrics.steps} 超过上限 ${pack.expect.maxSteps}`)
  }
  for (const commandId of pack.expect.requireEvidence ?? []) {
    const found = result.evidence.some((item) => item.commandId === commandId && item.verdict === 'pass')
    if (!found) mismatches.push(`缺少通过证据 ${commandId}`)
  }
  const evidence = {
    pass: result.evidence.filter((item) => item.verdict === 'pass').length,
    fail: result.evidence.filter((item) => item.verdict === 'fail' || item.verdict === 'error').length,
    skip: result.evidence.filter((item) => item.verdict === 'skip').length,
    total: result.evidence.length,
  }
  const packResult: EvalPackResult = {
    packId: pack.id,
    name: pack.name,
    expected: pack.expect.status,
    actual: result.status,
    matched: mismatches.length === 0,
    reason: result.reason,
    mismatches,
    metrics: {
      steps: result.metrics.steps,
      repairRounds: result.metrics.repairRounds,
      wallMs,
      tokensIn: result.metrics.tokensIn,
      tokensOut: result.metrics.tokensOut,
    },
    evidence,
    runId: spec.id,
  }
  // 临时工作区默认收掉；需要看现场时保留（run 目录在 workspace/.mini-harness 里）
  if (!process.env.MINI_HARNESS_EVAL_KEEP) await rm(workspace, { recursive: true, force: true })
  return packResult
}

/** 批量跑任务包。 */
export async function runEvalSuite(packs: EvalPack[], options: EvalRunOptions): Promise<EvalReport> {
  const startedAt = new Date().toISOString()
  const results: EvalPackResult[] = []
  for (const [index, pack] of packs.entries()) {
    options.onPackStart?.(pack, index, packs.length)
    const result = await runEvalPack(pack, options)
    results.push(result)
    options.onPackEnd?.(result)
  }
  const finishedAt = new Date().toISOString()
  const matched = results.filter((item) => item.matched).length
  const totalSteps = results.reduce((sum, item) => sum + item.metrics.steps, 0)
  return {
    version: 1,
    startedAt,
    finishedAt,
    mode: options.mock ? 'mock' : 'model',
    model: { provider: options.config.provider, model: options.config.model },
    packs: results,
    summary: {
      total: results.length,
      matched,
      passRate: results.length > 0 ? Math.round((matched / results.length) * 1000) / 10 : 0,
      avgSteps: results.length > 0 ? Math.round((totalSteps / results.length) * 10) / 10 : 0,
      totalWallMs: results.reduce((sum, item) => sum + item.metrics.wallMs, 0),
    },
  }
}

/** 报告存盘（JSON）。 */
export async function saveEvalReport(report: EvalReport, dir: string): Promise<string> {
  await mkdir(dir, { recursive: true })
  const stamp = report.startedAt.replace(/[:.]/g, '-').replace('T', '_').slice(0, 19)
  const file = join(dir, `${stamp}-${report.mode}.json`)
  await writeFile(file, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
  return file
}

export async function loadEvalReport(file: string): Promise<EvalReport> {
  const raw = JSON.parse((await readFile(resolve(file), 'utf8')).replace(/^\uFEFF/, '')) as EvalReport
  return raw
}

/** 报告压成 markdown 表格。 */
export function formatEvalReport(report: EvalReport): string {
  const lines: string[] = []
  lines.push(`## 评测报告（${report.mode === 'mock' ? '离线 mock' : `${report.model.provider}/${report.model.model}`}）`)
  lines.push('')
  lines.push(`- 时间：${report.startedAt} → ${report.finishedAt}`)
  lines.push(`- 通过：${report.summary.matched}/${report.summary.total}（${report.summary.passRate}%），平均 ${report.summary.avgSteps} 步，总耗时 ${Math.round(report.summary.totalWallMs / 1000)}s`)
  lines.push('')
  lines.push('| 任务包 | 期望 | 实际 | 结果 | 步数 | 修复轮 | 耗时 | 证据(过/败/跳) |')
  lines.push('|---|---|---|---|---|---|---|---|')
  for (const pack of report.packs) {
    const verdict = pack.matched ? '✔' : '✖'
    const detail = pack.matched ? '' : ` ${pack.mismatches.join('；')}`
    lines.push(
      `| ${pack.packId} | ${pack.expected} | ${pack.actual} | ${verdict}${detail} | ${pack.metrics.steps} | ${pack.metrics.repairRounds} | ${Math.round(pack.metrics.wallMs / 1000)}s | ${pack.evidence.pass}/${pack.evidence.fail}/${pack.evidence.skip} |`,
    )
  }
  const failed = report.packs.filter((pack) => !pack.matched)
  if (failed.length > 0) {
    lines.push('')
    lines.push('失败原因：')
    for (const pack of failed) {
      lines.push(`- **${pack.packId}**：${pack.mismatches.join('；') || pack.reason}`)
    }
  }
  return lines.join('\n')
}

/** 两份报告做 A/B 对比。 */
export function compareReports(baseline: EvalReport, candidate: EvalReport): string {
  const lines: string[] = []
  const b = baseline.summary
  const c = candidate.summary
  lines.push('## A/B 对比')
  lines.push('')
  lines.push(`| 指标 | A：${baseline.mode === 'mock' ? 'mock' : `${baseline.model.provider}/${baseline.model.model}`} | B：${candidate.mode === 'mock' ? 'mock' : `${candidate.model.provider}/${candidate.model.model}`} | 变化 |`)
  lines.push('|---|---|---|---|')
  const delta = (from: number, to: number, unit = ''): string => {
    const diff = Math.round((to - from) * 10) / 10
    return `${diff > 0 ? '+' : ''}${diff}${unit}`
  }
  lines.push(`| 通过率 | ${b.passRate}% | ${c.passRate}% | ${delta(b.passRate, c.passRate, '%')} |`)
  lines.push(`| 通过数 | ${b.matched}/${b.total} | ${c.matched}/${c.total} | ${delta(b.matched, c.matched)} |`)
  lines.push(`| 平均步数 | ${b.avgSteps} | ${c.avgSteps} | ${delta(b.avgSteps, c.avgSteps)} |`)
  lines.push(`| 总耗时 | ${Math.round(b.totalWallMs / 1000)}s | ${Math.round(c.totalWallMs / 1000)}s | ${delta(Math.round(b.totalWallMs / 1000), Math.round(c.totalWallMs / 1000), 's')} |`)
  lines.push('')
  const byId = new Map(candidate.packs.map((pack) => [pack.packId, pack]))
  const changed: string[] = []
  for (const pack of baseline.packs) {
    const other = byId.get(pack.packId)
    if (!other) continue
    if (pack.matched !== other.matched) changed.push(`- ${pack.packId}：${pack.matched ? 'A 过 B 败' : 'A 败 B 过'}`)
    else if (other.metrics.steps !== pack.metrics.steps) changed.push(`- ${pack.packId}：步数 ${pack.metrics.steps} → ${other.metrics.steps}`)
  }
  lines.push(changed.length > 0 ? `逐包差异：\n${changed.join('\n')}` : '逐包结果一致')
  return lines.join('\n')
}
