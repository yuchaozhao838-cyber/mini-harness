// Run 状态机：把「模型 → 工具 → 验证 → 修复」串成可观测、可恢复的闭环。
//
// 设计稿第一阶段的三条验收标准，在这里落地：
//   1) 同一任务可重复执行   —— RunSpec 冻结任务、验收条件、预算、模型与权限；
//   2) 失败可恢复           —— 检查点 + 断点续跑（--resume）；
//   3) 完成状态必须有验证证据 —— 模型说完成不算，验证器通过才算（完成门禁）。
//
// 关键原则：验证器在 agent 之外跑，证据先落盘再决定下一步；模型永远看不到「未经验证的通过」。
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join, relative } from 'node:path'
import type { Config } from './config.ts'
import { Agent } from './agent.ts'
import type { TurnEvents } from './agent.ts'
import { CheckpointStore } from './checkpoint.ts'
import type { CheckpointState } from './checkpoint.ts'
import { ProgressTracker, stallGuidance } from './progress.ts'
import { RunStore, formatEvidence } from './run.ts'
import type { Evidence, RunChanges, RunEvent, RunPhase, RunResult, RunSpec, VerifyCommand } from './run.ts'
import { classifyAgainstBaseline, describeGate, gateVerdict, l0SyntaxCheck, runVerifyCommands } from './verify.ts'
import type { Tool } from './tools.ts'
import { execCommand } from './verify.ts'
import { captureBaseline, describeChanges, diffBaseline, matchScope } from './baseline.ts'
import type { BaselineSnapshot } from './baseline.ts'
import { repoMapCached, repoMapText } from './repomap.ts'
import { getTemplate, scaffold, scaffoldedFiles } from './template.ts'
import { blockedSources, LICENSE_POLICY_VERSION } from './source.ts'
import { buildComplianceArtifacts, describeCompliance } from './notice.ts'
import type { SandboxProvider } from './sandbox-provider.ts'
import { formatAuditLine, pushWorkspace } from './sandbox-provider.ts'

export interface RunHooks {
  onPhase?: (phase: RunPhase) => void
  onEvent?: (event: RunEvent) => void
  onText?: (chunk: string) => void
  onToolStart?: TurnEvents['onToolStart']
  onToolEnd?: TurnEvents['onToolEnd']
  onStep?: (step: number) => void
  confirm?: TurnEvents['confirm']
  onCompact?: TurnEvents['onCompact']
  onRetry?: TurnEvents['onRetry']
  onVerifyStart?: (command: VerifyCommand) => void
  onVerifyEnd?: (command: VerifyCommand, evidence: Evidence) => void
  /** 每轮验证结束（含未通过）时回调，UI 用来刷新证据面板。 */
  onEvidence?: (evidence: Evidence[], gate: ReturnType<typeof gateVerdict>) => void
  onCheckpoint?: (state: CheckpointState) => void
  /** 无进展告警。 */
  onStall?: (reasons: string[], attempt: number) => void
}

export interface RunOptions {
  config: Config
  spec: RunSpec
  tools: Tool[]
  hooks?: RunHooks
  signal?: AbortSignal
  /** 注入模型调用（测试用）。 */
  chat?: ConstructorParameters<typeof Agent>[3]['chat']
  /** 从某个检查点续跑。 */
  resumeFrom?: string
  /** 注入浏览器检查执行器（测试用，默认真开浏览器）。 */
  browserRun?: (check: NonNullable<VerifyCommand['browser']>, workspace: string) => Promise<BrowserObservation>
  /** 沙箱执行后端（本地/云端）。给了就把验收命令放到这个沙箱里跑，并记录审计。 */
  sandbox?: SandboxProvider
}

/** 把 RunSpec 编译成给模型的任务说明（上下文编译器的第一版）。 */
export interface PromptExtras {
  /** 0→1 模板信息（已落地的骨架）。 */
  template?: { name: string; files: string[] }
  /** 仓库地图（压缩后的文本）。 */
  repoMap?: string
  /** 基线里本来就失败的验证命令。 */
  baselineFailures?: { commandId: string; command: string; exitCode: number | null }[]
}

export function buildTaskPrompt(spec: RunSpec, extras: PromptExtras = {}): string {
  const lines: string[] = []
  lines.push(`# 任务\n${spec.task}`)
  lines.push(`\n# 工作区\n${spec.workspace}（只在这个目录里改文件，不要去外面翻）`)
  lines.push(`\n# 任务类型\n${spec.kind === 'new-app' ? '从零生成新应用（0→1）' : '存量仓库修改（避免回归）'}`)
  if (spec.acceptance.length > 0) {
    lines.push('\n# 验收条件（全部满足才算完成）')
    for (const item of spec.acceptance) lines.push(`- [${item.id}] ${item.text}${item.level ? `（验证层级 ${item.level}）` : ''}`)
  }
  if (extras.template) {
    lines.push(`\n# 起始模板\n已按模板 \`${extras.template.name}\` 生成骨架，在它上面改，不要推倒重来：`)
    for (const file of extras.template.files) lines.push(`- ${file}`)
  }
  if (extras.baselineFailures && extras.baselineFailures.length > 0) {
    lines.push('\n# 基线状态（改之前就已经失败，别当成你的锅）')
    for (const item of extras.baselineFailures) lines.push(`- [${item.commandId}] \`${item.command}\` 退出码 ${item.exitCode ?? 'n/a'}`)
  }
  if (extras.repoMap) {
    lines.push(`\n# 仓库地图（自动生成，不是全部代码）\n${extras.repoMap}`)
  }
  if (spec.scope && spec.scope.length > 0) {
    lines.push(`\n# 改动范围（只允许改这些路径，超出算失败）\n${spec.scope.map((item) => `- ${item}`).join('\n')}`)
  }
  if (spec.verify.length > 0) {
    lines.push('\n# 系统会独立执行的验证命令（你无法绕过）')
    for (const command of spec.verify) {
      lines.push(`- [${command.level}] \`${command.command}\`${command.proves ? ` —— ${command.proves}` : ''}${command.optional ? '（可选）' : ''}`)
    }
  }
  lines.push(
    [
      '\n# 工作方式',
      '- 先读代码/需求，再动手；改动尽量小，一次只解决一个问题。',
      '- 改完自己跑一遍相关命令确认，但**最终是否完成由系统验证器判定**，你不需要也不能自己宣布完成。',
      '- 如果验证失败，你会收到具体的命令、退出码和错误输出，按证据修，不要重复同样的改法。',
      `- 预算：最多 ${spec.budget.maxSteps} 步、${spec.budget.maxRepairRounds} 轮修复。`,
    ].join('\n'),
  )
  if (spec.notes) lines.push(`\n# 补充说明\n${spec.notes}`)
  return lines.join('\n')
}

/** 当前工作区改动过的文件（相对路径）。不是 git 仓库时返回空数组。 */
export async function collectChangedFiles(workspace: string): Promise<string[]> {
  const result = await execCommand('git status --porcelain', { cwd: workspace, timeoutMs: 15_000 })
  if (result.exitCode !== 0) return []
  const files: string[] = []
  for (const line of result.output.split('\n')) {
    const trimmed = line.trimEnd()
    if (!trimmed) continue
    let path = trimmed.slice(3).trim()
    if (path.includes(' -> ')) path = path.split(' -> ').pop() ?? path
    path = path.replace(/^"|"$/g, '').replace(/\\/g, '/')
    if (!path || path.startsWith('.mini-harness/')) continue
    files.push(path)
  }
  return files
}

/** 当前改动的指纹（用于识别「改了又撤」）。 */
export async function diffHashOf(workspace: string): Promise<string | undefined> {
  const result = await execCommand('git diff HEAD', { cwd: workspace, timeoutMs: 20_000 })
  if (result.exitCode !== 0 || !result.output.trim()) return undefined
  const { createHash } = await import('node:crypto')
  return createHash('sha1').update(result.output).digest('hex').slice(0, 12)
}

/** 从项目里猜验收命令（--task 模式没写 verify 时用）。 */
export async function suggestVerifyCommands(workspace: string): Promise<VerifyCommand[]> {
  const commands: VerifyCommand[] = []
  const pkgPath = join(workspace, 'package.json')
  if (existsSync(pkgPath)) {
    try {
      let text = await readFile(pkgPath, 'utf8')
      if (text.charCodeAt(0) === 0xfeff) text = text.slice(1) // Windows 上常带 BOM
      const pkg = JSON.parse(text) as { scripts?: Record<string, string> }
      const scripts = pkg.scripts ?? {}
      if (scripts.test) commands.push({ id: 'V1', command: 'npm test', level: 'L1', proves: '项目自带的测试通过' })
      if (scripts.lint) commands.push({ id: 'V2', command: 'npm run lint', level: 'L1', optional: true, proves: '代码风格没有退化' })
      if (scripts.build) commands.push({ id: 'V3', command: 'npm run build', level: 'L2', proves: '项目能构建' })
    } catch {
      /* package.json 坏了就不猜 */
    }
  }
  if (commands.length === 0) {
    const pyproject = join(workspace, 'pyproject.toml')
    const pytestIni = join(workspace, 'pytest.ini')
    if (existsSync(pyproject) || existsSync(pytestIni)) {
      commands.push({ id: 'V1', command: 'python -m pytest -q', level: 'L1', proves: '测试通过' })
    }
  }
  return commands
}

function emptyResult(spec: RunSpec, status: RunResult['status'], reason: string): RunResult {
  const now = new Date().toISOString()
  return {
    runId: spec.id,
    status,
    phase: 'done',
    startedAt: now,
    endedAt: now,
    reason,
    metrics: { steps: 0, repairRounds: 0, stalls: 0, promptTokens: 0, completionTokens: 0, wallMs: 0 },
    acceptance: spec.acceptance.map((item) => ({ id: item.id, text: item.text, met: false, evidenceIds: [] })),
    evidence: [],
    artifacts: [],
    checkpoints: [],
  }
}

/** 执行一个 Run：基线 → 实现 → 验证 → 修复，直到通过 / 用尽预算 / 无进展暂停。 */
export async function executeRun(options: RunOptions): Promise<RunResult> {
  const { config, spec, tools, hooks = {}, signal } = options
  const startedAt = new Date().toISOString()
  const startedMs = Date.now()
  const workspace = spec.workspace
  const store = new RunStore(workspace, spec.id)
  const checkpoints = new CheckpointStore(store)
  const progress = new ProgressTracker()

  if (spec.verify.length === 0) {
    const result = emptyResult(spec, 'failed', 'RunSpec 没有配置验收命令（verify），无法判定完成。用 --verify 或写在 spec 的 verify 里。')
    await store.init(spec)
    await store.saveResult(result)
    await store.append('run_end', { status: result.status, reason: result.reason })
    return result
  }

  await store.init(spec)
  const emit = async (type: string, data?: unknown): Promise<void> => {
    const event = await store.append(type, data)
    hooks.onEvent?.(event)
  }
  const phase = async (next: RunPhase): Promise<void> => {
    hooks.onPhase?.(next)
    await emit('phase', { phase: next })
  }

  await emit('run_start', { task: spec.task, kind: spec.kind, template: spec.template, budget: spec.budget })

  // ---------- 0. 0→1：先把模板骨架落下来（只写文件，不装依赖、不联网） ----------
  const scaffolded: string[] = []
  if (spec.kind === 'new-app' && spec.template) {
    if (!getTemplate(spec.template)) {
      const reason = `没有这个模板：${spec.template}`
      const result = emptyResult(spec, 'failed', reason)
      await store.saveResult(result)
      await emit('run_end', { status: result.status, reason })
      return result
    }
    // 模板文件已经占多数 → 补齐缺失；一个都没有 → 新项目铺开；零散几个 → 不覆盖别人的项目
    const present = scaffoldedFiles(workspace, spec.template)
    const total = getTemplate(spec.template)?.files.length ?? 1
    const mode = present.length === 0 ? 'new' : present.length * 2 >= total ? 'merge' : undefined
    if (!mode) {
      const reason = `0→1 模板无法落地：工作区里已经有一个别的项目（${present.join(', ')}），模板不会覆盖它。要改现有项目请用 repo-change，不要用 --template`
      const result = emptyResult(spec, 'failed', reason)
      await store.saveResult(result)
      await emit('error', { message: reason })
      await emit('run_end', { status: result.status, reason })
      return result
    }
    try {
      const made = await scaffold(workspace, spec.template, { mode })
      scaffolded.push(...made.created)
      await emit('scaffold', { template: spec.template, created: made.created, skipped: made.skipped, mode })
    } catch (error) {
      // 工作区里已经有一个不像模板的项目：0→1 不能覆盖别人的东西，直接失败说清楚
      const reason = `0→1 模板无法落地：${error instanceof Error ? error.message : String(error)}`
      const result = emptyResult(spec, 'failed', reason)
      await store.saveResult(result)
      await emit('error', { message: reason })
      await emit('run_end', { status: result.status, reason })
      return result
    }
  }

  const agent = new Agent(config, tools, undefined, options.chat ? { chat: options.chat } : {})
  const totalsBefore = { ...agent.totals }
  const artifacts: RunResult['artifacts'] = []
  const checkpointIds: string[] = []
  let totalSteps = 0
  let repairRounds = 0
  let stalls = 0
  let evidenceAll: Evidence[] = []
  let lastChanges: RunChanges | undefined

  // 非 git 工作区里也要知道改过哪些文件：从写工具的路径参数里记一份
  const trackedWrites = new Set<string>()
  const turnEvents: TurnEvents = {
    onText: hooks.onText,
    onToolStart: hooks.onToolStart,
    onToolEnd: (name, ok, output, id) => {
      hooks.onToolEnd?.(name, ok, output, id)
      void emit('tool_end', { name, ok: ok ? true : false, id })
    },
    onStep: hooks.onStep,
    confirm: hooks.confirm,
    onCompact: hooks.onCompact,
    onRetry: hooks.onRetry,
    onBeforeMutate: (name, args) => {
      const tool = tools.find((item) => item.spec.function.name === name)
      const abs = tool?.pathOf?.(args)
      if (!abs) return
      const rel = relative(workspace, abs).replace(/\\/g, '/')
      if (rel && !rel.startsWith('..') && !rel.startsWith('.mini-harness/')) trackedWrites.add(rel)
    },
  }

  /** 改动过的文件 = git 看到的 + 这次执行里写过的（非 git 工作区兜底）。 */
  const changedFilesNow = async (): Promise<string[]> => {
    const fromGit = await collectChangedFiles(workspace)
    return [...new Set([...fromGit, ...trackedWrites])]
  }

  // ---------- 1. 从检查点续跑（先恢复文件，再建立基线） ----------
  let resumeNote = ''
  if (options.resumeFrom) {
    const restored = await checkpoints.restore(options.resumeFrom)
    if (restored.state) {
      checkpointIds.push(options.resumeFrom)
      resumeNote = [
        `# 续跑说明\n你在之前的执行中暂停了，现在从检查点 ${options.resumeFrom} 继续。`,
        `上次做到：${restored.state.recoverySummary || restored.state.reason}`,
        `已恢复 ${restored.restored.length} 个文件，当时已通过的验证：${restored.state.verified.join(', ') || '无'}`,
      ].join('\n')
      await emit('resume', { checkpoint: options.resumeFrom, restored: restored.restored.length })
    }
  }

  // ---------- 2. 基线：验证状态 + 文件指纹，用来区分「原有失败」与「本次回归」 ----------
  await phase('baseline')
  const sandbox = options.sandbox
  /** 验收命令的执行入口：有沙箱后端就走它（远程沙箱先同步工作区）。 */
  const verifyIn = async (): Promise<Evidence[]> => {
    if (!sandbox) {
      return runVerifyCommands(spec, {
        workspace,
        sandbox: spec.permissions.sandbox,
        signal,
        onStart: hooks.onVerifyStart,
        onEnd: hooks.onVerifyEnd,
        browserRun: options.browserRun,
      })
    }
    await pushWorkspace(sandbox, workspace).catch(() => undefined)
    return runVerifyCommands(spec, {
      workspace,
      sandbox: spec.permissions.sandbox,
      signal,
      onStart: hooks.onVerifyStart,
      onEnd: hooks.onVerifyEnd,
      browserRun: options.browserRun,
      exec: (command, execOptions) =>
        sandbox.exec(command, {
          cwd: execOptions.cwd === workspace ? '.' : execOptions.cwd,
          timeoutMs: execOptions.timeoutMs,
          signal: execOptions.signal,
          mode: execOptions.sandbox,
        }),
    })
  }
  const baseline = await verifyIn()
  // 第三方来源：落盘 + 许可证阻断证据（BLOCK 直接挡门禁）
  const sourceEvidence: Evidence[] = []
  if (spec.sources && spec.sources.length > 0) {
    await store.saveArtifact('file', 'sources.json', `${JSON.stringify(spec.sources, null, 2)}\n`)
    const blocked = blockedSources(spec.sources)
    // 合规产物：NOTICE（人看）+ SBOM（机器读），跟 Run 的其它证据一起落盘
    const compliance = buildComplianceArtifacts(spec.sources, { project: spec.workspace.split(/[\\/]/).pop(), generatedAt: new Date().toISOString() })
    artifacts.push(await store.saveArtifact('report', 'NOTICE', compliance.noticeText))
    artifacts.push(await store.saveArtifact('report', 'sbom.cdx.json', compliance.sbomText))
    await emit('sources', {
      count: spec.sources.length,
      blocked: blocked.map((source) => source.repo),
      items: spec.sources.map((source) => ({ repo: source.repo, commit: source.commit, license: source.license, verdict: source.licenseVerdict })),
    })
    for (const source of spec.sources) {
      if (source.licenseVerdict === 'allow') continue
      const blocked = source.licenseVerdict === 'block'
      sourceEvidence.push({
        commandId: `license:${source.repo}`,
        command: `license ${source.repo}`,
        level: 'L2',
        verdict: blocked ? 'fail' : 'skip',
        exitCode: blocked ? 1 : null,
        durationMs: 0,
        outputTail: `${source.repo} 的许可证是 ${source.license ?? '未知'}，策略 v${source.policyVersion ?? LICENSE_POLICY_VERSION}（命中 ${source.rule ?? 'unknown'}）：${
          blocked ? '在禁止名单里，AGPL/GPL/SSPL/BUSL 这类不能随产品分发' : '需要人工确认（弱 copyleft 或无法自动识别）'
        }`,
        proves: '引入的第三方许可证合规',
        at: new Date().toISOString(),
      })
    }
    // 有 BLOCK 的许可证就没必要继续：先失败并说清楚，别让模型白改
    if (blocked.length > 0) {
      const reason = `引入的第三方许可证被禁止：${blocked.map((source) => `${source.repo}（${source.license ?? '未知'}）`).join('、')}，不能随产品分发`
      const result = emptyResult(spec, 'failed', reason)
      result.evidence = sourceEvidence
      await store.saveResult(result)
      await emit('error', { message: reason })
      await emit('run_end', { status: result.status, reason })
      return result
    }
  }

  const baselineFiles: BaselineSnapshot = await captureBaseline(workspace)
  await emit('baseline', {
    evidence: baseline.map((item) => ({ id: item.commandId, verdict: item.verdict })),
    files: baselineFiles.files.length,
    gitHead: baselineFiles.gitHead,
  })
  const baselineArtifact = await store.saveArtifact(
    'report',
    'baseline.json',
    `${JSON.stringify({ ...baselineFiles, verify: baseline }, null, 2)}\n`,
  )
  artifacts.push(baselineArtifact)

  // ---------- 3. 上下文编译：仓库地图 + 已有失败 + 改动范围 ----------
  let repoMap = ''
  if (spec.kind === 'repo-change') {
    try {
      repoMap = repoMapText(await repoMapCached(workspace, { maxAgeMs: 0 }))
    } catch {
      /* 地图构建失败不该阻断任务 */
    }
  }
  const baselineFailures = baseline
    .filter((item) => item.verdict === 'fail' || item.verdict === 'error')
    .map((item) => ({ commandId: item.commandId, command: item.command, exitCode: item.exitCode }))
  let prompt = buildTaskPrompt(spec, {
    repoMap: repoMap || undefined,
    baselineFailures,
    template: spec.kind === 'new-app' && spec.template ? { name: spec.template, files: scaffolded.length > 0 ? scaffolded : (getTemplate(spec.template)?.files.map((file) => file.path) ?? []) } : undefined,
  })
  if (resumeNote) prompt = `${resumeNote}\n\n${prompt}`

  // ---------- 3. 实现 + 验证 + 修复 ----------
  let lastReason = ''
  while (true) {
    if (signal?.aborted) {
      lastReason = '任务被中断'
      break
    }
    if (totalSteps >= spec.budget.maxSteps) {
      lastReason = `已达步数预算（${spec.budget.maxSteps} 步）`
      break
    }
    if (spec.budget.maxWallMs > 0 && Date.now() - startedMs > spec.budget.maxWallMs) {
      lastReason = '已达时间预算'
      break
    }

    await phase(repairRounds === 0 ? 'implement' : 'repair')
    await emit('turn_start', { round: repairRounds, promptChars: prompt.length })

    let turn
    try {
      turn = await agent.send(prompt, turnEvents, signal)
    } catch (error) {
      lastReason = `模型调用失败：${error instanceof Error ? error.message : String(error)}`
      await emit('error', { message: lastReason })
      break
    }
    totalSteps += turn.steps
    await emit('turn_end', { steps: turn.steps, text: turn.text.slice(0, 2_000) })

    if (turn.aborted) {
      lastReason = '任务被中断'
      break
    }

    // ---------- 4. 独立验证（模型看不见这一步的判定逻辑） ----------
    await phase('verify')
    const changed = await changedFilesNow()
    const l0 = await l0SyntaxCheck(workspace, changed, { signal })
    const verified = await runVerifyCommands(spec, {
      workspace,
      sandbox: spec.permissions.sandbox,
      signal,
      onStart: hooks.onVerifyStart,
      onEnd: hooks.onVerifyEnd,
      browserRun: options.browserRun,
    })
    const changes = await diffBaseline(baselineFiles, workspace)
    const scoped = matchScope(changes.all, spec.scope ?? [])
    const outsideEvidence: Evidence[] =
      scoped.outside.length > 0
        ? [
            {
              commandId: 'scope',
              command: '改动范围检查',
              level: 'L1',
              verdict: 'fail',
              exitCode: 1,
              durationMs: 0,
              outputTail: `超出允许范围（${spec.scope?.join(', ')}）的改动：${scoped.outside.join(', ')}`,
              proves: '只改了允许范围内的文件',
              at: new Date().toISOString(),
            },
          ]
        : []
    lastChanges = { added: changes.added, modified: changes.modified, deleted: changes.deleted, outside: scoped.outside }
    evidenceAll = [...l0, ...classifyAgainstBaseline(verified, baseline), ...outsideEvidence, ...sourceEvidence]
    const gate = gateVerdict(spec, evidenceAll)
    await emit('verify', {
      passed: gate.passed,
      blocking: gate.blocking.map((item) => item.commandId),
      regressions: gate.regressions.map((item) => item.commandId),
      byLevel: gate.byLevel,
      changes: { added: changes.added.length, modified: changes.modified.length, deleted: changes.deleted.length, outside: scoped.outside },
    })
    hooks.onEvidence?.(evidenceAll, gate)

    const failedCount = evidenceAll.filter((item) => item.verdict === 'fail' || item.verdict === 'error').length
    const failureText = evidenceAll
      .filter((item) => item.verdict === 'fail' || item.verdict === 'error')
      .map((item) => `${item.commandId}: ${item.outputTail}`)
      .join('\n')
    progress.observe({ step: totalSteps, diffHash: await diffHashOf(workspace), verify: { failedCount, signature: failureText } })

    if (gate.passed) {
      await phase('checkpoint')
      const state = await checkpoints.save({
        phase: 'done',
        step: totalSteps,
        reason: '验证通过',
        verified: evidenceAll.filter((item) => item.verdict === 'pass').map((item) => item.commandId),
        recoverySummary: `任务已完成，${spec.verify.length} 条验证全部通过。`,
        budgetLeft: { steps: spec.budget.maxSteps - totalSteps, repairRounds: spec.budget.maxRepairRounds - repairRounds },
        changedFiles: changes.all.length > 0 ? changes.all : changed,
      })
      checkpointIds.push(checkpoints.relOf(state.id))
      hooks.onCheckpoint?.(state)
      await emit('checkpoint', { id: state.id, reason: state.reason })
      lastReason = '验证通过'
      break
    }

    // ---------- 5. 无进展治理：先诊断，再决定喂证据还是暂停 ----------
    const report = progress.report()
    if (report.stalled) {
      stalls += 1
      hooks.onStall?.(report.reasons, stalls)
      await emit('stall', { attempt: stalls, reasons: report.reasons, counts: report.counts })
      const checkpoint = await checkpoints.save({
        phase: 'repair',
        step: totalSteps,
        reason: `无进展：${report.reasons.join('；')}`,
        verified: [],
        recoverySummary: `第 ${repairRounds + 1} 轮修复后仍卡住：${report.reasons.join('；')}`,
        budgetLeft: { steps: spec.budget.maxSteps - totalSteps, repairRounds: spec.budget.maxRepairRounds - repairRounds },
        changedFiles: changes.all.length > 0 ? changes.all : changed,
      })
      checkpointIds.push(checkpoints.relOf(checkpoint.id))
      hooks.onCheckpoint?.(checkpoint)
      await emit('checkpoint', { id: checkpoint.id, reason: checkpoint.reason })

      if (stalls > spec.budget.maxStalls) {
        lastReason = `连续 ${stalls} 次无进展，已暂停并保存检查点（${checkpoint.id}），可用 --resume 继续`
        break
      }
      prompt = stallGuidance(report.reasons, stalls)
    } else {
      prompt = [
        '# 验证未通过，按下面的证据修（系统独立执行，结果不可绕过）',
        describeGate(gate),
        '',
        formatEvidence(evidenceAll),
        '',
        '要求：只改和失败直接相关的地方；改完继续，系统会再验证一次。',
      ].join('\n')
    }

    repairRounds += 1
    if (repairRounds > spec.budget.maxRepairRounds) {
      lastReason = `验证未通过，已用完修复预算（上限 ${spec.budget.maxRepairRounds} 轮）`
      break
    }
  }

  // ---------- 6. 收尾：落盘证据、补丁和结论 ----------
  const patch = await execCommand('git diff HEAD', { cwd: workspace, timeoutMs: 20_000 })
  if (patch.exitCode === 0 && patch.output.trim()) {
    artifacts.push(await store.saveArtifact('patch', 'changes.patch', patch.output))
  }
  // 沙箱审计：每条命令在哪跑、退出码、耗时，随 Run 一起落盘
  if (sandbox) {
    const audits = sandbox.audits()
    artifacts.push(
      await store.saveArtifact('report', 'sandbox-audit.json', `${JSON.stringify({ backend: sandbox.backend, sandboxId: sandbox.sandboxId, limits: sandbox.limits, items: audits }, null, 2)}\n`),
    )
    await emit('sandbox', {
      backend: sandbox.backend,
      sandboxId: sandbox.sandboxId,
      commands: audits.filter((item) => item.action === 'exec').length,
      failed: audits.filter((item) => item.action === 'exec' && item.ok === false).length,
    })
  }
  const reportLines = [
    `# Run ${spec.id}`,
    '',
    `- 任务：${spec.task}`,
    `- 状态：${lastReason}`,
    `- 步数：${totalSteps}，修复轮次：${repairRounds}，无进展告警：${stalls}`,
    '',
    ...(scaffolded.length > 0 ? ['## 模板骨架', '', `${spec.template}：${scaffolded.join(', ')}`, ''] : []),
    ...(spec.sources && spec.sources.length > 0
      ? [
        '## 第三方来源',
        '',
        ...spec.sources.map((source) => `- ${source.repo}@${source.commit ? source.commit.slice(0, 10) : '未固定'}  ${source.license ?? '未知许可证'}（${source.licenseVerdict}）`),
        '',
        `合规：${describeCompliance(spec.sources)}`,
        '- NOTICE：artifacts/NOTICE',
        '- SBOM：artifacts/sbom.cdx.json',
        '',
      ]
      : []),
    '## 改动',
    '',
    lastChanges ? describeChanges(lastChanges) : '（没有统计到改动）',
    lastChanges && lastChanges.outside.length > 0 ? `\n超出允许范围：${lastChanges.outside.join(', ')}` : '',
    '',
    '## 验证证据',
    '',
    formatEvidence(evidenceAll) || '（无）',
  ]
  if (lastChanges) {
    artifacts.push(await store.saveArtifact('report', 'changes.json', `${JSON.stringify(lastChanges, null, 2)}\n`))
  }
  artifacts.push(await store.saveArtifact('report', 'report.md', `${reportLines.join('\n')}\n`))

  const finalGate = gateVerdict(spec, evidenceAll)
  const status: RunResult['status'] = signal?.aborted
    ? 'aborted'
    : finalGate.passed && lastReason === '验证通过'
      ? 'passed'
      : lastReason.includes('已暂停')
        ? 'paused'
        : 'failed'

  const usage = {
    promptTokens: agent.totals.prompt - totalsBefore.prompt,
    completionTokens: agent.totals.completion - totalsBefore.completion,
  }
  const result: RunResult = {
    runId: spec.id,
    status,
    phase: 'done',
    startedAt,
    endedAt: new Date().toISOString(),
    reason: lastReason,
    metrics: {
      steps: totalSteps,
      repairRounds,
      stalls,
      promptTokens: usage.promptTokens,
      completionTokens: usage.completionTokens,
      wallMs: Date.now() - startedMs,
    },
    acceptance: spec.acceptance.map((item) => {
      const ids = evidenceAll.filter((evidence) => evidence.verdict === 'pass' && (!item.level || evidence.level === item.level)).map((evidence) => evidence.commandId)
      return { id: item.id, text: item.text, met: status === 'passed', evidenceIds: ids.slice(0, 6) }
    }),
    evidence: evidenceAll,
    artifacts,
    checkpoints: checkpointIds,
    changes: lastChanges,
  }
  await store.saveResult(result)
  await emit('run_end', { status: result.status, reason: result.reason, metrics: result.metrics })
  return result
}

/** 断点续跑：读回 spec，从最近检查点继续。 */
export async function resumeRun(
  options: Omit<RunOptions, 'resumeFrom'> & { runId: string },
): Promise<RunResult> {
  const store = new RunStore(options.spec.workspace, options.runId)
  const spec = await store.loadSpec()
  if (!spec) {
    return emptyResult(options.spec, 'failed', `找不到 run ${options.runId} 的 spec.json，无法续跑`)
  }
  const checkpoints = new CheckpointStore(store)
  const latest = await checkpoints.latest()
  if (!latest) {
    return emptyResult(spec, 'failed', `run ${options.runId} 没有可用检查点，无法续跑（只能重新开始）`)
  }
  return executeRun({ ...options, spec, resumeFrom: latest.id })
}

/** 只跑验证，不调模型（--verify-only / 评测复核用）。 */
export async function verifyOnly(options: {
  spec: RunSpec
  signal?: AbortSignal
  onStart?: RunOptions['hooks'] extends undefined ? never : RunHooks['onVerifyStart']
  onEnd?: RunHooks['onVerifyEnd']
  browserRun?: RunOptions['browserRun']
  sandbox?: SandboxProvider
}): Promise<{ evidence: Evidence[]; gate: ReturnType<typeof gateVerdict>; result: RunResult }> {
  const store = new RunStore(options.spec.workspace, options.spec.id)
  await store.init(options.spec)
  const changed = await collectChangedFiles(options.spec.workspace)
  const l0 = await l0SyntaxCheck(options.spec.workspace, changed, { signal: options.signal })
  if (options.sandbox) await pushWorkspace(options.sandbox, options.spec.workspace).catch(() => undefined)
  const verified = await runVerifyCommands(options.spec, {
    workspace: options.spec.workspace,
    sandbox: options.spec.permissions.sandbox,
    signal: options.signal,
    onStart: options.onStart,
    onEnd: options.onEnd,
    browserRun: options.browserRun,
    exec: options.sandbox
      ? (command, execOptions) =>
          options.sandbox!.exec(command, {
            cwd: execOptions.cwd === options.spec.workspace ? '.' : execOptions.cwd,
            timeoutMs: execOptions.timeoutMs,
            signal: execOptions.signal,
            mode: execOptions.sandbox,
          })
      : undefined,
  })
  const evidence = [...l0, ...verified]
  const gate = gateVerdict(options.spec, evidence)
  const result: RunResult = {
    ...emptyResult(options.spec, gate.passed ? 'passed' : 'failed', describeGate(gate)),
    evidence,
    metrics: { ...emptyResult(options.spec, 'passed', '').metrics, steps: 0 },
  }
  if (options.sandbox) {
    const audits = options.sandbox.audits()
    await store.saveArtifact(
      'report',
      'sandbox-audit.json',
      `${JSON.stringify({ backend: options.sandbox.backend, sandboxId: options.sandbox.sandboxId, limits: options.sandbox.limits, items: audits }, null, 2)}\n`,
    )
  }
  await store.saveResult(result)
  return { evidence, gate, result }
}

/** 恢复消息里要带的摘要（供 CLI 打印）。 */
export function summarizeResult(result: RunResult): string {
  const head = `状态 ${result.status}：${result.reason}`
  const metrics = `步数 ${result.metrics.steps} · 修复 ${result.metrics.repairRounds} 轮 · 无进展 ${result.metrics.stalls} 次 · ${(result.metrics.wallMs / 1000).toFixed(1)}s · in ${result.metrics.promptTokens} / out ${result.metrics.completionTokens}`
  const evidence = result.evidence.length
    ? `\n证据：\n${formatEvidence(result.evidence)}`
    : '\n证据：无'
  const checkpoints = result.checkpoints.length ? `\n检查点：${result.checkpoints.join(', ')}` : ''
  return `${head}\n${metrics}${evidence}${checkpoints}`
}
