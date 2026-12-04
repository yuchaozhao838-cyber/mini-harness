// 并行编排：多 Run 同时跑，各自独立工作区、独立验证、独立落盘，最后汇总一份报告。
//
// 设计稿第四阶段要求「并行」但不追求「多 Agent 自由讨论」。这里做两件有明确收益的事：
//   1) 多 Run 并行：同一批任务（或不同任务）同时跑，互不污染；单个失败不影响其它。
//   2) 有界并发：runPool 限制同时在跑的数量，避免把机器打满。
// 每个 Run 仍走完整内核：独立工作区、基线、验证门禁、检查点、事件日志。
import { copyFile, mkdir, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type { Config } from './config.ts'
import type { RunResult, RunSpec } from './run.ts'
import { loadRunSpec } from './run.ts'
import { executeRun } from './runloop.ts'
import { createTools } from './tools.ts'
import type { SandboxProvider } from './sandbox-provider.ts'

export type ParallelStatus = RunResult['status'] | 'error'

export interface ParallelRunResult {
  runId: string
  label: string
  status: ParallelStatus
  reason: string
  workspace: string
  storeDir: string
  steps: number
  repairRounds: number
  wallMs: number
  evidence: { pass: number; fail: number; skip: number }
  error?: string
}

export interface ParallelReport {
  version: 1
  startedAt: string
  finishedAt: string
  concurrency: number
  isolate: boolean
  baseWorkspace: string
  runs: ParallelRunResult[]
  summary: {
    total: number
    passed: number
    failed: number
    paused: number
    errored: number
    totalSteps: number
    wallMs: number
    /** 并行相对串行的加速比（wallMs 之和 / 实际墙钟）。 */
    speedup: number
  }
}

/** 有界并发：最多 concurrency 个 worker 同时跑，结果按输入顺序返回。 */
export async function runPool<T, R>(items: T[], worker: (item: T, index: number) => Promise<R>, concurrency = 3): Promise<R[]> {
  const limit = Math.max(1, Math.floor(concurrency) || 1)
  const results: R[] = new Array(items.length)
  let cursor = 0
  const runners: Promise<void>[] = []
  const runOne = async (): Promise<void> => {
    for (;;) {
      const index = cursor
      cursor += 1
      if (index >= items.length) return
      results[index] = await worker(items[index], index)
    }
  }
  for (let index = 0; index < Math.min(limit, items.length); index += 1) runners.push(runOne())
  await Promise.all(runners)
  return results
}

const ISOLATE_SKIP = new Set(['.mini-harness', 'node_modules', '.git', 'dist', 'out', 'coverage'])
const VERIFY_SKIP = new Set(['.mini-harness', '.git', 'dist', 'out', 'coverage'])

/** 复制工作区文件。目标可能在源目录里面，所以不能用 fs.cp。 */
async function copyTree(source: string, target: string, skip: Set<string>): Promise<void> {
  let entries
  try {
    entries = await readdir(source, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    if (skip.has(entry.name)) continue
    const from = join(source, entry.name)
    const to = join(target, entry.name)
    if (entry.isDirectory()) {
      await mkdir(to, { recursive: true })
      await copyTree(from, to, skip)
    } else if (entry.isFile()) {
      await mkdir(dirname(to), { recursive: true })
      await copyFile(from, to)
    }
  }
}

export interface CopyWorkspaceOptions {
  /** 额外要跳过的目录名。 */
  skip?: string[]
  /** 依赖目录用链接代替复制（Windows 用 junction，不需要管理员）。 */
  linkNodeModules?: boolean
}

/**
 * 复制工作区（可保留 node_modules 链接）。并行隔离和「验收干净副本」都用它。
 * 目标可以在源目录内部（复制时会跳过 .mini-harness 等，不会递归到自己）。
 */
export async function copyWorkspace(source: string, target: string, options: CopyWorkspaceOptions = {}): Promise<void> {
  const base = resolve(source)
  const dest = resolve(target)
  const skip = new Set([...ISOLATE_SKIP, ...(options.skip ?? [])])
  if (options.linkNodeModules) skip.delete('node_modules')
  await rm(dest, { recursive: true, force: true })
  await mkdir(dest, { recursive: true })
  await copyTree(base, dest, skip)
  if (options.linkNodeModules) {
    const modules = join(base, 'node_modules')
    if (existsSync(modules)) {
      try {
        await symlink(modules, join(dest, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir')
      } catch {
        // 链接失败就复制一份（大仓库会慢，但不至于跑不起来）
        await copyTree(modules, join(dest, 'node_modules'), new Set())
      }
    }
  }
}

/** 隔离工作区：把 baseWorkspace 复制一份到 <root>/<runId>，跳过本地状态和依赖目录。 */
export async function isolateWorkspace(baseWorkspace: string, runId: string, root?: string): Promise<string> {
  const base = resolve(baseWorkspace)
  const target = join(root ?? join(base, '.mini-harness', 'parallel'), runId)
  await copyWorkspace(base, target, { skip: [...VERIFY_SKIP] })
  return target
}

export interface ParallelOptions {
  config: Config
  /** 同时在跑几个 Run，默认 3。 */
  concurrency?: number
  /** 是否给每个 Run 复制独立工作区（默认：工作区有重叠时自动开）。 */
  isolate?: boolean
  /** 复制工作区的源（默认 config.workspace）。 */
  baseWorkspace?: string
  /** 隔离工作区放哪（默认 <base>/.mini-harness/parallel）。 */
  isolateRoot?: string
  /** 每个 Run 注入的模型调用（测试用）。 */
  chatFor?: (spec: RunSpec) => ConstructorParameters<typeof executeRun>[0]['chat']
  /** 每个 Run 的沙箱（云端沙箱用）。 */
  sandboxFor?: (spec: RunSpec) => Promise<SandboxProvider> | undefined
  /** 浏览器检查执行器注入（测试用）。 */
  browserRun?: ConstructorParameters<typeof executeRun>[0]['browserRun']
  signal?: AbortSignal
  onRunStart?: (spec: RunSpec, index: number, total: number) => void
  onRunEnd?: (result: ParallelRunResult, index: number, total: number) => void
  /** 报告落盘目录，默认 <base>/.mini-harness/parallel/<stamp>。 */
  reportDir?: string
}

/** 从目录加载多个 RunSpec（*.json，跳过结果/报告类文件）。 */
export async function loadParallelSpecs(dir: string, defaults: Parameters<typeof loadRunSpec>[1]): Promise<{ specs: RunSpec[]; errors: string[]; files: string[] }> {
  const abs = resolve(dir)
  if (!existsSync(abs)) return { specs: [], errors: [`找不到目录：${dir}`], files: [] }
  const entries = (await readdir(abs, { withFileTypes: true })).filter((entry) => entry.isFile() && entry.name.endsWith('.json')).map((entry) => join(abs, entry.name))
  const specs: RunSpec[] = []
  const errors: string[] = []
  const files: string[] = []
  for (const file of entries.sort()) {
    const raw = JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, '')) as Record<string, unknown>
    // 支持 .json 里包一层 { spec: ... } 或数组
    const list = Array.isArray(raw) ? raw : raw.spec ? [raw.spec] : [raw]
    for (const item of list) {
      const parsed = await loadRunSpecFromObject(item, defaults, file)
      if (parsed.ok) specs.push(parsed.spec)
      else errors.push(`${file}：${parsed.error}`)
    }
    files.push(file)
  }
  return { specs, errors, files }
}

async function loadRunSpecFromObject(raw: unknown, defaults: Parameters<typeof loadRunSpec>[1], file: string): Promise<{ ok: true; spec: RunSpec } | { ok: false; error: string }> {
  const { parseRunSpec } = await import('./run.ts')
  const parsed = parseRunSpec(raw, defaults)
  if (!parsed.ok) return { ok: false, error: parsed.error }
  return { ok: true, spec: parsed.spec }
}

/** 跑一批 Run：并行、隔离、各自验证，返回聚合报告。 */
export async function runParallel(specs: RunSpec[], options: ParallelOptions): Promise<ParallelReport> {
  const startedAt = new Date().toISOString()
  const started = Date.now()
  const base = resolve(options.baseWorkspace ?? options.config.workspace)
  const concurrency = Math.max(1, Math.floor(options.concurrency ?? 3))
  const needsIsolation = options.isolate ?? specs.some((spec) => resolve(spec.workspace) === base)
  const isolate = Boolean(needsIsolation)
  const isolateRoot = options.isolateRoot ?? join(base, '.mini-harness', 'parallel')
  const runs: ParallelRunResult[] = []

  const prepared = await runPool(
    specs,
    async (spec, index) => {
      options.onRunStart?.(spec, index, specs.length)
      const workspace = isolate ? await isolateWorkspace(base, spec.id, isolateRoot) : resolve(spec.workspace)
      return { spec: { ...spec, workspace }, workspace }
    },
    Math.min(concurrency, Math.max(1, specs.length)),
  )

  const results = await runPool(
    prepared,
    async ({ spec, workspace }) => {
      const runStarted = Date.now()
      const label = spec.id
      let provider: SandboxProvider | undefined
      try {
        provider = await options.sandboxFor?.(spec)
        const config: Config = { ...options.config, workspace }
        const result = await executeRun({
          config,
          spec: { ...spec, workspace },
          tools: createTools(config),
          chat: options.chatFor?.(spec),
          browserRun: options.browserRun,
          signal: options.signal,
          sandbox: provider,
        })
        return {
          runId: spec.id,
          label,
          status: result.status,
          reason: result.reason,
          workspace,
          storeDir: join(workspace, '.mini-harness', 'runs'),
          steps: result.metrics.steps,
          repairRounds: result.metrics.repairRounds,
          wallMs: Date.now() - runStarted,
          evidence: {
            pass: result.evidence.filter((item) => item.verdict === 'pass').length,
            fail: result.evidence.filter((item) => item.verdict === 'fail' || item.verdict === 'error').length,
            skip: result.evidence.filter((item) => item.verdict === 'skip').length,
          },
        } satisfies ParallelRunResult
      } catch (error) {
        return {
          runId: spec.id,
          label,
          status: 'error' as ParallelStatus,
          reason: `并行执行抛错：${error instanceof Error ? error.message : String(error)}`,
          workspace,
          storeDir: join(workspace, '.mini-harness', 'runs'),
          steps: 0,
          repairRounds: 0,
          wallMs: Date.now() - runStarted,
          evidence: { pass: 0, fail: 0, skip: 0 },
          error: error instanceof Error ? error.message : String(error),
        } satisfies ParallelRunResult
      } finally {
        await provider?.dispose().catch(() => {})
      }
    },
    concurrency,
  )
  for (const [index, result] of results.entries()) {
    runs.push(result)
    options.onRunEnd?.(result, index, results.length)
  }

  const wallMs = Date.now() - started
  const serialMs = runs.reduce((sum, run) => sum + run.wallMs, 0)
  const report: ParallelReport = {
    version: 1,
    startedAt,
    finishedAt: new Date().toISOString(),
    concurrency,
    isolate,
    baseWorkspace: base,
    runs,
    summary: {
      total: runs.length,
      passed: runs.filter((run) => run.status === 'passed').length,
      failed: runs.filter((run) => run.status === 'failed').length,
      paused: runs.filter((run) => run.status === 'paused').length,
      errored: runs.filter((run) => run.status === 'error').length,
      totalSteps: runs.reduce((sum, run) => sum + run.steps, 0),
      wallMs,
      speedup: wallMs > 0 ? Math.round((serialMs / wallMs) * 10) / 10 : 1,
    },
  }
  const dir = options.reportDir ?? join(base, '.mini-harness', 'parallel', report.startedAt.replace(/[:.]/g, '-').slice(0, 19))
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8')
  await writeFile(join(dir, 'report.md'), formatParallelReport(report), 'utf8')
  return report
}

/** 并行报告压成 markdown。 */
export function formatParallelReport(report: ParallelReport): string {
  const lines: string[] = []
  lines.push('## 并行执行报告')
  lines.push('')
  lines.push(`- 时间：${report.startedAt} → ${report.finishedAt}`)
  lines.push(`- 并发：${report.concurrency}，隔离工作区：${report.isolate ? '是' : '否'}`)
  lines.push(
    `- 结果：通过 ${report.summary.passed}/${report.summary.total}，失败 ${report.summary.failed}，暂停 ${report.summary.paused}，异常 ${report.summary.errored}`,
  )
  lines.push(`- 墙钟 ${Math.round(report.summary.wallMs / 1000)}s，串行需 ${Math.round(report.runs.reduce((sum, run) => sum + run.wallMs, 0) / 1000)}s，加速比 ${report.summary.speedup}x`)
  lines.push('')
  lines.push('| Run | 状态 | 步数 | 修复轮 | 耗时 | 证据(过/败/跳) | 原因 |')
  lines.push('|---|---|---|---|---|---|---|')
  for (const run of report.runs) {
    lines.push(
      `| ${run.runId} | ${run.status} | ${run.steps} | ${run.repairRounds} | ${Math.round(run.wallMs / 1000)}s | ${run.evidence.pass}/${run.evidence.fail}/${run.evidence.skip} | ${run.reason.replace(/\|/g, '\\|').slice(0, 80)} |`,
    )
  }
  return `${lines.join('\n')}\n`
}
