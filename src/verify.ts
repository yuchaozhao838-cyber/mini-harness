// 独立验证器：跑验收命令、抓证据、判定能不能算完成。
//
// 设计稿 5.3 / 9.1 的两条硬要求：
//   1) 执行者与验证者分离 —— 模型说「我做完了」不算数，只有验证证据算数；
//   2) 证据必须可复核 —— 命令、退出码、输出尾部、耗时、相对基线是「原有失败」还是「本次回归」。
//
// 这里刻意不 import 模型相关模块：验证器只认命令和文件，不认识 agent。
import { exec } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Evidence, RunSpec, VerifyCommand, VerifyLevel } from './run.ts'
import { clipTail } from './run.ts'
import { killTree, scrubEnv } from './sandbox.ts'
import type { BrowserObservation } from './browser.ts'
import { formatObservation, runBrowserCheck } from './browser.ts'
import type { SandboxMode } from './sandbox.ts'

export interface ExecResult {
  exitCode: number | null
  output: string
  durationMs: number
  timedOut: boolean
  error?: string
}

/** 在工作区里跑一条命令，拿退出码和输出（输出只留尾部）。 */
export function execCommand(
  command: string,
  options: { cwd: string; sandbox?: SandboxMode; timeoutMs?: number; signal?: AbortSignal; env?: NodeJS.ProcessEnv } = {
    cwd: process.cwd(),
  },
): Promise<ExecResult> {
  const timeoutMs = options.timeoutMs ?? 180_000
  const sandbox = options.sandbox ?? 'standard'
  const { env } = scrubEnv({ ...process.env, ...options.env }, sandbox)
  const started = Date.now()

  return new Promise<ExecResult>((done) => {
    let child: ReturnType<typeof exec> | null = null
    let settled = false
    let timedOut = false
    let timer: NodeJS.Timeout | null = null

    const finish = (result: Omit<ExecResult, 'durationMs'>): void => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
      done({ ...result, durationMs: Date.now() - started })
    }
    const onAbort = (): void => {
      killTree(child?.pid)
      finish({ exitCode: null, output: '[已中断]', timedOut: false, error: 'aborted' })
    }

    try {
      child = exec(
        command,
        { cwd: options.cwd, env, maxBuffer: 8 * 1024 * 1024, windowsHide: true },
        (error, stdout, stderr) => {
          const output = `${stdout ?? ''}${stderr ?? ''}`
          const code =
            error && typeof (error as { code?: unknown }).code === 'number'
              ? (error as { code: number }).code
              : error
                ? 1
                : 0
          finish({ exitCode: code, output, timedOut })
        },
      )
    } catch (error) {
      finish({ exitCode: null, output: '', timedOut: false, error: error instanceof Error ? error.message : String(error) })
      return
    }

    if (options.signal?.aborted) return onAbort()
    options.signal?.addEventListener('abort', onAbort, { once: true })
    timer = setTimeout(() => {
      timedOut = true
      killTree(child?.pid)
    }, timeoutMs)
  })
}

/** 语法层检查（L0）：改过的 .js/.mjs/.cjs 用 node --check，JSON 直接解析。零依赖。 */
export async function l0SyntaxCheck(
  workspace: string,
  changedFiles: string[],
  options: { signal?: AbortSignal } = {},
): Promise<Evidence[]> {
  const evidence: Evidence[] = []
  const now = (): string => new Date().toISOString()
  // node --check 不校验 TypeScript（试过：语法错误也返回 0），所以 .ts 不在这里假装通过，
  // 交给项目自己的 tsc/eslint（L1）去验。
  const codeFiles = changedFiles.filter((file) => /\.(js|mjs|cjs)$/i.test(file))
  const jsonFiles = changedFiles.filter((file) => /\.json$/i.test(file))

  for (const file of codeFiles) {
    const abs = join(workspace, file)
    if (!existsSync(abs)) continue
    const result = await execCommand(`node --check "${file}"`, { cwd: workspace, timeoutMs: 20_000, signal: options.signal })
    evidence.push({
      commandId: `L0:${file}`,
      command: `node --check ${file}`,
      level: 'L0',
      verdict: result.exitCode === 0 ? 'pass' : 'fail',
      exitCode: result.exitCode,
      durationMs: result.durationMs,
      outputTail: clipTail(result.output),
      proves: '改动的文件没有语法错误',
      at: now(),
    })
  }

  for (const file of jsonFiles) {
    const abs = join(workspace, file)
    if (!existsSync(abs)) continue
    let verdict: Evidence['verdict'] = 'pass'
    let tail = ''
    try {
      JSON.parse(await readFile(abs, 'utf8'))
    } catch (error) {
      verdict = 'fail'
      tail = error instanceof Error ? error.message : String(error)
    }
    evidence.push({
      commandId: `L0:${file}`,
      command: `parse ${file}`,
      level: 'L0',
      verdict,
      exitCode: verdict === 'pass' ? 0 : 1,
      durationMs: 0,
      outputTail: tail,
      proves: 'JSON 文件仍然可解析',
      at: now(),
    })
  }
  return evidence
}

export interface VerifyRunOptions {
  workspace: string
  sandbox?: SandboxMode
  signal?: AbortSignal
  /** 每条命令开始/结束时回调，用于实时 UI 和事件流。 */
  onStart?: (command: VerifyCommand) => void
  onEnd?: (command: VerifyCommand, evidence: Evidence) => void
  /** 浏览器检查的执行器（测试里注入假的，默认真开浏览器）。 */
  browserRun?: (check: NonNullable<VerifyCommand['browser']>, workspace: string) => Promise<BrowserObservation>
  /** 命令执行器（云端沙箱用；默认本地 spawn）。 */
  exec?: (command: string, options: { cwd: string; sandbox?: SandboxMode; timeoutMs?: number; signal?: AbortSignal }) => Promise<ExecResult>
}

/** 按顺序跑完 spec 里所有验收命令（命令之间有副作用，不能并行）。 */
export async function runVerifyCommands(spec: RunSpec, options: VerifyRunOptions): Promise<Evidence[]> {
  const evidence: Evidence[] = []
  for (const command of spec.verify) {
    if (options.signal?.aborted) {
      evidence.push({
        commandId: command.id,
        command: command.command,
        level: command.level,
        verdict: 'skip',
        exitCode: null,
        durationMs: 0,
        outputTail: '任务被中断，未执行',
        proves: command.proves,
        at: new Date().toISOString(),
      })
      continue
    }
    options.onStart?.(command)
    // L3：真开浏览器看页面
    if (command.browser) {
      const run = options.browserRun ?? ((check, workspace) => runBrowserCheck(check, { workspace, signal: options.signal }))
      const observation = await run(command.browser, options.workspace)
      const verdict: Evidence['verdict'] = observation.skipped ? 'skip' : observation.ok ? 'pass' : 'fail'
      const item: Evidence = {
        commandId: command.id,
        command: command.command,
        level: command.level,
        verdict,
        exitCode: observation.skipped ? null : observation.ok ? 0 : 1,
        durationMs: observation.durationMs,
        outputTail: clipTail(formatObservation(observation)),
        proves: command.proves ?? '页面在真实浏览器里按预期渲染',
        at: new Date().toISOString(),
      }
      evidence.push(item)
      options.onEnd?.(command, item)
      continue
    }
    const runExec = options.exec ?? execCommand
    const result = await runExec(command.command, {
      cwd: options.workspace,
      sandbox: options.sandbox,
      timeoutMs: command.timeoutMs,
      signal: options.signal,
    })
    const verdict: Evidence['verdict'] = result.timedOut
      ? 'error'
      : result.exitCode === 0
        ? 'pass'
        : result.error === 'aborted'
          ? 'skip'
          : 'fail'
    const item: Evidence = {
      commandId: command.id,
      command: command.command,
      level: command.level,
      verdict,
      exitCode: result.exitCode,
      durationMs: result.durationMs,
      outputTail: clipTail(result.timedOut ? `[超时被终止]\n${result.output}` : result.output),
      proves: command.proves,
      at: new Date().toISOString(),
    }
    evidence.push(item)
    options.onEnd?.(command, item)
  }
  return evidence
}

/** 把这次证据和基线对比，标出「基线就失败」的项，避免把原有失败算成回归。 */
export function classifyAgainstBaseline(current: Evidence[], baseline: Evidence[]): Evidence[] {
  const baselineByCommand = new Map(baseline.map((item) => [item.commandId, item]))
  return current.map((item) => {
    const before = baselineByCommand.get(item.commandId)
    if (!before) return { ...item, baseline: 'unknown' as const }
    return { ...item, baseline: before.verdict === 'pass' ? ('passed-before' as const) : ('failed-before' as const) }
  })
}

export interface GateResult {
  passed: boolean
  /** 阻断完成的原因（按层级排序）。 */
  blocking: Evidence[]
  /** 本次引入的回归（基线通过、现在失败）——最严重的一类。 */
  regressions: Evidence[]
  byLevel: Record<VerifyLevel, { total: number; passed: number; failed: number }>
}

/** 完成门禁：必过命令全通过 + 没有回归 + 至少一条 L1 以上证据。 */
export function gateVerdict(spec: RunSpec, evidence: Evidence[]): GateResult {
  const byLevel = {
    L0: { total: 0, passed: 0, failed: 0 },
    L1: { total: 0, passed: 0, failed: 0 },
    L2: { total: 0, passed: 0, failed: 0 },
    L3: { total: 0, passed: 0, failed: 0 },
    L4: { total: 0, passed: 0, failed: 0 },
  } as GateResult['byLevel']

  const optional = new Set(spec.verify.filter((command) => command.optional).map((command) => command.id))
  for (const item of evidence) {
    const bucket = byLevel[item.level]
    bucket.total += 1
    if (item.verdict === 'pass') bucket.passed += 1
    else if (item.verdict === 'fail' || item.verdict === 'error') bucket.failed += 1
  }

  const blocking = evidence.filter(
    (item) => !optional.has(item.commandId) && (item.verdict === 'fail' || item.verdict === 'error'),
  )
  const regressions = evidence.filter(
    (item) => item.baseline === 'passed-before' && (item.verdict === 'fail' || item.verdict === 'error'),
  )
  // 一条证据都没有，或者只有 L0，说明没验证真实行为，不允许算完成
  const hasBehavioural = evidence.some((item) => item.level !== 'L0' && item.level !== 'L4' && item.verdict === 'pass')
  const hasAnyCommand = spec.verify.length > 0
  const passed = blocking.length === 0 && hasBehavioural && (hasAnyCommand || evidence.length > 0)

  return { passed, blocking, regressions, byLevel }
}

/** 门禁结论压成一句人话。 */
export function describeGate(result: GateResult): string {
  if (result.passed) return '验证通过：必过命令全部通过，没有回归'
  const parts: string[] = []
  if (result.blocking.length > 0) {
    parts.push(`${result.blocking.length} 条必过验证失败（${result.blocking.map((item) => item.commandId).join(', ')}）`)
  }
  if (result.regressions.length > 0) parts.push(`${result.regressions.length} 处本次引入的回归`)
  if (parts.length === 0) parts.push('缺少可判定的行为级验证证据（只跑了语法检查不算完成）')
  return parts.join('；')
}
