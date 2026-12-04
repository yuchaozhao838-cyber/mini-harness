// 多 Agent 团队：规划 → 执行 → 独立验收，验收可以驳回、要求重做。
//
// 角色固定、职责分离，不是为了「多几个 agent 看着热闹」：
//   planner（规划）：只读，把任务拆成可执行的子任务，写清每项怎么验（可选，--team-plan）。
//   executor（执行）：有写权限，按子任务逐个跑内核的完整 Run（基线/门禁/检查点），共享一块任务板。
//   verifier（验收）：只读 + 独立上下文，在**干净副本**上重跑验收命令，再检查改动是否真的对题。
// 团队判定 = 硬门禁（验收命令）AND 验收 agent 的结论；任何一方不通过都算失败，驳回原因带回执行者重做。
// 产物：.mini-harness/team/<stamp>/ 下 plan.json、board.json、report.{json,md}。
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { Config } from './config.ts'
import type { Evidence, RunSpec } from './run.ts'
import { formatEvidence } from './run.ts'
import { executeRun, verifyOnly } from './runloop.ts'
import type { RunHooks } from './runloop.ts'
import { createTools } from './tools.ts'
import { Agent } from './agent.ts'
import { chatStream } from './llm.ts'
import { captureBaseline, describeChanges, diffBaseline } from './baseline.ts'
import type { BaselineSnapshot } from './baseline.ts'
import { copyWorkspace } from './parallel.ts'
import type { SandboxProvider } from './sandbox-provider.ts'

export const TEAM_SYSTEM = [
  '你是一个独立验收 agent。你不写代码、不改文件，只负责判断执行 agent 的改动是否真的完成了任务。',
  '你会拿到：任务原文、任务板（规划的子任务与各自执行结果）、验收命令的真实结果、改动文件列表与内容。',
  '你的职责是挑毛病：验收命令通过但任务没做到、子任务漏做、改动超出范围、只改了表面、遗漏边界，都要驳回。',
  '最后只输出一行 JSON：{"pass": true|false, "reasons": ["..."], "risks": ["..."]}，不要输出其它内容。',
  '用用户使用的语言写 reasons/risks。',
].join(' ')

export const PLANNER_SYSTEM = [
  '你是一个规划 agent。你只读代码、不写文件，把任务拆成 1-5 个可独立执行的子任务。',
  '每个子任务要有明确目标，能独立验收；能写验收命令就写（例如 node test/x.mjs、npm test）。',
  '最后只输出一行 JSON：{"summary":"一句话方案","subtasks":[{"id":"1","title":"短标题","task":"执行者要做的具体事情","verify":["命令"]}],"acceptance":["验收条件"]}',
  '不要输出其它内容。用用户使用的语言写内容。',
].join(' ')

const MAX_VERIFIER_STEPS = 8
const MAX_PLANNER_STEPS = 6

export interface VerifierVerdict {
  pass: boolean
  reasons: string[]
  risks: string[]
  raw: string
  steps: number
  promptTokens: number
  completionTokens: number
}

export interface PlannedSubtask {
  id: string
  title: string
  task: string
  verify: string[]
}

export interface TeamPlan {
  summary: string
  subtasks: PlannedSubtask[]
  acceptance: string[]
  source: 'planner' | 'fallback'
}

export interface TeamBoardEntry {
  id: string
  title: string
  task: string
  status: 'pending' | 'passed' | 'failed' | 'skipped'
  runId?: string
  runStatus?: string
  verifyPassed?: boolean
  steps?: number
  reason?: string
}

export interface TeamExecutorResult {
  runId: string
  status: string
  reason: string
  steps: number
  repairRounds: number
  wallMs: number
  evidence: Evidence[]
}

export interface TeamVerifierResult {
  verifyPassed: boolean
  verifyReason: string
  verifyEvidence: Evidence[]
  modelPass: boolean | null
  reasons: string[]
  risks: string[]
  modelSteps: number
  workspace: string
  changes: string[]
}

export interface TeamRound {
  round: number
  executor: TeamExecutorResult
  verifier: TeamVerifierResult
  verdict: 'pass' | 'reject'
  reasons: string[]
}

export interface TeamReport {
  version: 1
  task: string
  specId: string
  status: 'passed' | 'failed'
  reason: string
  plan: TeamPlan
  board: TeamBoardEntry[]
  rounds: TeamRound[]
  wallMs: number
  executorSteps: number
  verifierSteps: number
  reportDir: string
  planJson: string
  boardJson: string
  reportJson: string
  reportMd: string
}

export interface TeamOptions {
  config: Config
  spec: RunSpec
  /** 最多几轮「执行 → 验收」，默认 2。 */
  rounds?: number
  /** 规划 agent 的配置覆盖。 */
  plannerConfig?: Partial<Config>
  /** 验收 agent 的配置覆盖（例如换一个更便宜的模型）。 */
  verifierConfig?: Partial<Config>
  /** 注入模型调用（测试用）。executor/planner/verifier 分开注入。 */
  chat?: {
    executor?: ConstructorParameters<typeof Agent>[3]['chat']
    planner?: ConstructorParameters<typeof Agent>[3]['chat']
    verifier?: ConstructorParameters<typeof Agent>[3]['chat']
  }
  /** 是否启用规划 agent，默认 false（单任务直跑）。 */
  plan?: boolean
  /** 执行者用的沙箱（容器/远程）。 */
  sandbox?: SandboxProvider
  /** 验收者在干净副本上用的沙箱工厂（不传就在本地副本上跑命令）。 */
  verifySandboxFactory?: (workspace: string) => Promise<SandboxProvider> | SandboxProvider
  browserRun?: ConstructorParameters<typeof executeRun>[0]['browserRun']
  signal?: AbortSignal
  hooks?: RunHooks
  onPhase?: (message: string) => void
  onRound?: (round: TeamRound) => void
  /** 团队报告目录，默认 <workspace>/.mini-harness/team/<时间戳>。 */
  reportDir?: string
  /** 验收是否在干净副本上跑，默认 true。 */
  cleanVerify?: boolean
  /** 是否让验收 agent 做模型复核，默认 true（mock provider 默认 false）。 */
  review?: boolean
}

export function newTeamId(): string {
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
  return `team-${stamp}-${Math.random().toString(36).slice(2, 6)}`
}

function parseJsonObject(text: string): Record<string, unknown> | undefined {
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start === -1 || end <= start) return undefined
  try {
    return JSON.parse(text.slice(start, end + 1)) as Record<string, unknown>
  } catch {
    return undefined
  }
}

/** 从模型输出里抠出验收结论；抠不出来按失败处理（验收必须给明确结论）。 */
export function parseVerifierVerdict(text: string): { pass: boolean; reasons: string[]; risks: string[] } {
  const raw = parseJsonObject(text)
  if (!raw) return { pass: false, reasons: ['验收 agent 没有给出 JSON 结论'], risks: [] }
  const pass = raw.pass === true
  const reasons = Array.isArray(raw.reasons) ? raw.reasons.map((item) => String(item)).slice(0, 8) : []
  const risks = Array.isArray(raw.risks) ? raw.risks.map((item) => String(item)).slice(0, 8) : []
  return { pass, reasons: reasons.length > 0 ? reasons : pass ? ['验收通过'] : ['验收驳回（没给理由）'], risks }
}

/** 解析规划结果；解析不出来就退化成「单子任务 = 原任务」，不让规划失败卡死团队。 */
export function parseTeamPlan(text: string, spec: RunSpec): TeamPlan {
  const raw = parseJsonObject(text)
  const fallback: TeamPlan = {
    summary: '（规划不可用，按原任务执行）',
    subtasks: [{ id: '1', title: spec.task.split('\n')[0].slice(0, 60), task: spec.task, verify: [] }],
    acceptance: spec.acceptance ?? [],
    source: 'fallback',
  }
  if (!raw || !Array.isArray(raw.subtasks)) return fallback
  const subtasks: PlannedSubtask[] = []
  for (const [index, item] of raw.subtasks.entries()) {
    if (subtasks.length >= 5) break
    const record = item && typeof item === 'object' ? (item as Record<string, unknown>) : {}
    const task =
      typeof record.task === 'string' && record.task.trim() ? record.task.trim() : typeof item === 'string' ? item.trim() : ''
    if (!task) continue
    const title = typeof record.title === 'string' && record.title.trim() ? record.title.trim() : task.split('\n')[0].slice(0, 40)
    const verify = Array.isArray(record.verify) ? record.verify.map((line) => String(line)).filter(Boolean) : []
    subtasks.push({ id: String(record.id ?? index + 1), title, task, verify })
  }
  if (subtasks.length === 0) return fallback
  return {
    summary: typeof raw.summary === 'string' && raw.summary.trim() ? raw.summary.trim() : '',
    subtasks,
    acceptance: Array.isArray(raw.acceptance) ? raw.acceptance.map((item) => String(item)).slice(0, 10) : fallback.acceptance,
    source: 'planner',
  }
}

/** 简单目录树摘要（给规划 agent 看）。 */
async function describeTree(workspace: string, depth: number, limit: number): Promise<string> {
  const lines: string[] = []
  const walk = async (dir: string, prefix: string, level: number): Promise<void> => {
    if (lines.length >= limit) return
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    const names = entries
      .filter((entry) => !entry.name.startsWith('.') || entry.name === '.mini-harness')
      .filter((entry) => entry.name !== 'node_modules' && entry.name !== '.git')
      .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))
    for (const entry of names) {
      if (lines.length >= limit) return
      lines.push(`${prefix}${entry.name}${entry.isDirectory() ? '/' : ''}`)
      if (entry.isDirectory() && level < depth) await walk(join(dir, entry.name), `${prefix}  `, level + 1)
    }
  }
  await walk(workspace, '', 1)
  return lines.join('\n') || '（空目录）'
}

/** 给规划 agent 的输入：任务 + 验收条件 + 工作区结构。 */
export async function buildPlannerPrompt(spec: RunSpec, workspace: string): Promise<string> {
  const lines: string[] = []
  lines.push('# 任务原文')
  lines.push(spec.task)
  if (spec.acceptance && spec.acceptance.length > 0) {
    lines.push('')
    lines.push('# 已有验收条件')
    for (const item of spec.acceptance) lines.push(`- ${item}`)
  }
  if (spec.verify && spec.verify.length > 0) {
    lines.push('')
    lines.push('# 内核会跑的验收命令（你可以在子任务里指定更细的）')
    for (const item of spec.verify) lines.push(`- ${item.command}`)
  }
  lines.push('')
  lines.push('# 工作区结构（只看前两层）')
  lines.push(await describeTree(workspace, 2, 60))
  lines.push('')
  lines.push('把任务拆成 1-5 个子任务。只输出一行 JSON：')
  lines.push('{"summary":"一句话方案","subtasks":[{"id":"1","title":"短标题","task":"执行者要做的具体事情","verify":["命令"]}],"acceptance":["验收条件"]}')
  return lines.join('\n')
}

/** 用独立上下文跑规划 agent（只读工具）。 */
async function runPlannerAgent(
  config: Config,
  spec: RunSpec,
  workspace: string,
  chat: ConstructorParameters<typeof Agent>[3]['chat'],
  signal?: AbortSignal,
): Promise<TeamPlan> {
  const plannerConfig: Config = {
    ...config,
    workspace,
    system: PLANNER_SYSTEM,
    maxSteps: MAX_PLANNER_STEPS,
    permissionMode: 'read-only',
    yes: false,
    temperature: 0,
  }
  const readTools = createTools(plannerConfig).filter((tool) => tool.risk === 'read' && tool.spec.function.name !== 'task')
  const agent = new Agent(plannerConfig, readTools, undefined, chat ? { chat } : {})
  const prompt = await buildPlannerPrompt(spec, workspace)
  const result = await agent.send(prompt, {}, signal)
  return parseTeamPlan(result.text, spec)
}

/** 构造验收 agent 的输入：任务 + 任务板 + 证据 + 改动摘要。 */
export function buildVerifierPrompt(
  spec: RunSpec,
  executor: TeamExecutorResult,
  changes: { added: string[]; modified: string[]; deleted: string[] },
  diffText: string,
  plan?: TeamPlan,
  board?: TeamBoardEntry[],
): string {
  const lines: string[] = []
  lines.push(`# 任务原文`)
  lines.push(spec.task)
  lines.push('')
  if (plan && plan.subtasks.length > 0) {
    lines.push(`# 任务板（规划 agent 拆的子任务与执行结果）`)
    lines.push(`方案：${plan.summary || '（无）'}`)
    for (const entry of board ?? []) {
      lines.push(
        `- [${entry.status}] ${entry.id}. ${entry.title}${entry.runStatus ? `（Run ${entry.runStatus}${entry.verifyPassed === undefined ? '' : `，门禁${entry.verifyPassed ? '通过' : '未过'}`}）` : ''}`,
      )
    }
    lines.push('')
  }
  lines.push(`# 执行 agent 的自述`)
  lines.push(`状态：${executor.status}；步数：${executor.steps}；自述原因：${executor.reason}`)
  lines.push('')
  lines.push(`# 验收命令的真实结果（这是硬证据，不是执行者的说法）`)
  lines.push(formatEvidence(executor.evidence) || '（没有证据）')
  const acceptance = plan && plan.acceptance.length > 0 ? plan.acceptance : (spec.acceptance ?? [])
  if (acceptance.length > 0) {
    lines.push('')
    lines.push('# 验收条件（需要逐条判断是否真的满足）')
    for (const item of acceptance) lines.push(`- ${item}`)
  }
  lines.push('')
  lines.push('# 改动')
  lines.push(describeChanges(changes) || '（没有改动）')
  if (diffText.trim()) {
    lines.push('')
    lines.push('# 改动内容（截断）')
    lines.push(diffText.trim().slice(0, 6_000))
  }
  lines.push('')
  lines.push('请判断：这些改动是否真的完成了任务？验收命令通过不代表任务做对了（可能只改了表面、漏了子任务、漏了边界、改了不该改的地方）。')
  lines.push('只输出一行 JSON：{"pass": true|false, "reasons": ["..."], "risks": ["..."]}')
  return lines.join('\n')
}

/** 用独立上下文跑验收 agent（只读工具）。 */
async function runVerifierAgent(
  config: Config,
  spec: RunSpec,
  executor: TeamExecutorResult,
  changes: { added: string[]; modified: string[]; deleted: string[] },
  diffText: string,
  chat: ConstructorParameters<typeof Agent>[3]['chat'],
  plan: TeamPlan,
  board: TeamBoardEntry[],
  signal?: AbortSignal,
): Promise<VerifierVerdict> {
  const verifierConfig: Config = {
    ...config,
    system: TEAM_SYSTEM,
    maxSteps: MAX_VERIFIER_STEPS,
    permissionMode: 'read-only',
    yes: false,
    temperature: 0,
  }
  const readTools = createTools(verifierConfig).filter((tool) => tool.risk === 'read' && tool.spec.function.name !== 'task')
  const agent = new Agent(verifierConfig, readTools, undefined, chat ? { chat } : {})
  let result = await agent.send(buildVerifierPrompt(spec, executor, changes, diffText, plan, board), {}, signal)
  let totalSteps = result.steps
  let verdict = parseVerifierVerdict(result.text)
  // 模型偶尔会回一段话而不是 JSON：给一次明确的格式纠正机会，再不行才按驳回处理
  if (verdict.reasons[0] === '验收 agent 没有给出 JSON 结论') {
    const retry = await agent.send('你上一条回复不是合法 JSON。请只输出一行 JSON：{"pass": true|false, "reasons": ["..."], "risks": ["..."]}', {}, signal)
    totalSteps += retry.steps
    const retryVerdict = parseVerifierVerdict(retry.text)
    if (retryVerdict.reasons[0] !== '验收 agent 没有给出 JSON 结论') {
      verdict = retryVerdict
      result = retry
    }
  }
  return {
    ...verdict,
    raw: result.text.slice(0, 4_000),
    steps: totalSteps,
    promptTokens: agent.totals.prompt,
    completionTokens: agent.totals.completion,
  }
}

/** 跑一次团队：规划（可选）→ 逐子任务执行 → 独立验收 →（驳回则带反馈重做）→ 团队报告。 */
export async function runTeam(options: TeamOptions): Promise<TeamReport> {
  const started = Date.now()
  const workspace = resolve(options.spec.workspace)
  const rounds = Math.max(1, Math.floor(options.rounds ?? 2))
  const cleanVerify = options.cleanVerify ?? true
  const wantPlan = options.plan === true
  const teamId = newTeamId()
  const reportDir = options.reportDir ?? join(workspace, '.mini-harness', 'team', teamId)
  // 先把 spec.json 落盘：任务在规划/基线阶段被中止时，也能凭它续跑
  await mkdir(reportDir, { recursive: true })
  await writeFile(join(reportDir, 'spec.json'), `${JSON.stringify(options.spec, null, 2)}\n`, 'utf8')
  const roundsReport: TeamRound[] = []
  const baseline: BaselineSnapshot = await captureBaseline(workspace)
  let status: 'passed' | 'failed' = 'failed'
  let reason = ''

  // ---------- 规划 ----------
  let plan: TeamPlan = {
    summary: '',
    subtasks: [{ id: '1', title: options.spec.task.split('\n')[0].slice(0, 60), task: options.spec.task, verify: [] }],
    acceptance: options.spec.acceptance ?? [],
    source: 'fallback',
  }
  if (wantPlan) {
    options.onPhase?.('规划 agent 拆任务')
    const plannerChat = options.chat?.planner ?? (options.chat ? undefined : chatStream)
    if (plannerChat) {
      try {
        plan = await runPlannerAgent(
          { ...options.config, ...options.plannerConfig },
          options.spec,
          workspace,
          plannerChat,
          options.signal,
        )
      } catch (error) {
        options.onPhase?.(`规划失败，按原任务执行：${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }
  const board: TeamBoardEntry[] = plan.subtasks.map((subtask) => ({
    id: subtask.id,
    title: subtask.title,
    task: subtask.task,
    status: 'pending',
  }))
  options.onPhase?.(
    plan.source === 'planner'
      ? `规划完成：${plan.subtasks.length} 个子任务（${plan.summary || '无摘要'}）`
      : `按单任务执行（${plan.subtasks.length} 项）`,
  )

  const persistBoard = async (): Promise<void> => {
    await mkdir(reportDir, { recursive: true })
    await writeFile(join(reportDir, 'plan.json'), `${JSON.stringify(plan, null, 2)}\n`, 'utf8')
    await writeFile(join(reportDir, 'board.json'), `${JSON.stringify(board, null, 2)}\n`, 'utf8')
    // spec.json 让「续跑」和「导出」不用再问用户要任务/验收命令
    await writeFile(join(reportDir, 'spec.json'), `${JSON.stringify(options.spec, null, 2)}\n`, 'utf8')
  }
  await persistBoard()

  let feedback = ''

  for (let round = 1; round <= rounds; round += 1) {
    const roundStart = Date.now()
    const evidence: Evidence[] = []
    let steps = 0
    let repairRounds = 0
    let runId = ''
    let allPassed = true
    let lastReason = ''
    const repair = round > 1
    const subtasks = repair ? [{ id: 'repair', title: '按验收反馈修复', task: options.spec.task, verify: [] as string[] }] : plan.subtasks

    for (const [index, subtask] of subtasks.entries()) {
      if (options.signal?.aborted) break
      const entry = repair ? undefined : board.find((item) => item.id === subtask.id)
      options.onPhase?.(
        repair
          ? `第 ${round} 轮：执行 agent 修复（反馈 ${feedback.split('\n').filter(Boolean).length} 条）`
          : `第 ${round} 轮：执行子任务 ${index + 1}/${subtasks.length}「${subtask.title}」`,
      )
      const taskText = [
        options.spec.task,
        plan.subtasks.length > 1 ? `\n## 当前子任务（${subtask.id}/${plan.subtasks.length}）\n${subtask.task}` : '',
        plan.acceptance.length > 0 ? `\n## 验收条件\n${plan.acceptance.map((item) => `- ${item}`).join('\n')}` : '',
        feedback ? `\n## 上一轮验收反馈（必须修掉）\n${feedback}` : '',
      ]
        .filter(Boolean)
        .join('\n')
      // 子任务门禁：有自己验收命令就跑自己的；多子任务时中间的子任务先不跑全局验收（全局验收由最后一个子任务和验收环节负责）
      const isLast = index === subtasks.length - 1
      const ownVerify = subtask.verify.map((command, verifyIndex) => ({ id: `S${verifyIndex + 1}`, command, level: 'L1' as const }))
      const deferred = { id: 'S0', command: 'node -e "console.log(\'deferred: 最终验收在全部子任务之后统一跑\')"', level: 'L1' as const }
      const subtaskVerify =
        ownVerify.length > 0
          ? isLast
            ? [...ownVerify, ...options.spec.verify]
            : ownVerify
          : isLast
            ? options.spec.verify
            : [deferred]
      const subtaskSpec: RunSpec = {
        ...options.spec,
        id: `${options.spec.id}-r${round}${repair ? '' : `-s${index + 1}`}`,
        task: taskText,
        verify: subtaskVerify,
      }
      let result
      try {
        result = await executeRun({
          config: { ...options.config, workspace },
          spec: subtaskSpec,
          tools: createTools({ ...options.config, workspace }),
          hooks: options.hooks,
          chat: options.chat?.executor,
          browserRun: options.browserRun,
          sandbox: options.sandbox,
          signal: options.signal,
        })
      } catch (error) {
        allPassed = false
        lastReason = `执行失败：${error instanceof Error ? error.message : String(error)}`
        if (entry) {
          entry.status = 'failed'
          entry.reason = lastReason
        }
        continue
      }
      runId = result.runId
      steps += result.metrics.steps
      repairRounds += result.metrics.repairRounds
      evidence.push(...result.evidence)
      const passed = result.status === 'passed'
      if (!passed) {
        allPassed = false
        lastReason = result.reason
      }
      if (entry) {
        entry.status = passed ? 'passed' : 'failed'
        entry.runId = result.runId
        entry.runStatus = result.status
        entry.steps = result.metrics.steps
        entry.reason = result.reason
        entry.verifyPassed = result.evidence.filter((item) => item.kind === 'verify').every((item) => item.status === 'pass')
      }
      await persistBoard()
      if (!passed && !repair) break
    }
    if (options.signal?.aborted) {
      status = 'failed'
      reason = '被取消'
      break
    }
    const executor: TeamExecutorResult = {
      runId,
      status: allPassed ? 'passed' : 'failed',
      reason: allPassed ? '所有子任务通过' : lastReason,
      steps,
      repairRounds,
      wallMs: Date.now() - roundStart,
      evidence,
    }
    options.onPhase?.(`第 ${round} 轮：验收 agent 复核${cleanVerify ? '（干净副本）' : ''}`)

    const changes = await diffBaseline(baseline, workspace)
    const diffText = await buildDiffText(workspace, baseline, changes)

    // 1) 硬门禁：在干净副本上重跑验收命令（最终状态，不分子任务）
    const verifyWorkspace = cleanVerify ? join(reportDir, `verify-r${round}`) : workspace
    if (cleanVerify) await copyWorkspace(workspace, verifyWorkspace, { skip: [], linkNodeModules: true })
    const verifySandbox = options.verifySandboxFactory ? await options.verifySandboxFactory(verifyWorkspace) : undefined
    let verifyPassed = false
    let verifyReason = ''
    let verifyEvidence: Evidence[] = []
    try {
      const verification = await verifyOnly({
        spec: { ...options.spec, id: `${options.spec.id}-verify-r${round}`, workspace: verifyWorkspace },
        sandbox: verifySandbox,
        signal: options.signal,
      })
      verifyPassed = verification.result.status === 'passed'
      verifyReason = verification.result.reason
      verifyEvidence = verification.evidence
    } catch (error) {
      verifyReason = `验收命令执行失败：${error instanceof Error ? error.message : String(error)}`
    } finally {
      await verifySandbox?.dispose().catch(() => undefined)
    }

    // 2) 验收 agent：独立上下文，看任务板 + 证据 + 改动，判断是否真的对题
    let modelPass: boolean | null = null
    let reasons: string[] = []
    let risks: string[] = []
    let modelSteps = 0
    const wantReview = options.review ?? options.config.provider !== 'mock'
    const verifierChat = options.chat?.verifier ?? (options.chat || !wantReview ? undefined : chatStream)
    if (verifierChat) {
      try {
        const verdict = await runVerifierAgent(
          { ...options.config, ...options.verifierConfig, workspace: verifyWorkspace },
          options.spec,
          executor,
          changes,
          diffText,
          verifierChat,
          plan,
          board,
          options.signal,
        )
        modelPass = verdict.pass
        reasons = verdict.reasons
        risks = verdict.risks
        modelSteps = verdict.steps
      } catch (error) {
        modelPass = false
        reasons = [`验收 agent 调用失败：${error instanceof Error ? error.message : String(error)}`]
      }
    }

    const verdict: 'pass' | 'reject' = verifyPassed && modelPass !== false ? 'pass' : 'reject'
    const roundReasons: string[] = []
    if (!verifyPassed) roundReasons.push(`硬门禁未过：${verifyReason}`)
    if (modelPass === false) roundReasons.push(...(reasons.length > 0 ? reasons : ['验收 agent 驳回']))

    const teamRound: TeamRound = {
      round,
      executor,
      verifier: {
        verifyPassed,
        verifyReason,
        verifyEvidence,
        modelPass,
        reasons,
        risks,
        modelSteps,
        workspace: verifyWorkspace,
        changes: changes.all,
      },
      verdict,
      reasons: roundReasons,
    }
    roundsReport.push(teamRound)
    options.onRound?.(teamRound)

    if (verdict === 'pass') {
      status = 'passed'
      reason = `第 ${round} 轮通过：硬门禁 ${verifyPassed ? '通过' : '未过'}${modelPass === null ? '（未配置验收模型，只看硬门禁）' : '，验收 agent 认可'}`
      break
    }
    feedback = roundReasons.join('\n')
    if (round < rounds) options.onPhase?.(`第 ${round} 轮被驳回，带反馈重做`)
  }

  if (status !== 'passed') {
    const last = roundsReport[roundsReport.length - 1]
    reason = last ? `验收未通过：${last.reasons.join('；').slice(0, 300)}` : '没有执行任何轮次'
  }

  await persistBoard()
  const reportJson = join(reportDir, 'report.json')
  const reportMd = join(reportDir, 'report.md')
  const report: TeamReport = {
    version: 1,
    task: options.spec.task,
    specId: options.spec.id,
    status,
    reason,
    plan,
    board,
    rounds: roundsReport,
    wallMs: Date.now() - started,
    executorSteps: roundsReport.reduce((sum, item) => sum + item.executor.steps, 0),
    verifierSteps: roundsReport.reduce((sum, item) => sum + item.verifier.modelSteps, 0),
    reportDir,
    planJson: join(reportDir, 'plan.json'),
    boardJson: join(reportDir, 'board.json'),
    reportJson,
    reportMd,
  }
  await writeFile(reportJson, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
  await writeFile(reportMd, formatTeamReport(report), 'utf8')
  return report
}

/** 生成给验收 agent 看的改动摘要（基线只有指纹，所以展示改动后的内容）。 */
async function buildDiffText(workspace: string, baseline: BaselineSnapshot, changes: { all: string[] }): Promise<string> {
  const parts: string[] = []
  const byPath = new Map(baseline.files.map((item) => [item.path, item]))
  for (const path of changes.all.slice(0, 20)) {
    const before = byPath.get(path)
    let afterText = ''
    try {
      afterText = await readFile(join(workspace, path), 'utf8')
    } catch {
      if (before) parts.push(`## ${path}（已删除）`)
      continue
    }
    if (afterText.length > 6_000) afterText = `${afterText.slice(0, 6_000)}\n…（截断）`
    parts.push(`## ${path}${before ? '（修改）' : '（新增）'}\n` + afterText)
  }
  return parts.join('\n\n')
}

/** 团队报告压成 markdown。 */
export function formatTeamReport(report: TeamReport): string {
  const lines: string[] = []
  lines.push(`# 团队报告：${report.status === 'passed' ? '通过' : '未通过'}`)
  lines.push('')
  lines.push(`- 任务：${report.task.split('\n')[0].slice(0, 120)}`)
  lines.push(`- 结果：${report.reason}`)
  lines.push(
    `- 轮次：${report.rounds.length} · 子任务：${report.plan.subtasks.length} · 执行步数：${report.executorSteps} · 验收步数：${report.verifierSteps} · 总耗时：${(report.wallMs / 1000).toFixed(1)}s`,
  )
  if (report.plan.summary) lines.push(`- 方案：${report.plan.summary}`)
  if (report.board.length > 0) {
    lines.push('')
    lines.push('## 任务板')
    lines.push('| 子任务 | 状态 | Run | 步数 |')
    lines.push('|---|---|---|---|')
    for (const entry of report.board) {
      lines.push(`| ${entry.id}. ${entry.title} | ${entry.status} | ${entry.runStatus ?? '-'} | ${entry.steps ?? '-'} |`)
    }
  }
  lines.push('')
  lines.push('| 轮次 | 执行状态 | 执行步数 | 硬门禁 | 验收 agent | 判定 |')
  lines.push('|---|---|---|---|---|---|')
  for (const round of report.rounds) {
    const model = round.verifier.modelPass === null ? '未配置' : round.verifier.modelPass ? '通过' : '驳回'
    lines.push(
      `| ${round.round} | ${round.executor.status} | ${round.executor.steps} | ${round.verifier.verifyPassed ? '通过' : '未过'} | ${model} | ${round.verdict === 'pass' ? '通过' : '驳回'} |`,
    )
  }
  const rejected = report.rounds.filter((round) => round.verdict === 'reject')
  if (rejected.length > 0) {
    lines.push('')
    lines.push('## 驳回原因')
    for (const round of rejected) {
      lines.push(`### 第 ${round.round} 轮`)
      for (const reason of round.reasons) lines.push(`- ${reason}`)
    }
  }
  return `${lines.join('\n')}\n`
}
