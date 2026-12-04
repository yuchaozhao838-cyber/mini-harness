import { createInterface } from 'node:readline'
import type { Interface } from 'node:readline'
import { stdin, stdout } from 'node:process'
import { isAbsolute, basename, dirname, join, resolve, sep } from 'node:path'
import { existsSync } from 'node:fs'
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { assertUsable, compactThreshold, resolveConfig } from './config.ts'
import type { Config } from './config.ts'
import { Agent } from './agent.ts'
import type { TurnEvents } from './agent.ts'
import { rm } from 'node:fs/promises'
import { createTools } from './tools.ts'
import { compareReports, formatEvalReport, loadEvalPacks, loadEvalReport, runEvalSuite, saveEvalReport } from './eval.ts'
import { buildNotice, buildSbom, describeCompliance, writeComplianceArtifacts } from './notice.ts'
import { describeMode, MODES } from './permissions.ts'
import type { PermissionMode } from './permissions.ts'
import { loadSession, listSessions, newSessionId, saveSession } from './session.ts'
import { SnapshotStore } from './snapshot.ts'
import { loadProjectContext, stripProjectContext, withProjectContext } from './context.ts'
import { expandCommand, findCommand, loadCommands } from './commands.ts'
import { TodoStore } from './todo.ts'
import { createTaskTool } from './subagent.ts'
import { expandMentions } from './mentions.ts'
import { summarize } from './compact.ts'
import { diagnoseFiles, diagnoseProject, resolveBackend } from './diagnostics.ts'
import { detectServer } from './lsp.ts'
import { describeSandbox } from './sandbox.ts'
import { startWeb } from './web.ts'
import { RunStore, listRuns, loadRunSpec, parseRunSpec } from './run.ts'
import type { RunSpec } from './run.ts'
import { describeTemplates, getTemplate, templateNames, templateVerify } from './template.ts'
import { formatParallelReport, loadParallelSpecs, runParallel } from './parallel.ts'
import { checkDocker, createSandbox } from './sandbox-provider.ts'
import { formatTeamReport, runTeam } from './team.ts'
import { formatWorkflowGuide } from './workflow.ts'
import { formatObservation, runBrowserCheck } from './browser.ts'
import { describePolicy, describeSource, listSources, resolveGithubSource, saveSource } from './source.ts'
import { executeRun, resumeRun, suggestVerifyCommands, summarizeResult, verifyOnly } from './runloop.ts'
import * as ui from './ui.ts'

const HELP = `
${ui.bold('对话')}
  直接输入问题，回车发送。Ctrl+C 中断当前回答，再按一次退出。

${ui.bold('命令')}
  /help              显示这段帮助
  /clear             清空对话历史并开一个新会话
  /compact           把历史压缩成摘要（上下文太长时用）
  /cost              本会话累计 token 用量
  /todos             查看当前待办清单
  /undo              回滚上一回合的文件改动
  /diff              查看上一回合改了什么
  /diag [路径]        跑一次诊断（语言服务器或检查命令）
  /sandbox [模式]     查看/切换沙箱（off | standard | strict）
  /model <名称>       切换模型（本会话内生效）
  /system <文本>      替换系统提示词并清空历史
  /permissions [模式] 查看或切换权限模式
  /tools             列出当前可用工具
  /commands          列出 .mini-harness/commands 下的自定义命令
  /sessions          列出历史会话
  /resume <id|last>   恢复某个历史会话
  /save              手动保存当前会话（每轮结束会自动保存）
  @路径               把文件内容直接带进对话，例如「看下 @src/main.ts」
  行尾 \\              换行继续输入多行提示词

${ui.bold('权限模式')}
  read-only   只能读，写和命令全禁
  ask         读放行，写和命令逐条确认（默认）
  auto        读写都放行，命令仍要确认
  yolo        全放行

${ui.bold('启动参数')}
  --mock               离线演示，不调用真模型
  --json               无头模式：stdout 输出 NDJSON 事件流，供脚本调用
  --yes                自动批准所有操作（等于 yolo）
  --permission-mode <模式>
  --allow-shell        开启 run_command（默认关闭）
  --ui                 启动 Web 界面（本地 127.0.0.1）
  --task "..."         Run 模式：按任务执行，完成必须通过验证
--template <名字>     0→1：用模板起一个新项目（node-cli / web-static）
--templates          列出可用模板
--browser <url>      真开浏览器看一眼页面（L3 手动复核）
--source <repo[@ref]> 记录一个第三方来源（固定提交 + 许可证判定）
--sources            列出已记录的第三方来源
--license-policy     打印许可证策略（放行 / 需确认 / 禁止）
  --run spec.json      Run 模式：用写好的 RunSpec（任务/验收/预算/权限）
  --runs               列出历史 Run
  --resume-run <id>    从最近检查点继续跑某个 Run
  --verify-only        只跑验证命令，不调用模型（复核用）
  --team "<任务>"      多 Agent 团队：执行 agent 干活，验收 agent 在干净副本上复核（可驳回重做）
  --team-rounds <N>    团队最多几轮「执行→验收」，默认 2
  --team-plan          先让规划 agent 把任务拆成子任务（逐个执行 + 任务板）
  --planner-model <名> 规划 agent 换模型
  --verifier-model <名> 验收 agent 用另一个模型（默认同模型）
  --no-verifier        只看硬门禁，不调验收模型（省 token）
  --sandbox-check      检查 Docker/容器沙箱是否可用
  --workflow           打印开发流程（设计稿 1.1 的 9 个阶段 + 进入/退出/证据/实现）
  --team-resume <stamp|latest>  基于上次团队报告续跑（复用 spec.json，新开一轮团队任务）
  --team-export <stamp|latest>  把团队报告导出成 Markdown（写到当前目录）
  --run-export <runId|last>     把 Run 报告导出成 Markdown（写到当前目录）
  --sandbox-image <镜像> Docker 后端镜像，默认 node:20-slim
  --parallel <目录>    并行跑目录里所有 RunSpec（*.json），各自隔离工作区
  --concurrency <N>    并行/子任务并发数，默认 3
  --no-isolate         并行时不复制工作区（各 spec 自带独立 workspace 时用）
  --sandbox-backend <local|remote|docker>  命令在哪执行，默认 local
  --sandbox-url <URL>  远程沙箱服务地址（--sandbox-backend remote 必填）
  --sandbox-token <T>  远程沙箱鉴权 token
  --port <N>           Web 界面端口，默认 4317
  --open               启动后自动打开窗口
  --sandbox <模式>     off | standard（默认，擦洗密钥环境变量）| strict（最小环境 + 命令白名单）
  --allow-outside-writes  允许写到工作目录之外（默认禁止）
  --lsp <命令>         指定语言服务器，如 "typescript-language-server --stdio"
  --check <命令>       没有 LSP 时的检查命令，如 "npx tsc --noEmit"
  --no-auto-check      写文件后不自动诊断
  --no-context         不自动加载 AGENTS.md
  --no-subagents       不注册 task 子 agent 工具
  --context-limit N    模型上下文窗口（默认 64000），到 70% 自动压缩
  --no-auto-compact    关闭自动压缩
  --no-tools           纯对话模式
  --resume <id|last>   启动时直接恢复会话
  --model <名称>        如 deepseek-chat / deepseek-reasoner
  --system <文本>       覆盖系统提示词
  --cwd <目录>          工具的工作目录
  --max-steps <N>      单轮最多几步工具调用，默认 12
  --verbose            打印接口地址等调试信息
`.trim()

const CTX_WARN_RATIO = 0.85

function positionalOf(argv: string[]): string[] {
  const withValue = new Set([
    '--model',
    '--system',
    '--cwd',
    '--max-steps',
    '--temperature',
    '--resume',
    '--permission-mode',
    '--context-limit',
    '--sandbox',
    '--lsp',
    '--check',
    '--port',
    '--team-rounds',
    '--verifier-model',
    '--planner-model',
    '--no-verifier',
    '--sandbox-backend',
    '--sandbox-url',
    '--sandbox-token',
    '--sandbox-image',
    '--parallel',
    '--concurrency',
    '--run',
    '--resume-run',
    '--eval',
    '--source',
    '--template',
    '--expect',
    '--browser',
  ])
  const out: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (withValue.has(a)) {
      i++
      continue
    }
    if (a.startsWith('--')) continue
    out.push(a)
  }
  return out
}

async function latestTeamStamp(workspace: string): Promise<string | null> {
  try {
    const entries = await readdir(join(workspace, '.mini-harness', 'team'), { withFileTypes: true })
    const stamps = entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort()
    return stamps[stamps.length - 1] ?? null
  } catch {
    return null
  }
}

async function resolveTeamStamp(workspace: string, stamp: string): Promise<{ stamp: string; dir: string } | null> {
  const wanted = stamp === 'latest' || stamp === 'last' ? await latestTeamStamp(workspace) : stamp
  if (!wanted) return null
  const dir = join(workspace, '.mini-harness', 'team', wanted)
  return existsSync(dir) ? { stamp: wanted, dir } : null
}

async function latestRunId(workspace: string): Promise<string | null> {
  try {
    const entries = await readdir(join(workspace, '.mini-harness', 'runs'), { withFileTypes: true })
    const ids = entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort()
    return ids[ids.length - 1] ?? null
  } catch {
    return null
  }
}

/** 导出 Markdown：源文件写到当前目录，返回绝对路径。 */
async function exportMarkdown(source: string, outName: string): Promise<string> {
  const text = await readFile(source, 'utf8')
  const outPath = resolve(process.cwd(), outName)
  await writeFile(outPath, text, 'utf8')
  return outPath
}

class Input {
  rl: Interface
  private iter: AsyncIterator<string>

  constructor() {
    this.rl = createInterface({ input: stdin, output: stdout, terminal: Boolean(stdin.isTTY) })
    this.iter = this.rl[Symbol.asyncIterator]() as AsyncIterator<string>
  }

  async next(prompt?: string): Promise<string | null> {
    if (prompt && stdin.isTTY) ui.write(prompt)
    const { value, done } = await this.iter.next()
    if (done) return null
    return String(value ?? '')
  }

  close(): void {
    this.rl.close()
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2)
  const cfg = resolveConfig(argv)

  // 图形界面先能开起来：缺 key 只在真正发消息时报错，界面上也会提示
  // 纯本地命令（流程说明、自检、导出、只复核）不调用模型，不该被 API key 拦住
  const NO_MODEL_FLAGS = [
    '--workflow',
    '--sandbox-check',
    '--templates',
    '--license-policy',
    '--sources',
    '--runs',
    '--verify-only',
    '--run-export',
    '--team-export',
  ]
  const needsModel = !NO_MODEL_FLAGS.some((flag) => argv.includes(flag))
  try {
    if (!argv.includes('--ui') && needsModel) assertUsable(cfg)
  } catch (error) {
    ui.writeLine(ui.red(error instanceof Error ? error.message : String(error)))
    process.exitCode = 1
    return
  }

  const jsonMode = argv.includes('--json')
  if (jsonMode) process.env.NO_COLOR = '1'
  const emitJson = (payload: unknown): void => {
    process.stdout.write(`${JSON.stringify(payload)}\n`)
  }

  const todos = new TodoStore()
  const diagnose = async (paths: string[]): Promise<string> => {
    try {
      const result = await diagnoseFiles(cfg, paths)
      return result.ok ? result.report : ''
    } catch {
      return ''
    }
  }
  const tools = cfg.tools ? createTools(cfg, { todos, diagnose }) : []
  if (cfg.tools && !argv.includes('--no-subagents')) tools.push(createTaskTool(cfg))
  const projectContext = argv.includes('--no-context')
    ? { sources: [], text: '' }
    : await loadProjectContext(cfg.workspace)
  const commands = await loadCommands(cfg.workspace)

  /** 基础系统提示词（不含项目上下文），会话里存的是这个。 */
  let baseSystem = cfg.system
  const applySystem = (): void => {
    cfg.system = withProjectContext(baseSystem, projectContext)
  }
  applySystem()

  if (argv.includes('--ui')) {
    const portIndex = argv.indexOf('--port')
    const port = portIndex !== -1 && argv[portIndex + 1] ? Number(argv[portIndex + 1]) : undefined
    const handle = await startWeb({ config: cfg, port, open: argv.includes('--open') })
    ui.writeLine()
    ui.writeLine(`  ${ui.bold('mini-harness')} ${ui.gray('v0.18.1')} ${ui.gray('· Web UI')}`)
    ui.writeLine(`  ${ui.gray('地址')} ${ui.cyan(handle.url)}`)
    ui.writeLine(`  ${ui.gray('目录')} ${ui.gray(cfg.workspace)}`)
    ui.writeLine(`  ${ui.gray('模型')} ${ui.gray(cfg.model)}   ${ui.gray('权限')} ${ui.gray(cfg.permissionMode)}`)
    ui.writeLine(`  ${ui.gray('Ctrl+C 退出')}`)
    ui.writeLine()
    await new Promise<void>((done) => {
      process.once('SIGINT', () => done())
      process.once('SIGTERM', () => done())
    })
    await handle.close()
    return
  }

  // ---------- 评测任务包：批量跑、批量比 ----------
  if (argv.includes('--eval-compare')) {
    const index = argv.indexOf('--eval-compare')
    const left = argv[index + 1]
    const right = argv[index + 2]
    if (!left || !right) {
      ui.writeLine(ui.red('  --eval-compare 后面要跟两份报告 JSON 路径'))
      process.exitCode = 1
      return
    }
    try {
      const baseline = await loadEvalReport(left)
      const candidate = await loadEvalReport(right)
      for (const line of compareReports(baseline, candidate).split('\n')) ui.writeLine(line)
    } catch (error) {
      ui.writeLine(ui.red(`  读报告失败：${error instanceof Error ? error.message : String(error)}`))
      process.exitCode = 1
    }
    return
  }

  if (argv.includes('--eval')) {
    const target = argv[argv.indexOf('--eval') + 1]
    if (!target) {
      ui.writeLine(ui.red('  --eval 后面要跟任务包目录（或单个 .json）'))
      process.exitCode = 1
      return
    }
    let loaded = await loadEvalPacks(target)
    for (const error of loaded.errors) ui.writeLine(ui.red(`  ${error}`))
    let evalDir = resolve(target).endsWith('.json') ? dirname(resolve(target)) : resolve(target)
    // 打包版里 evals 是只读的随包资源：找不到就用随包那份，结果写到工作区
    if (loaded.packs.length === 0) {
      const bundled = join(dirname(import.meta.dirname), 'evals')
      if (bundled !== evalDir && existsSync(bundled)) {
        loaded = await loadEvalPacks(bundled)
        evalDir = bundled
      }
    }
    if (loaded.packs.length === 0) {
      ui.writeLine(ui.red('  没有可跑的任务包'))
      process.exitCode = 1
      return
    }
    const mock = argv.includes('--mock')
    const workDir = join(cfg.workspace, '.mini-harness', 'eval-work')
    ui.writeLine()
    ui.writeLine(ui.gray(`  ${loaded.packs.length} 个任务包，${mock ? '离线 mock' : `模型 ${cfg.provider}/${cfg.model}`}，工作区 ${workDir}`))
    const report = await runEvalSuite(loaded.packs, {
      config: cfg,
      workDir,
      mock,
      onPackStart: (pack, index, total) => ui.writeLine(`  [${index + 1}/${total}] ${ui.bold(pack.id)}  ${ui.gray(pack.name)}`),
      onPackEnd: (result) => {
        const mark = result.matched ? ui.green('✔') : ui.red('✖')
        const detail = result.matched ? '' : ui.gray(` · ${result.mismatches.join('；')}`)
        ui.writeLine(`     ${mark} ${result.actual} · ${result.metrics.steps} 步 · ${Math.round(result.metrics.wallMs / 1000)}s${detail}`)
      },
    })
    ui.writeLine()
    for (const line of formatEvalReport(report).split('\n')) ui.writeLine(line)
    // 报告落在「能写」的地方：任务包在工作区里就放包旁边，随包只读资源则放工作区
    const packsInWorkspace = evalDir === cfg.workspace || evalDir.startsWith(`${resolve(cfg.workspace)}${sep}`)
    const resultsBase = packsInWorkspace ? evalDir : join(cfg.workspace, 'evals')
    const saved = await saveEvalReport(report, join(resultsBase, 'results'))
    ui.writeLine(ui.gray(`\n  报告已存：${saved}`))
    if (!process.env.MINI_HARNESS_EVAL_KEEP) await rm(workDir, { recursive: true, force: true })
    process.exitCode = report.summary.matched === report.summary.total ? 0 : 1
    return
  }

  // ---------- 第三方来源：许可证策略与记录 ----------
  if (argv.includes('--license-policy')) {
    ui.writeLine()
    ui.writeLine(`  ${ui.bold('许可证策略')}`)
    for (const line of describePolicy().split('\n')) ui.writeLine(`  ${line}`)
    ui.writeLine(ui.gray('\n  --source owner/repo@ref 记录来源；RunSpec.sources 里的 BLOCK 会挡住完成'))
    ui.writeLine()
    return
  }

  const sourceFlagValues = (): string[] => {
    const values: string[] = []
    for (let index = 0; index < argv.length; index += 1) {
      if (argv[index] === '--source' && argv[index + 1]) values.push(argv[index + 1])
    }
    return values
  }
  const githubToken = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN ?? (argv.includes('--token') ? argv[argv.indexOf('--token') + 1] : undefined)

  if (argv.includes('--sources') && !argv.includes('--task') && !argv.includes('--run') && !argv.includes('--resume-run')) {
    const saved = await listSources(cfg.workspace)
    ui.writeLine()
    if (saved.length === 0) {
      ui.writeLine(ui.gray('  还没有记录第三方来源（用 --source owner/repo@ref 记录）'))
    } else {
      for (const source of saved) ui.writeLine(`  ${describeSource(source)}`)
    }
    ui.writeLine()
    return
  }

  if (argv.includes('--notice') || argv.includes('--sbom') || argv.includes('--compliance')) {
    const saved = await listSources(cfg.workspace)
    if (saved.length === 0) {
      ui.writeLine(ui.gray('  还没有记录第三方来源（用 --source owner/repo@ref 记录）'))
      return
    }
    if (argv.includes('--compliance')) {
      const written = await writeComplianceArtifacts(cfg.workspace, saved, { project: basename(cfg.workspace) })
      ui.writeLine()
      ui.writeLine(`  ${describeCompliance(saved)}`)
      ui.writeLine(`  NOTICE：${written.noticePath}`)
      ui.writeLine(`  SBOM：${written.sbomPath}`)
      if (written.blocked.length > 0) {
        ui.writeLine(ui.red(`  有 ${written.blocked.length} 个禁止项，交付前必须移除`))
        process.exitCode = 1
      }
      ui.writeLine()
      return
    }
    if (argv.includes('--sbom')) {
      ui.writeLine(JSON.stringify(buildSbom(saved, { project: basename(cfg.workspace) }), null, 2))
      return
    }
    ui.writeLine(buildNotice(saved, { project: basename(cfg.workspace) }))
    return
  }

  if (sourceFlagValues().length > 0 && !argv.includes('--task') && !argv.includes('--run') && !argv.includes('--resume-run')) {
    ui.writeLine()
    for (const input of sourceFlagValues()) {
      try {
        const source = await resolveGithubSource(input, { token: githubToken })
        await saveSource(cfg.workspace, source)
        ui.writeLine(`  ${describeSource(source)}`)
        if (source.note) ui.writeLine(ui.gray(`    ${source.note}`))
      } catch (error) {
        ui.writeLine(ui.red(`  ${input}：${error instanceof Error ? error.message : String(error)}`))
        process.exitCode = 1
      }
    }
    ui.writeLine()
    return
  }

  // ---------- 手动浏览器复核：真开浏览器看一眼 ----------
  if (argv.includes('--browser')) {
    const url = argv[argv.indexOf('--browser') + 1]
    if (!url) {
      ui.writeLine(ui.red('  --browser 后面要跟一个 http(s) 地址'))
      process.exitCode = 1
      return
    }
    const expectIndex = argv.indexOf('--expect')
    const selector = expectIndex !== -1 ? argv[expectIndex + 1] : undefined
    ui.writeLine(ui.gray(`  打开 ${url} …`))
    const observation = await runBrowserCheck(
      { url, expect: selector ? [{ selector }] : undefined },
      { workspace: cfg.workspace },
    )
    ui.writeLine(formatObservation(observation))
    process.exitCode = observation.ok ? 0 : 1
    return
  }

  // ---------- 容器沙箱自检 ----------
  if (argv.includes('--sandbox-check')) {
    const imageIndex = argv.indexOf('--sandbox-image')
    const image = imageIndex !== -1 ? argv[imageIndex + 1] : undefined
    const report = await checkDocker({ image })
    ui.writeLine()
    ui.writeLine(`  ${ui.bold('容器沙箱自检')}`)
    ui.writeLine(`  docker CLI   ${report.cliAvailable ? ui.green('✔ 可用') : ui.red('✖ 没找到')}${report.cliVersion ? ui.gray(`  ${report.cliVersion}`) : ''}`)
    ui.writeLine(`  daemon       ${report.daemonAvailable ? ui.green('✔ 在跑') : ui.red('✖ 没跑')}${report.daemonVersion ? ui.gray(`  v${report.daemonVersion}`) : ''}`)
    if (report.image) {
      ui.writeLine(`  镜像 ${report.image}  ${report.imageAvailable ? ui.green('✔ 已有') : ui.red('✖ 缺失')}`)
    }
    for (const hint of report.hints) ui.writeLine(ui.gray(`  · ${hint}`))
    ui.writeLine()
    process.exitCode = report.cliAvailable && report.daemonAvailable && report.imageAvailable !== false ? 0 : 1
    return
  }

  // ---------- 开发流程显性化（设计稿 1.1 的 9 个阶段） ----------
  if (argv.includes('--workflow')) {
    ui.writeLine()
    ui.writeLine(`  ${ui.bold('mini-harness')} ${ui.gray('开发流程 · 设计稿 1.1 核心闭环')}`)
    ui.writeLine(formatWorkflowGuide())
    return
  }

  // ---------- 报告导出：团队 / Run 的 report.md ----------
  if (argv.includes('--team-export')) {
    const index = argv.indexOf('--team-export')
    const stamp = argv[index + 1] ?? 'latest'
    const found = await resolveTeamStamp(cfg.workspace, stamp)
    if (!found) {
      ui.writeLine(ui.red(`  没找到团队报告：${stamp}`))
      process.exitCode = 1
      return
    }
    const source = join(found.dir, 'report.md')
    if (!existsSync(source)) {
      ui.writeLine(ui.red(`  这份报告没有 report.md：${found.dir}`))
      process.exitCode = 1
      return
    }
    const outPath = await exportMarkdown(source, `mini-harness-team-${found.stamp}.md`)
    ui.writeLine(`  已导出团队报告 ${ui.green(outPath)}`)
    return
  }
  if (argv.includes('--run-export')) {
    const index = argv.indexOf('--run-export')
    const wanted = argv[index + 1] ?? 'last'
    const runId = wanted === 'last' || wanted === 'latest' ? await latestRunId(cfg.workspace) : wanted
    if (!runId) {
      ui.writeLine(ui.red('  还没有 Run 可以导出'))
      process.exitCode = 1
      return
    }
    const source = join(cfg.workspace, '.mini-harness', 'runs', runId, 'artifacts', 'report.md')
    if (!existsSync(source)) {
      ui.writeLine(ui.red(`  Run ${runId} 没有 report.md（可能还没跑到收尾）`))
      process.exitCode = 1
      return
    }
    const outPath = await exportMarkdown(source, `mini-harness-run-${runId}.md`)
    ui.writeLine(`  已导出 Run 报告 ${ui.green(outPath)}`)
    return
  }

  // ---------- 多 Agent 团队：执行 + 独立验收 ----------
  if (argv.includes('--team')) {
    const backendIndex = argv.indexOf('--sandbox-backend')
    const backendName = backendIndex !== -1 ? argv[backendIndex + 1] : 'local'
    const urlIndex = argv.indexOf('--sandbox-url')
    const tokenIndex = argv.indexOf('--sandbox-token')
    const imageIndex = argv.indexOf('--sandbox-image')
    const image = imageIndex !== -1 ? argv[imageIndex + 1] : undefined
    const roundsIndex = argv.indexOf('--team-rounds')
    let rounds = roundsIndex !== -1 ? Number(argv[roundsIndex + 1]) : 2
    const verifierModelIndex = argv.indexOf('--verifier-model')
    const verifierModel = verifierModelIndex !== -1 ? argv[verifierModelIndex + 1] : undefined
    const plannerModelIndex = argv.indexOf('--planner-model')
    const plannerModel = plannerModelIndex !== -1 ? argv[plannerModelIndex + 1] : undefined

    const specDefaults = {
      workspace: cfg.workspace,
      provider: cfg.provider,
      model: cfg.model,
      mode: cfg.permissionMode,
      sandbox: cfg.sandbox,
      temperature: cfg.temperature,
    }
    // 续跑：读上次团队的 spec.json，换个新 id 再跑一轮（工作区保留上次成果）
    const resumeIndex = argv.indexOf('--team-resume')
    let resumed: { spec: RunSpec; rounds: number; plan: boolean; stamp: string } | null = null
    if (resumeIndex !== -1) {
      const stamp = argv[resumeIndex + 1] ?? 'latest'
      const found = await resolveTeamStamp(cfg.workspace, stamp)
      if (!found) {
        ui.writeLine(ui.red(`  没找到团队报告：${stamp}`))
        process.exitCode = 1
        return
      }
      try {
        const rawSpec = JSON.parse(await readFile(join(found.dir, 'spec.json'), 'utf8')) as Record<string, unknown>
        delete rawSpec.id
        const parsed = parseRunSpec(rawSpec, specDefaults)
        if (!parsed.ok) {
          ui.writeLine(ui.red(`  上次的 spec.json 不合法：${parsed.error}`))
          process.exitCode = 1
          return
        }
        const rawReport = JSON.parse(await readFile(join(found.dir, 'report.json'), 'utf8')) as Record<string, unknown>
        const lastRounds = Array.isArray(rawReport.rounds) ? rawReport.rounds.length : 0
        resumed = {
          spec: parsed.spec,
          rounds: lastRounds > 0 ? Math.max(1, Math.min(5, lastRounds)) : 2,
          plan: (rawReport.plan as { source?: string } | undefined)?.source === 'planner',
          stamp: found.stamp,
        }
        if (roundsIndex === -1) rounds = resumed.rounds
        ui.writeLine(ui.gray(`  续跑自 ${found.stamp}（复用上次的任务与验收命令）`))
      } catch (error) {
        ui.writeLine(ui.red(`  读上次团队报告失败：${error instanceof Error ? error.message : String(error)}`))
        process.exitCode = 1
        return
      }
    }

    let spec
    if (resumed) {
      spec = resumed.spec
    } else if (argv.includes('--run')) {
      const file = argv[argv.indexOf('--run') + 1]
      const specPath = file && existsSync(resolve(process.cwd(), file)) ? resolve(process.cwd(), file) : file ? resolve(cfg.workspace, file) : ''
      const loaded = specPath ? await loadRunSpec(specPath, specDefaults) : { ok: false, error: '--run 后面要跟 spec.json' }
      if (!loaded.ok) {
        ui.writeLine(ui.red(`  ${loaded.error}`))
        process.exitCode = 1
        return
      }
      spec = loaded.spec
    } else {
      const taskIndex = argv.indexOf('--team')
      const task = (argv[taskIndex + 1] ?? '').trim() || positionalOf(argv).join(' ').trim()
      if (!task) {
        ui.writeLine(ui.red('  --team 后面要跟任务描述，例如 --team "把登录页的校验补上"'))
        process.exitCode = 1
        return
      }
      const verify = await suggestVerifyCommands(cfg.workspace)
      if (verify.length === 0) {
        ui.writeLine(ui.yellow('  这个目录里没探测到测试/构建命令，团队无法验收。'))
        ui.writeLine(ui.gray('  用 --run spec.json 显式写 verify 再来。'))
        process.exitCode = 1
        return
      }
      const parsed = parseRunSpec({ task, verify, kind: 'repo-change' }, specDefaults)
      if (!parsed.ok) {
        ui.writeLine(ui.red(`  ${parsed.error}`))
        process.exitCode = 1
        return
      }
      spec = parsed.spec
    }

    if (!cfg.yes && !stdin.isTTY) {
      ui.writeLine(ui.red('  团队模式的执行 agent 需要改文件：非交互环境请加 --yes'))
      process.exitCode = 1
      return
    }

    const makeSandbox = (workspace) =>
      backendName === 'local'
        ? undefined
        : createSandbox({
            backend: backendName,
            workspace,
            url: urlIndex !== -1 ? argv[urlIndex + 1] : undefined,
            token: tokenIndex !== -1 ? argv[tokenIndex + 1] : undefined,
            image,
            limits: { network: 'restricted', ttlSec: 900 },
          })
    let sandbox
    try {
      sandbox = await makeSandbox(cfg.workspace)
    } catch (error) {
      ui.writeLine(ui.red(`  沙箱启动失败：${error instanceof Error ? error.message : String(error)}`))
      process.exitCode = 1
      return
    }
    ui.writeLine()
    ui.writeLine(`  ${ui.bold('mini-harness')} ${ui.gray('团队模式')} · 执行 + 独立验收`)
    ui.writeLine(`  ${ui.gray('任务')} ${spec.task.split('\n')[0]}`)
    ui.writeLine(`  ${ui.gray('轮次上限')} ${Number.isFinite(rounds) && rounds > 0 ? rounds : 2}${sandbox ? ui.gray(` · 沙箱 ${sandbox.backend}`) : ''}`)
    ui.writeLine()
    let report
    try {
      report = await runTeam({
        config: cfg,
        spec,
        rounds: Number.isFinite(rounds) && rounds > 0 ? rounds : 2,
        verifierConfig: verifierModel ? { model: verifierModel } : undefined,
        plannerConfig: plannerModel ? { model: plannerModel } : undefined,
        plan: argv.includes('--team-plan') || Boolean(resumed?.plan),
        review: argv.includes('--no-verifier') ? false : undefined,
        sandbox,
        verifySandboxFactory: backendName === 'local' ? undefined : (workspace) => makeSandbox(workspace),
        onPhase: (message) => ui.writeLine(ui.gray(`  · ${message}`)),
        hooks: {
          onToolStart: (name, summary) => ui.writeLine(ui.gray(`    · ${name} ${summary.slice(0, 60)}`)),
        },
      })
    } finally {
      await sandbox?.dispose().catch(() => undefined)
    }
    for (const line of formatTeamReport(report).split('\n').slice(1)) {
      if (line.trim()) ui.writeLine(`  ${line}`)
    }
    ui.writeLine(ui.gray(`  报告 ${report.reportDir}`))
    ui.writeLine()
    process.exitCode = report.status === 'passed' ? 0 : 1
    return
  }

  // ---------- 并行模式：目录里的 RunSpec 一起跑，各自隔离 ----------
  if (argv.includes('--parallel')) {
    const index = argv.indexOf('--parallel')
    const dir = argv[index + 1]
    if (!dir) {
      ui.writeLine(ui.red('  --parallel 后面要跟目录（里面放 *.json 的 RunSpec）'))
      process.exitCode = 1
      return
    }
    const concurrencyIndex = argv.indexOf('--concurrency')
    const concurrency = concurrencyIndex !== -1 ? Number(argv[concurrencyIndex + 1]) : 3
    const loaded = await loadParallelSpecs(dir, {
      workspace: cfg.workspace,
      provider: cfg.provider,
      model: cfg.model,
      mode: cfg.permissionMode,
      sandbox: cfg.sandbox,
      temperature: cfg.temperature,
    })
    if (loaded.specs.length === 0) {
      ui.writeLine(ui.red(`  没有可跑的 RunSpec：${loaded.errors.join('；') || '目录为空'}`))
      process.exitCode = 1
      return
    }
    for (const error of loaded.errors) ui.writeLine(ui.yellow(`  ⚠ ${error}`))
    ui.writeLine()
    ui.writeLine(`  ${ui.bold('并行执行')} ${loaded.specs.length} 个 Run · 并发 ${Number.isFinite(concurrency) && concurrency > 0 ? concurrency : 3}`)
    ui.writeLine()
    const report = await runParallel(loaded.specs, {
      config: cfg,
      concurrency: Number.isFinite(concurrency) && concurrency > 0 ? concurrency : 3,
      isolate: argv.includes('--no-isolate') ? false : undefined,
      onRunStart: (spec) => ui.writeLine(ui.gray(`  ▶ ${spec.id}`)),
      onRunEnd: (run) => {
        const mark = run.status === 'passed' ? ui.green('✔') : run.status === 'paused' ? ui.yellow('⏸') : ui.red('✖')
        ui.writeLine(`  ${mark} ${run.runId}  ${run.status}  ${ui.gray(`${run.steps} 步 · ${Math.round(run.wallMs / 1000)}s`)}`)
      },
    })
    ui.writeLine()
    for (const line of formatParallelReport(report).split('\n').slice(1)) ui.writeLine(`  ${line}`)
    ui.writeLine(ui.gray(`  报告 .mini-harness/parallel/`))
    ui.writeLine()
    process.exitCode = report.summary.failed + report.summary.errored > 0 ? 1 : 0
    return
  }

  // ---------- Run 模式：可观测、可验证、可恢复的任务执行 ----------
  if (
    argv.includes('--run') ||
    argv.includes('--task') ||
    argv.includes('--resume-run') ||
    argv.includes('--runs') ||
    argv.includes('--verify-only') ||
    argv.includes('--template') ||
    argv.includes('--templates')
  ) {
    const specDefaults = {
      workspace: cfg.workspace,
      provider: cfg.provider,
      model: cfg.model,
      mode: cfg.permissionMode,
      sandbox: cfg.sandbox,
      temperature: cfg.temperature,
    }

    if (argv.includes('--templates')) {
      ui.writeLine()
      for (const line of describeTemplates().split('\n')) ui.writeLine(`  ${line}`)
      ui.writeLine(ui.gray('\n  用法：--task "需求" --template web-static'))
      ui.writeLine()
      return
    }

    if (argv.includes('--runs')) {
      const runs = await listRuns(cfg.workspace)
      if (runs.length === 0) {
        ui.writeLine(ui.gray('  还没有 Run 记录（用 --task "..." 或 --run spec.json 开始）'))
      } else {
        ui.writeLine()
        for (const item of runs) {
          const color = item.status === 'passed' ? ui.green : item.status === 'paused' ? ui.yellow : item.status === 'failed' ? ui.red : ui.gray
          ui.writeLine(`  ${color(item.status.padEnd(8))} ${ui.cyan(item.runId)}  ${ui.gray(item.task.slice(0, 60))}`)
          if (item.reason) ui.writeLine(`           ${ui.gray(item.reason.slice(0, 100))}`)
        }
        ui.writeLine(ui.gray('\n  --resume-run <id> 继续跑；--run spec.json --verify-only 只复核'))
        ui.writeLine()
      }
      return
    }

    let spec
    const resumeRunIndex = argv.indexOf('--resume-run')
    if (resumeRunIndex !== -1) {
      const runId = argv[resumeRunIndex + 1]
      if (!runId) {
        ui.writeLine(ui.red('  --resume-run 后面要跟 run id（先用 --runs 看列表）'))
        process.exitCode = 1
        return
      }
      const store = new RunStore(cfg.workspace, runId)
      const loaded = await store.loadSpec()
      if (!loaded) {
        ui.writeLine(ui.red(`  找不到 run ${runId} 的 spec.json`))
        process.exitCode = 1
        return
      }
      spec = loaded
    } else if (argv.includes('--run')) {
      const file = argv[argv.indexOf('--run') + 1]
      if (!file) {
        ui.writeLine(ui.red('  --run 后面要跟 spec.json 路径'))
        process.exitCode = 1
        return
      }
      // 相对路径先按当前目录找，找不到再按工作目录找
      const fromCwd = isAbsolute(file) ? file : resolve(process.cwd(), file)
      const fromWs = isAbsolute(file) ? file : resolve(cfg.workspace, file)
      const specPath = existsSync(fromCwd) ? fromCwd : fromWs
      const loaded = await loadRunSpec(specPath, specDefaults)
      if (!loaded.ok) {
        ui.writeLine(ui.red(`  ${loaded.error}`))
        process.exitCode = 1
        return
      }
      spec = loaded.spec
    } else {
      const taskIndex = argv.indexOf('--task')
      const task = taskIndex !== -1 ? (argv[taskIndex + 1] ?? '') : positionalOf(argv).join(' ')
      const templateIndex = argv.indexOf('--template')
      const templateName = templateIndex !== -1 ? argv[templateIndex + 1] : undefined
      let kind: 'new-app' | 'repo-change' = 'repo-change'
      let verify = await suggestVerifyCommands(cfg.workspace)
      if (templateName) {
        if (!getTemplate(templateName)) {
          ui.writeLine(ui.red(`  没有这个模板：${templateName}`))
          ui.writeLine(ui.gray(`  可用模板：${templateNames().join(', ')}`))
          process.exitCode = 1
          return
        }
        kind = 'new-app'
        verify = templateVerify(templateName)
      }
      const sources = []
      for (const input of sourceFlagValues()) {
        try {
          sources.push(await resolveGithubSource(input, { token: githubToken }))
        } catch (error) {
          ui.writeLine(ui.red(`  来源 ${input} 解析失败：${error instanceof Error ? error.message : String(error)}`))
          process.exitCode = 1
          return
        }
      }
      const parsed = parseRunSpec(
        { task: task.trim(), verify, kind, template: templateName, sources: sources.length > 0 ? sources : undefined },
        specDefaults,
      )
      if (!parsed.ok) {
        ui.writeLine(ui.red(`  ${parsed.error}`))
        process.exitCode = 1
        return
      }
      spec = parsed.spec
      if (verify.length === 0) {
        ui.writeLine(ui.yellow('  这个目录里没探测到测试/构建命令，Run 无法判定完成。'))
        ui.writeLine(ui.gray('  用 --run spec.json 显式写 verify，例如 {"task":"...","verify":[{"command":"node test.mjs","level":"L1"}]}'))
        process.exitCode = 1
        return
      }
    }

    // 沙箱后端：remote 时把验收命令发到远程沙箱执行
    const backendIndex = argv.indexOf('--sandbox-backend')
    const backendName = backendIndex !== -1 ? argv[backendIndex + 1] : 'local'
    let sandbox
    if (backendName === 'remote') {
      const urlIndex = argv.indexOf('--sandbox-url')
      const tokenIndex = argv.indexOf('--sandbox-token')
      try {
        sandbox = await createSandbox({
          backend: 'remote',
          workspace: spec.workspace,
          url: urlIndex !== -1 ? argv[urlIndex + 1] : undefined,
          token: tokenIndex !== -1 ? argv[tokenIndex + 1] : undefined,
          limits: { network: 'restricted', ttlSec: 900 },
        })
        if (!jsonMode) ui.writeLine(ui.gray(`  沙箱 remote（${sandbox.sandboxId}）`))
      } catch (error) {
        ui.writeLine(ui.red(`  远程沙箱启动失败：${error instanceof Error ? error.message : String(error)}`))
        process.exitCode = 1
        return
      }
    } else if (backendName !== 'local') {
      ui.writeLine(ui.red(`  --sandbox-backend 只支持 local | remote（收到 ${backendName}）`))
      process.exitCode = 1
      return
    }

    // 只复核：不调模型，直接跑验证
    if (argv.includes('--verify-only')) {
      ui.writeLine(ui.gray(`  复核 ${spec.id}：${spec.verify.length} 条命令`))
      const { result } = await verifyOnly({ spec, sandbox })
      if (sandbox) {
        await sandbox.dispose()
        const audits = sandbox.audits()
        ui.writeLine(ui.gray(`  沙箱审计：${audits.filter((item) => item.action === 'exec').length} 条命令 · ${audits.filter((item) => item.action === 'exec' && item.ok === false).length} 条失败`))
      }
      ui.writeLine(result.status === 'passed' ? ui.green('  ✔ 验证通过') : ui.red('  ✖ 验证未通过'))
      ui.writeLine(ui.gray(`  ${summarizeResult(result).split('\n').slice(0, 1).join('')}`))
      process.exitCode = result.status === 'passed' ? 0 : 1
      return
    }

    const confirm = async (question: string): Promise<boolean> => {
      if (cfg.yes) return true
      if (!stdin.isTTY) return false
      ui.writeLine(ui.yellow(`  需要确认：${question}`))
      const rl = createInterface({ input: stdin, output: stdout })
      const answer = await new Promise<string>((done) => rl.question('  允许？(y/N) ', done))
      rl.close()
      return /^y(es)?$/i.test(answer.trim())
    }

    if (!jsonMode) {
      ui.writeLine()
      ui.writeLine(`  ${ui.bold('mini-harness')} ${ui.gray(`run ${spec.id}`)}`)
      ui.writeLine(`  ${ui.gray('任务')} ${spec.task}`)
      ui.writeLine(
        `  ${ui.gray('预算')} ${spec.budget.maxSteps} 步 · ${spec.budget.maxRepairRounds} 轮修复 · ${ui.gray('验证')} ${spec.verify.length} 条`,
      )
      ui.writeLine()
    }

    const hooks = {
      onPhase: (phase: string) => {
        if (!jsonMode) ui.writeLine(ui.gray(`  [${phase}]`))
      },
      onText: jsonMode ? undefined : (chunk: string) => process.stdout.write(chunk),
      onToolStart: jsonMode
        ? undefined
        : (name: string, summary: string) => ui.writeLine(ui.gray(`  · ${name} ${summary.slice(0, 80)}`)),
      onVerifyStart: jsonMode ? undefined : (command: { id: string; command: string }) => ui.writeLine(ui.gray(`  ⟳ ${command.id}: ${command.command}`)),
      onVerifyEnd: jsonMode
        ? undefined
        : (command: { id: string }, item: { verdict: string; exitCode: number | null; durationMs: number }) => {
            const mark = item.verdict === 'pass' ? ui.green('✔') : item.verdict === 'skip' ? ui.gray('–') : ui.red('✖')
            ui.writeLine(`  ${mark} ${command.id}  ${ui.gray(`退出码 ${item.exitCode ?? 'n/a'} · ${item.durationMs}ms`)}`)
          },
      onStall: jsonMode ? undefined : (reasons: string[], attempt: number) => {
        ui.writeLine(ui.yellow(`  ⚠ 无进展（第 ${attempt} 次）：${reasons[0]}`))
      },
      onCheckpoint: jsonMode ? undefined : (state: { id: string }) => ui.writeLine(ui.gray(`  ⚑ 检查点 ${state.id}`)),
      confirm,
    }

    const result =
      resumeRunIndex !== -1
        ? await resumeRun({ config: cfg, spec, tools, hooks, runId: spec.id })
        : await executeRun({ config: cfg, spec, tools, hooks, sandbox })
    if (sandbox) {
      await sandbox.dispose()
      const audits = sandbox.audits()
      if (!jsonMode) {
        ui.writeLine(ui.gray(`  沙箱审计：${audits.filter((item) => item.action === 'exec').length} 条命令 · ${audits.filter((item) => item.action === 'exec' && item.ok === false).length} 条失败 · artifacts/sandbox-audit.json`))
      }
    }

    if (jsonMode) {
      emitJson({ type: 'run_result', result })
    } else {
      ui.writeLine()
      ui.writeLine(result.status === 'passed' ? ui.green('  ✔ 完成（有验证证据）') : ui.red(`  ✖ 未完成：${result.reason}`))
      ui.writeLine(ui.gray(`  步数 ${result.metrics.steps} · 修复 ${result.metrics.repairRounds} 轮 · 无进展 ${result.metrics.stalls} 次`))
      for (const item of result.evidence) {
        const mark = item.verdict === 'pass' ? '✔' : item.verdict === 'skip' ? '–' : '✖'
        ui.writeLine(ui.gray(`  ${mark} [${item.level}] ${item.commandId}  ${item.command}`))
      }
      if (result.checkpoints.length) ui.writeLine(ui.gray(`  检查点 ${result.checkpoints.join(', ')}`))
      ui.writeLine(ui.gray(`  记录 .mini-harness/runs/${result.runId}/`))
      ui.writeLine()
    }
    process.exitCode = result.status === 'passed' ? 0 : result.status === 'paused' ? 2 : 1
    return
  }

  const agent = new Agent(cfg, tools)
  const input = new Input()

  let sessionId = newSessionId()
  let createdAt = new Date().toISOString()
  let warnedContext = false
  let current: AbortController | null = null
  let turnIndex = 0
  const snapshots = new SnapshotStore(cfg.workspace, sessionId)

  if (cfg.resume) {
    try {
      const data = await loadSession(cfg.workspace, cfg.resume)
      agent.messages = data.messages
      sessionId = data.id
      createdAt = data.createdAt
      if (data.model && !argv.includes('--model')) cfg.model = data.model
      if (data.system && !argv.includes('--system')) {
        baseSystem = stripProjectContext(data.system)
        applySystem()
        agent.replaceSystem(cfg.system)
      }
      snapshots.setSession(sessionId)
      await snapshots.load()
      ui.writeLine(ui.gray(`  已恢复会话 ${data.id}（${data.messages.length} 条消息）`))
    } catch (error) {
      ui.writeLine(ui.yellow(`  恢复会话失败：${error instanceof Error ? error.message : String(error)}`))
    }
  }

  if (!jsonMode) {
    ui.banner({
      provider: cfg.provider,
      model: cfg.model,
      toolCount: tools.length,
      workspace: cfg.workspace,
      session: sessionId,
      mode: cfg.permissionMode,
    })
    if (cfg.verbose) {
      ui.writeLine(ui.gray(`  url    ${cfg.url}`))
      ui.writeLine(ui.gray(`  tools  ${tools.map((t) => t.spec.function.name).join(', ') || '(none)'}`))
      ui.writeLine(ui.gray(`  sandbox ${describeSandbox(cfg.sandbox)}`))
      const backend = resolveBackend(cfg)
      const auto = backend.kind === 'none' ? ['a.ts', 'a.py', 'a.rs', 'a.go', 'a.c'].map((f) => detectServer(f, cfg.workspace)).find(Boolean) : null
      ui.writeLine(
        ui.gray(
          `  diag   ${
            backend.kind === 'lsp'
              ? `lsp: ${basename(backend.spec.command)}`
              : backend.kind === 'check'
                ? `check: ${backend.command}`
                : auto
                  ? `自动探测到 ${basename(auto.command)}（按扩展名挑）`
                  : '未配置（写文件后不会自动诊断）'
          }`,
        ),
      )
      ui.writeLine()
    }
    if (projectContext.sources.length > 0) {
      const list = projectContext.sources.map((s) => `${s.path} (${ui.num(s.chars)})`).join(', ')
      ui.writeLine(ui.gray(`  context  ${list}`))
    }
    if (commands.length > 0) {
      ui.writeLine(ui.gray(`  commands ${commands.map((c) => `/${c.name}`).join(' ')}`))
    }
    if (projectContext.sources.length > 0 || commands.length > 0) ui.writeLine()
  } else {
    emitJson({
      type: 'start',
      session: sessionId,
      provider: cfg.provider,
      model: cfg.model,
      cwd: cfg.workspace,
      mode: cfg.permissionMode,
      tools: tools.map((t) => t.spec.function.name),
      context: projectContext.sources.map((s) => s.path),
      commands: commands.map((c) => `/${c.name}`),
    })
  }

  const persist = async (): Promise<void> => {
    try {
      await saveSession(cfg.workspace, {
        version: 1,
        id: sessionId,
        createdAt,
        updatedAt: new Date().toISOString(),
        provider: cfg.provider,
        model: cfg.model,
        system: baseSystem,
        messages: agent.messages,
      })
    } catch (error) {
      ui.writeLine(ui.yellow(`  （会话保存失败：${error instanceof Error ? error.message : String(error)}）`))
    }
  }

  const confirm = async (question: string): Promise<boolean> => {
    if (cfg.yes) return true
    if (jsonMode) {
      emitJson({ type: 'confirm', question, allowed: false })
      return false
    }
    if (!stdin.isTTY) {
      ui.writeLine(ui.gray('  （非交互模式，写操作被拒绝；需要自动批准请加 --yes）'))
      return false
    }
    const lines = question.split('\n')
    ui.writeLine(`${ui.yellow('?')} ${lines[0]}`)
    for (const line of lines.slice(1)) {
      const color = line.startsWith('+') ? ui.green : line.startsWith('-') ? ui.red : ui.gray
      ui.writeLine(`  ${color(line)}`)
    }
    const answer = (await input.next(`  ${ui.gray('[y/N/a=以后都允许]')} `)) ?? ''
    const value = answer.trim().toLowerCase()
    if (value === 'a') {
      cfg.yes = true
      ui.writeLine(ui.gray('  已切换为自动批准'))
      return true
    }
    return value === 'y' || value === 'yes'
  }

  let lastTodoRevision = 0
  const renderTodos = (): void => {
    if (todos.isEmpty) return
    const { total, completed } = todos.counts
    ui.writeLine(ui.gray(`  待办 ${completed}/${total}`))
    todos.items.forEach((item, index) => {
      const mark =
        item.status === 'completed' ? ui.green('●') : item.status === 'in_progress' ? ui.yellow('◐') : ui.gray('○')
      const text = item.status === 'completed' ? ui.gray(item.content) : item.content
      ui.writeLine(`  ${mark} ${ui.gray(`${index + 1}.`)} ${text}`)
    })
    ui.writeLine()
  }

  const run = async (rawText: string): Promise<void> => {
    let text = rawText
    if (cfg.tools) {
      const mention = await expandMentions(cfg.workspace, rawText)
      if (mention.files.length || mention.dirs.length || mention.missing.length) {
        if (jsonMode) {
          emitJson({ type: 'mentions', files: mention.files, dirs: mention.dirs, missing: mention.missing })
        } else {
          const parts: string[] = []
          if (mention.files.length) parts.push(mention.files.join(', '))
          if (mention.dirs.length) parts.push(mention.dirs.map((d) => `${d}/`).join(', '))
          if (mention.missing.length) parts.push(`找不到：${mention.missing.join(', ')}`)
          ui.writeLine(ui.gray(`  📎 ${parts.join(' · ')}`))
        }
        text = mention.text
      }
    }

    const controller = new AbortController()
    current = controller
    const started = Date.now()
    let printedAny = false
    turnIndex++
    const thisTurn = turnIndex

    const events: TurnEvents = {
      onText(chunk) {
        if (jsonMode) {
          emitJson({ type: 'text', text: chunk })
          return
        }
        if (!printedAny) {
          ui.write(ui.green('● '))
          printedAny = true
        }
        ui.write(chunk)
      },
      onToolStart(name, summary, risk) {
        if (jsonMode) {
          emitJson({ type: 'tool_start', name, summary, risk })
          return
        }
        if (printedAny) ui.writeLine()
        printedAny = false
        const label = risk === 'read' ? ui.cyan(name) : risk === 'write' ? ui.yellow(name) : ui.magenta(name)
        ui.writeLine(`${ui.gray('  ⚙')} ${label} ${ui.gray(summary)}`)
      },
      onToolEnd(name, ok, output) {
        if (jsonMode) {
          emitJson({ type: 'tool_end', name, ok, output: output.slice(0, 2000) })
          return
        }
        const first = output.split(/\r?\n/).slice(0, 2).join(' ⏎ ')
        ui.writeLine(`${ui.gray('  ⤷')} ${ok ? ui.gray('ok') : ui.red('err')} ${ui.gray(first.slice(0, 170))}`)
      },
      onStep(step) {
        if (jsonMode) {
          emitJson({ type: 'step', step })
          return
        }
        ui.writeLine(ui.gray('  … 继续'))
      },
      async onBeforeMutate(name, args) {
        const tool = tools.find((t) => t.spec.function.name === name)
        const abs = tool?.pathOf?.(args)
        if (abs) await snapshots.capture(abs, thisTurn)
      },
      onCompact(before, after) {
        if (jsonMode) {
          emitJson({ type: 'compact', tokensBefore: before, tokensAfter: after })
          return
        }
        ui.writeLine(ui.gray(`  ⇣ 上下文自动压缩：约 ${ui.num(before)} → ${ui.num(after)} tokens`))
      },
      onRetry(info) {
        if (jsonMode) {
          emitJson({ type: 'retry', attempt: info.attempt, delayMs: info.delayMs, reason: info.reason })
          return
        }
        ui.writeLine(ui.gray(`  ↻ ${info.reason}，${(info.delayMs / 1000).toFixed(1)}s 后重试（${info.attempt}/${info.maxAttempts}）`))
      },
      confirm,
    }

    try {
      const result = await agent.send(text, events, controller.signal)

      if (jsonMode) {
        emitJson({
          type: 'done',
          text: result.text,
          steps: result.steps,
          aborted: Boolean(result.aborted),
          usage: result.usage ?? null,
          session: sessionId,
          contextTokens: agent.contextTokens,
          todos: todos.items,
          files: snapshots.entries.filter((e) => e.turn === thisTurn).map((e) => e.rel),
        })
        if (result.aborted) process.exitCode = 130
        return
      }

      if (result.aborted) {
        if (printedAny) ui.writeLine()
        ui.writeLine(ui.yellow('  ⏹ 已中断'))
      } else {
        if (printedAny) ui.writeLine()
        const meta = [`${((Date.now() - started) / 1000).toFixed(1)}s`, `${result.steps} 步`]
        if (result.usage?.prompt_tokens) meta.push(`in ${result.usage.prompt_tokens}`)
        if (result.usage?.completion_tokens) meta.push(`out ${result.usage.completion_tokens}`)
        meta.push(`ctx ~${ui.num(agent.contextTokens)}`)
        ui.writeLine(ui.gray(`  ${meta.join(' · ')}`))
      }
      ui.writeLine()

      if (snapshots.has(thisTurn)) {
        const count = snapshots.entries.filter((e) => e.turn === thisTurn).length
        ui.writeLine(ui.gray(`  已快照 ${count} 个文件（/undo 回滚 · /diff 查看）`))
      }

      if (todos.revision !== lastTodoRevision) {
        lastTodoRevision = todos.revision
        renderTodos()
      }

      if (!warnedContext && agent.contextTokens > cfg.contextLimit * CTX_WARN_RATIO) {
        warnedContext = true
        const hint = cfg.autoCompact ? '已经接近自动压缩阈值。' : '可以 /compact 压缩，或 /clear 重开。'
        ui.writeLine(ui.yellow(`  上下文约 ${ui.num(agent.contextTokens)} tokens，上限约 ${ui.num(cfg.contextLimit)}。${hint}`))
        ui.writeLine()
      }
    } catch (error) {
      if (jsonMode) {
        emitJson({ type: 'error', message: error instanceof Error ? error.message : String(error) })
        process.exitCode = 1
        return
      }
      if (printedAny) ui.writeLine()
      ui.writeLine(ui.red(`✖ ${error instanceof Error ? error.message : String(error)}`))
      ui.writeLine()
    } finally {
      current = null
      await persist()
    }
  }

  const compact = async (): Promise<void> => {
    const before = agent.contextTokens
    if (agent.messages.length <= 3) {
      ui.writeLine(ui.gray('  历史太短，不需要压缩'))
      return
    }

    ui.writeLine(ui.gray('  正在压缩上下文…'))
    try {
      const summary = await summarize(cfg, agent.messages)
      agent.compactTo(summary)
      await persist()
      ui.writeLine(ui.gray(`  已压缩：约 ${ui.num(before)} → ${ui.num(agent.contextTokens)} tokens`))
    } catch (error) {
      ui.writeLine(ui.red(`  压缩失败：${error instanceof Error ? error.message : String(error)}`))
    }
    ui.writeLine()
  }

  const showSessions = async (): Promise<void> => {
    const metas = await listSessions(cfg.workspace)
    if (metas.length === 0) {
      ui.writeLine(ui.gray('  还没有历史会话'))
      return
    }
    ui.writeLine()
    for (const meta of metas.slice(0, 15)) {
      const active = meta.id === sessionId ? ui.green('●') : ' '
      ui.writeLine(`  ${active} ${ui.cyan(meta.id)}  ${ui.gray(`${meta.messages} 条 · ${meta.model}`)}`)
      ui.writeLine(`    ${ui.gray(meta.preview)}`)
    }
    ui.writeLine(ui.gray('\n  /resume <id> 或 /resume last 恢复'))
    ui.writeLine()
  }

  const oneShot = positionalOf(argv).join(' ').trim()
  if (oneShot) {
    await run(oneShot)
    input.close()
    return
  }

  if (jsonMode) {
    emitJson({
      type: 'error',
      message: '--json 需要提供一个提示词，例如：node src/main.ts --json "读一下 package.json"',
    })
    process.exitCode = 1
    input.close()
    return
  }

  const onSigint = (): void => {
    if (current) {
      current.abort()
      return
    }
    ui.writeLine()
    ui.writeLine(ui.gray('bye'))
    input.close()
    process.exit(0)
  }
  process.on('SIGINT', onSigint)
  input.rl.on('SIGINT', onSigint)

  for (;;) {
    let line = await input.next(ui.blue('› '))
    if (line === null) break

    // 行尾反斜杠 = 继续输入下一行（多行提示词）
    let buffer = line
    while (buffer.trimEnd().endsWith('\\')) {
      buffer = buffer.trimEnd().slice(0, -1)
      const more = await input.next(ui.gray('  … '))
      if (more === null) break
      buffer += `\n${more}`
    }
    line = buffer

    const text = line.trim()
    if (!text) continue

    if (text.startsWith('/')) {
      const cmd = text.split(/\s+/)[0]
      const arg = text.slice(cmd.length).trim()

      if (cmd === '/exit' || cmd === '/quit') break

      if (cmd === '/help') {
        ui.writeLine()
        ui.writeLine(HELP)
        ui.writeLine()
        continue
      }
      if (cmd === '/clear') {
        agent.reset()
        sessionId = newSessionId()
        createdAt = new Date().toISOString()
        warnedContext = false
        snapshots.setSession(sessionId)
        await persist()
        ui.writeLine(ui.gray(`  历史已清空，新会话 ${sessionId}`))
        continue
      }
      if (cmd === '/compact') {
        await compact()
        continue
      }
      if (cmd === '/cost') {
        ui.writeLine(
          ui.gray(
            `  本会话：${agent.totals.turns} 轮，in ${agent.totals.prompt} / out ${agent.totals.completion} tokens，当前上下文约 ${ui.num(agent.contextTokens)} tokens`,
          ),
        )
        continue
      }
      if (cmd === '/todos') {
        if (todos.isEmpty) ui.writeLine(ui.gray('  还没有待办。让模型拆任务时会自动创建。'))
        else renderTodos()
        continue
      }
      if (cmd === '/undo') {
        const result = await snapshots.undo()
        if (result.turn === -1) {
          ui.writeLine(ui.gray('  没有可回滚的快照'))
        } else {
          const parts: string[] = []
          if (result.restored.length) parts.push(`还原 ${result.restored.length} 个：${result.restored.join(', ')}`)
          if (result.deleted.length) parts.push(`删除 ${result.deleted.length} 个新建文件：${result.deleted.join(', ')}`)
          ui.writeLine(
            parts.length
              ? ui.green(`  已回滚第 ${result.turn} 回合：${parts.join('；')}`)
              : ui.gray(`  第 ${result.turn} 回合没有可还原的改动`),
          )
        }
        await persist()
        continue
      }
      if (cmd === '/diff') {
        const items = await snapshots.diffOf()
        if (items.length === 0) {
          ui.writeLine(ui.gray('  最近一回合没有文件改动'))
          continue
        }
        ui.writeLine()
        for (const item of items) {
          ui.writeLine(`  ${ui.cyan(item.rel)}`)
          for (const line of item.diff.split('\n')) {
            const color = line.startsWith('+') ? ui.green : line.startsWith('-') ? ui.red : ui.gray
            ui.writeLine(`  ${color(line)}`)
          }
        }
        ui.writeLine()
        continue
      }
      if (cmd === '/diag' || cmd === '/diagnostics') {
        ui.writeLine(ui.gray('  正在检查…'))
        if (arg) {
          const abs = isAbsolute(arg) ? arg : resolve(cfg.workspace, arg)
          const result = await diagnoseFiles(cfg, [abs])
          ui.writeLine(result.ok ? result.report : result.report || '  没有可用的诊断后端（装语言服务器，或配置 check 命令）')
        } else {
          const result = await diagnoseProject(cfg)
          ui.writeLine(result.ok ? result.report : result.report || '  全项目检查需要配置 check 命令；也可以 /diag <文件>')
        }
        ui.writeLine()
        continue
      }
      if (cmd === '/sandbox') {
        if (!arg) {
          ui.writeLine(ui.gray(`  当前沙箱：${describeSandbox(cfg.sandbox)}`))
          ui.writeLine(ui.gray('  可切换：/sandbox off | standard | strict'))
          ui.writeLine(ui.gray(`  写入边界：${cfg.allowOutsideWrites ? '允许写到工作目录之外' : '只允许工作目录内'}`))
          continue
        }
        if (arg === 'off' || arg === 'standard' || arg === 'strict') {
          cfg.sandbox = arg
          ui.writeLine(ui.gray(`  沙箱已切换为：${describeSandbox(cfg.sandbox)}`))
        } else {
          ui.writeLine(ui.gray('  用法：/sandbox off | standard | strict'))
        }
        continue
      }
      if (cmd === '/model') {
        if (!arg) {
          ui.writeLine(ui.gray(`  当前模型：${cfg.model}`))
          continue
        }
        cfg.model = arg
        ui.writeLine(ui.gray(`  模型已切换为 ${arg}`))
        continue
      }
      if (cmd === '/system') {
        if (!arg) {
          ui.writeLine(ui.gray(`  当前系统提示词：${baseSystem}`))
          continue
        }
        baseSystem = arg
        applySystem()
        agent.reset()
        await persist()
        ui.writeLine(ui.gray('  系统提示词已更新，历史已清空'))
        continue
      }
      if (cmd === '/commands') {
        ui.writeLine()
        if (commands.length === 0) {
          ui.writeLine(ui.gray('  （没有自定义命令）'))
          ui.writeLine(ui.gray('  在 .mini-harness/commands/ 下放 <名字>.md 即可，内容就是发给模型的提示词'))
        }
        for (const c of commands) {
          ui.writeLine(`  ${ui.cyan(`/${c.name}`.padEnd(14))} ${ui.gray(c.description)}`)
        }
        ui.writeLine()
        continue
      }
      if (cmd === '/tools') {
        ui.writeLine()
        if (tools.length === 0) ui.writeLine(ui.gray('  （未启用工具）'))
        for (const t of tools) {
          const tag = t.risk === 'read' ? ui.gray('读') : t.risk === 'write' ? ui.yellow('写') : ui.magenta('行')
          ui.writeLine(`  ${tag} ${ui.cyan(t.spec.function.name.padEnd(12))} ${ui.gray(t.spec.function.description)}`)
        }
        if (!cfg.allowShell) ui.writeLine(ui.gray('\n  run_command 需要 --allow-shell 才开启'))
        ui.writeLine()
        continue
      }
      if (cmd === '/permissions') {
        if (arg && MODES.includes(arg as PermissionMode)) {
          cfg.permissionMode = arg as PermissionMode
          ui.writeLine(ui.gray(`  权限模式已切换为 ${arg}（${describeMode(cfg.permissionMode)}）`))
          continue
        }
        ui.writeLine()
        ui.writeLine(`  ${ui.gray('模式')} ${ui.magenta(cfg.permissionMode)}  ${ui.gray(describeMode(cfg.permissionMode))}`)
        const show = (label: string, list: string[]) => {
          if (list.length === 0) return
          ui.writeLine(`  ${ui.gray(label)} ${list.join(', ')}`)
        }
        show('允许路径', cfg.rules.allowPaths)
        show('禁止路径', cfg.rules.denyPaths)
        show('允许命令', cfg.rules.allowCommands)
        show('拦截命令', cfg.rules.denyCommands)
        show('允许工具', cfg.rules.allowTools)
        show('禁止工具', cfg.rules.denyTools)
        ui.writeLine(ui.gray('\n  /permissions <read-only|ask|auto|yolo> 切换模式'))
        ui.writeLine(ui.gray('  规则写在 .mini-harness/config.json 的 permissions 里'))
        ui.writeLine()
        continue
      }
      if (cmd === '/sessions') {
        await showSessions()
        continue
      }
      if (cmd === '/resume') {
        if (!arg) {
          ui.writeLine(ui.gray('  用法：/resume <id|last>'))
          continue
        }
        try {
          const data = await loadSession(cfg.workspace, arg)
          agent.messages = data.messages
          sessionId = data.id
          createdAt = data.createdAt
          if (data.model) cfg.model = data.model
          if (data.system) {
            baseSystem = stripProjectContext(data.system)
            applySystem()
            agent.replaceSystem(cfg.system)
          }
          ui.writeLine(ui.gray(`  已恢复 ${data.id}（${data.messages.length} 条消息，模型 ${cfg.model}）`))
        } catch (error) {
          ui.writeLine(ui.red(`  ${error instanceof Error ? error.message : String(error)}`))
        }
        continue
      }
      if (cmd === '/save') {
        await persist()
        ui.writeLine(ui.gray(`  已保存 ${sessionId}`))
        continue
      }
      const custom = findCommand(commands, cmd)
      if (custom) {
        ui.writeLine(ui.gray(`  ⚡ /${custom.name}`))
        await run(expandCommand(custom, arg))
        continue
      }
      ui.writeLine(ui.gray(`  未知命令 ${cmd}，试试 /help`))
      continue
    }

    await run(text)
  }

  input.close()
  process.exitCode = 0
}

main().catch((error) => {
  ui.writeLine(ui.red(`致命错误：${error instanceof Error ? error.stack ?? error.message : String(error)}`))
  process.exitCode = 1
})
