import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readFile, readdir, stat } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import { basename, extname, isAbsolute, join, resolve } from 'node:path'
import { Agent } from './agent.ts'
import type { TurnEvents } from './agent.ts'
import type { Config } from './config.ts'
import { diagnoseFiles, resolveBackend } from './diagnostics.ts'
import type { ChatOptions, ChatResult, Message } from './llm.ts'
import { MODES } from './permissions.ts'
import type { PermissionMode } from './permissions.ts'
import { isSandboxMode } from './sandbox.ts'
import {
  applyToConfig,
  listModels,
  loadSettings,
  maskKey,
  normalizeSettings,
  presetOf,
  PRESETS,
  saveSettings,
  settingsFile,
  settingsView,
  testConnection,
} from './providers.ts'
import type { StoredSettings } from './providers.ts'
import { listSessions, loadSession, newSessionId, saveSession } from './session.ts'
import { SnapshotStore } from './snapshot.ts'
import { createTaskTool } from './subagent.ts'
import { createTools, relFromWorkspace } from './tools.ts'
import { TodoStore } from './todo.ts'
import type { TodoItem } from './todo.ts'
import { RunStore, listRuns, parseRunSpec } from './run.ts'
import type { Evidence, RunResult, RunSpec } from './run.ts'
import { executeRun, resumeRun, suggestVerifyCommands, verifyOnly } from './runloop.ts'
import { newTeamId, runTeam } from './team.ts'
import { WORKFLOW_STAGES, workflowView } from './workflow.ts'
import type { RunHooks } from './runloop.ts'
import { TEMPLATES, templateVerify } from './template.ts'

export interface UiItem {
  kind: 'user' | 'assistant' | 'tool' | 'note' | 'error'
  text?: string
  id?: string
  name?: string
  summary?: string
  risk?: string
  ok?: boolean | null
  output?: string
}

export interface WebOptions {
  config: Config
  /** 静态文件目录，默认仓库根下的 web/ */
  webDir?: string
  port?: number
  host?: string
  /** 测试注入：替换模型调用 */
  chat?: (options: ChatOptions) => Promise<ChatResult>
  /** 是否自动打开浏览器 */
  open?: boolean
  /** 测试注入：设置文件路径（默认用户目录下的 settings.json） */
  settingsPath?: string
}

export interface WebHandle {
  url: string
  port: number
  server: Server
  close(): Promise<void>
}

const STATIC_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
}

const MAX_BODY = 2 * 1024 * 1024
const MAX_FILE_CHARS = 200_000
const HIDDEN_DIRS = new Set(['node_modules', '.git', '.mini-harness', 'dist', 'build', 'target', '.next'])

function json(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  })
  res.end(body)
}

function markdown(res: ServerResponse, body: string, filename: string): void {
  res.writeHead(200, {
    'content-type': 'text/markdown; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'content-disposition': `attachment; filename="${filename}"`,
    'cache-control': 'no-store',
  })
  res.end(body)
}

function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((done, fail) => {
    let size = 0
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > MAX_BODY) {
        fail(new Error('请求体太大'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim()
      if (!text) return done({})
      try {
        const parsed = JSON.parse(text)
        done(parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {})
      } catch {
        fail(new Error('请求体不是合法 JSON'))
      }
    })
    req.on('error', fail)
  })
}

/**
 * 本地单用户 Web 界面。只监听回环地址，没有鉴权——它的安全边界就是「本机」。
 */
export async function startWeb(options: WebOptions): Promise<WebHandle> {
  const { config } = options
  const webDir = options.webDir ?? resolve(import.meta.dirname, '..', 'web')
  const host = options.host ?? '127.0.0.1'
  const settingsPath = options.settingsPath ?? settingsFile()
  let settings: StoredSettings = loadSettings(settingsPath)

  /** 界面里填的 key 优先，其次是已存的、最后是环境变量。 */
  const effectiveKey = (input?: unknown): string => {
    if (typeof input === 'string' && input.trim()) return input.trim()
    if (settings.apiKey) return settings.apiKey
    return (
      process.env.MINI_HARNESS_API_KEY ??
      process.env.DEEPSEEK_API_KEY ??
      process.env.OPENAI_API_KEY ??
      ''
    )
  }

  const settingsPayload = () => ({
    view: settingsView(settings, config, settingsPath),
    presets: PRESETS,
    state: stateOf(),
  })

  const todos = new TodoStore()
  const diagnose = async (paths: string[]): Promise<string> => {
    try {
      const result = await diagnoseFiles(config, paths)
      return result.report
    } catch {
      return ''
    }
  }

  const buildTools = () => {
    const list = config.tools ? createTools(config, { todos, diagnose }) : []
    if (config.tools) list.push(createTaskTool(config))
    return list
  }

  let tools = buildTools()
  let agent = new Agent(config, tools, undefined, options.chat ? { chat: options.chat } : {})
  let sessionId = newSessionId()
  let snapshots = new SnapshotStore(config.workspace, sessionId)
  snapshots.setSession(sessionId)
  let turnIndex = 0
  let items: UiItem[] = []
  let busy = false
  let controller: AbortController | null = null
  let permissionSeq = 0
  const pending = new Map<string, (allow: boolean) => void>()
  /** 待批准请求的文案，页面刷新后要能恢复弹窗，否则会卡死在这一步 */
  const pendingText = new Map<string, string>()
  const clients = new Set<ServerResponse>()

  const broadcast = (payload: unknown): void => {
    const frame = `data: ${JSON.stringify(payload)}\n\n`
    for (const client of clients) {
      try {
        client.write(frame)
      } catch {
        clients.delete(client)
      }
    }
  }

  const stateOf = () => {
    const backend = resolveBackend(config)
    const preset = presetOf(config.provider)
    return {
      version: '0.18.1',
      workspace: config.workspace,
      session: sessionId,
      model: config.model,
      provider: config.provider,
      providerName: preset?.name ?? config.provider,
      permissionMode: config.permissionMode,
      sandbox: config.sandbox,
      tools: tools.map((t) => ({ name: t.spec.function.name, risk: t.risk, summary: t.spec.function.description ?? '' })),
      diag: backend.kind === 'lsp' ? backend.spec.command : backend.kind === 'check' ? backend.command : null,
      todos: todos.items,
      totals: agent.totals,
      contextTokens: agent.contextTokens,
      contextLimit: config.contextLimit,
      busy,
      modes: MODES,
      hasKey: config.provider === 'mock' || Boolean(config.apiKey),
      keyMask: config.provider === 'mock' ? '' : maskKey(config.apiKey),
      run: runView(),
      team: teamView(),
      workflow: workflowView({ run: runState, team: teamState }),
      pendingPermission: pendingText.size > 0 ? { id: [...pendingText.keys()][0], question: [...pendingText.values()][0] } : null,
    }
  }

  const pushItem = (item: UiItem): UiItem => {
    items.push(item)
    return item
  }

  const findToolItem = (id: string | undefined): UiItem | undefined => {
    if (!id) return undefined
    for (let i = items.length - 1; i >= 0; i--) {
      if (items[i].kind === 'tool' && items[i].id === id) return items[i]
    }
    return undefined
  }

  const askPermission = (question: string): Promise<boolean> => {
    const id = `p${++permissionSeq}`
    return new Promise<boolean>((done) => {
      pending.set(id, done)
      pendingText.set(id, question)
      broadcast({ type: 'permission', id, question })
    })
  }

  const persist = async (): Promise<void> => {
    try {
      await saveSession(config.workspace, {
        version: 1,
        id: sessionId,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        provider: config.provider,
        model: config.model,
        system: config.system,
        messages: agent.messages,
      })
    } catch {
      /* 存盘失败不影响对话 */
    }
  }

  const runTurn = async (text: string): Promise<void> => {
    busy = true
    turnIndex++
    controller = new AbortController()
    pushItem({ kind: 'user', text })
    broadcast({ type: 'turn_start', turn: turnIndex })
    broadcast({ type: 'user', text })

    let assistant: UiItem | null = null
    const events: TurnEvents = {
      onText(delta) {
        if (!assistant) {
          assistant = pushItem({ kind: 'assistant', text: '' })
        }
        assistant.text = `${assistant.text ?? ''}${delta}`
        broadcast({ type: 'text', delta })
      },
      onToolStart(name, summary, risk, id) {
        assistant = null
        pushItem({ kind: 'tool', id, name, summary, risk, ok: null, output: '' })
        broadcast({ type: 'tool_start', id, name, summary, risk })
      },
      onToolEnd(name, ok, output, id) {
        const item = findToolItem(id)
        if (item) {
          item.ok = ok
          item.output = output
        }
        broadcast({ type: 'tool_end', id, name, ok, output })
      },
      onStep(step) {
        broadcast({ type: 'step', step })
      },
      onCompact(before, after) {
        pushItem({ kind: 'note', text: `已压缩上下文：${before} → ${after} tokens` })
        broadcast({ type: 'compact', before, after })
      },
      onRetry(info) {
        broadcast({ type: 'retry', ...info })
      },
      async onBeforeMutate(name, args) {
        const tool = tools.find((t) => t.spec.function.name === name)
        const abs = tool?.pathOf?.(args)
        if (abs) await snapshots.capture(abs, turnIndex)
      },
      confirm: askPermission,
    }

    try {
      const result = await agent.send(text, events, controller.signal)
      const diffs = await snapshots.diffOf(turnIndex).catch(() => [])
      if (diffs.length > 0) {
        pushItem({ kind: 'note', text: `本回合改了 ${diffs.length} 个文件` })
        broadcast({ type: 'diff', items: diffs, turn: turnIndex })
      }
      broadcast({ type: 'todos', items: todos.items })
      broadcast({
        type: 'turn_end',
        text: result.text,
        steps: result.steps,
        usage: result.usage,
        totals: agent.totals,
        aborted: Boolean(result.aborted),
      })
      await persist()
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      pushItem({ kind: 'error', text: message })
      broadcast({ type: 'error', message })
    } finally {
      busy = false
      controller = null
      // 兜底：把没回应的权限请求全部按拒绝处理
      for (const [id, done] of pending) {
        pending.delete(id)
        pendingText.delete(id)
        done(false)
        broadcast({ type: 'permission_done', id, allow: false })
      }
    }
  }

  const rebuildItems = (messages: Message[]): UiItem[] => {
    const out: UiItem[] = []
    for (const message of messages) {
      if (message.role === 'user') {
        out.push({ kind: 'user', text: typeof message.content === 'string' ? message.content : '' })
      } else if (message.role === 'assistant') {
        if (message.content) out.push({ kind: 'assistant', text: message.content })
        for (const call of message.tool_calls ?? []) {
          out.push({ kind: 'tool', id: call.id, name: call.function.name, summary: '', risk: 'read', ok: null, output: '' })
        }
      } else if (message.role === 'tool') {
        const item = [...out].reverse().find((i) => i.kind === 'tool' && i.id === message.tool_call_id)
        if (item) {
          item.ok = true
          item.output = String(message.content ?? '')
        }
      }
    }
    return out
  }

  const switchSession = async (idOrLast: string): Promise<void> => {
    if (idOrLast === 'last') {
      const list = await listSessions(config.workspace)
      if (list.length === 0) throw new Error('没有可恢复的会话')
      idOrLast = list[0].id
    }
    const data = await loadSession(config.workspace, idOrLast)
    sessionId = data.id
    snapshots = new SnapshotStore(config.workspace, sessionId)
    snapshots.setSession(sessionId)
    await snapshots.load()
    const knownTurns = snapshots.turns()
    tools = buildTools()
    agent = new Agent(config, tools, data.messages, options.chat ? { chat: options.chat } : {})
    items = rebuildItems(data.messages)
    turnIndex = knownTurns.length > 0 ? Math.max(...knownTurns) : 1
    broadcast({ type: 'snapshot', items, state: stateOf() })
  }

  const startNewSession = (): void => {
    sessionId = newSessionId()
    snapshots = new SnapshotStore(config.workspace, sessionId)
    snapshots.setSession(sessionId)
    tools = buildTools()
    agent = new Agent(config, tools, undefined, options.chat ? { chat: options.chat } : {})
    items = []
    turnIndex = 0
    broadcast({ type: 'snapshot', items, state: stateOf() })
  }

  const serveStatic = async (res: ServerResponse, pathname: string): Promise<boolean> => {
    const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '')
    const abs = resolve(webDir, rel)
    if (!abs.startsWith(resolve(webDir))) return false
    const type = STATIC_TYPES[extname(abs).toLowerCase()]
    if (!type) return false
    try {
      const body = await readFile(abs)
      res.writeHead(200, { 'content-type': type, 'content-length': body.length, 'cache-control': 'no-cache' })
      res.end(body)
      return true
    } catch {
      return false
    }
  }

  const listDir = async (relPath: string): Promise<Array<{ name: string; dir: boolean; size: number }>> => {
    const abs = resolve(config.workspace, relPath || '.')
    if (!abs.startsWith(resolve(config.workspace))) throw new Error('路径越界')
    const entries = await readdir(abs, { withFileTypes: true })
    const out: Array<{ name: string; dir: boolean; size: number }> = []
    for (const entry of entries) {
      if (entry.name.startsWith('.') && entry.name !== '.env.example') continue
      if (entry.isDirectory() && HIDDEN_DIRS.has(entry.name)) continue
      const info = entry.isFile() ? await stat(join(abs, entry.name)).catch(() => null) : null
      out.push({ name: entry.name, dir: entry.isDirectory(), size: info?.size ?? 0 })
    }
    return out.sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name) : a.dir ? -1 : 1))
  }

  // ---------- Run：任务执行、验证证据、检查点 ----------
  interface RunStateView {
    id: string
    task: string
    status: 'running' | 'passed' | 'failed' | 'paused' | 'aborted'
    phase: string
    steps: number
    repairRounds: number
    stalls: number
    evidence: Evidence[]
    gate: { passed: boolean; blocking: string[]; regressions: string[] } | null
    checkpoints: string[]
    log: string[]
    startedAt: string
    endedAt?: string
    reason?: string
  }

  let runState: RunStateView | null = null
  let runBusy = false
  let runAbort: AbortController | null = null

  const runSpecDefaults = () => ({
    workspace: config.workspace,
    provider: config.provider,
    model: config.model,
    mode: config.permissionMode,
    sandbox: config.sandbox,
    temperature: config.temperature,
  })

  const runView = () => runState

  const newRunView = (spec: RunSpec): RunStateView => ({
    id: spec.id,
    task: spec.task,
    status: 'running',
    phase: 'prepare',
    steps: 0,
    repairRounds: 0,
    stalls: 0,
    evidence: [],
    gate: null,
    checkpoints: [],
    log: [],
    startedAt: new Date().toISOString(),
  })

  const patchRun = (patch: Partial<RunStateView>): void => {
    if (!runState) return
    Object.assign(runState, patch)
    broadcast({ type: 'run', run: runState, workflow: currentWorkflow() })
  }

  const logRun = (line: string): void => {
    if (!runState) return
    runState.log.push(`${new Date().toLocaleTimeString('zh-CN', { hour12: false })}  ${line}`)
    if (runState.log.length > 300) runState.log.shift()
    broadcast({ type: 'run', run: runState, workflow: currentWorkflow() })
  }

  const runHooks = (): RunHooks => ({
    onPhase: (phase) => {
      patchRun({ phase })
      logRun(`阶段 ${phase}`)
    },
    onToolStart: (name, summary) => logRun(`· ${name} ${summary.slice(0, 90)}`),
    onVerifyStart: (command) => logRun(`⟳ 验证 ${command.id}：${command.command}`),
    onVerifyEnd: (command, item) => {
      const mark = item.verdict === 'pass' ? '✔' : item.verdict === 'skip' ? '–' : '✖'
      logRun(`${mark} ${command.id} 退出码 ${item.exitCode ?? 'n/a'} · ${item.durationMs}ms`)
    },
    onEvidence: (evidence, gate) => {
      patchRun({
        evidence,
        gate: {
          passed: gate.passed,
          blocking: gate.blocking.map((item) => item.commandId),
          regressions: gate.regressions.map((item) => item.commandId),
        },
      })
    },
    onStall: (reasons, attempt) => logRun(`⚠ 无进展（第 ${attempt} 次）：${reasons[0]}`),
    onCheckpoint: (state) => {
      if (runState) patchRun({ checkpoints: [...runState.checkpoints, state.id] })
      logRun(`⚑ 检查点 ${state.id}`)
    },
    confirm: (question) => (config.yes ? Promise.resolve(true) : askPermission(question)),
  })

  const finishRun = async (runner: () => Promise<RunResult>): Promise<void> => {
    try {
      const result = await runner()
      if (runState) {
        patchRun({
          status: result.status,
          phase: result.phase,
          steps: result.metrics.steps,
          repairRounds: result.metrics.repairRounds,
          stalls: result.metrics.stalls,
          evidence: result.evidence,
          checkpoints: result.checkpoints,
          endedAt: result.endedAt,
          reason: result.reason,
        })
      }
      logRun(result.status === 'passed' ? '✔ 完成（有验证证据）' : `✖ 结束：${result.reason}`)
      broadcast({ type: 'note', text: result.status === 'passed' ? `Run 完成：${result.runId}` : `Run ${result.status}：${result.reason}` })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      patchRun({ status: 'failed', reason: message, endedAt: new Date().toISOString() })
      logRun(`✖ 执行出错：${message}`)
    } finally {
      runBusy = false
      runAbort = null
    }
  }

  /** 从请求体构造 RunSpec：startRun 和 startTeam 共用同一套校验。 */
  const buildSpec = async (body: Record<string, unknown>): Promise<{ spec: RunSpec } | { error: string }> => {
    if (body.spec && typeof body.spec === 'object') {
      const parsed = parseRunSpec(body.spec, runSpecDefaults())
      return parsed.ok ? { spec: parsed.spec } : { error: parsed.error }
    }
    const task = typeof body.task === 'string' ? body.task.trim() : ''
    if (!task) return { error: '缺少 task（要做什么）' }
    const template = typeof body.template === 'string' && body.template ? body.template : undefined
    if (template && !TEMPLATES.some((item) => item.name === template)) {
      return { error: `没有这个模板：${template}` }
    }
    let verifyInput: unknown[] = Array.isArray(body.verify) ? body.verify : []
    if (verifyInput.length === 0 && template) verifyInput = templateVerify(template)
    if (verifyInput.length === 0) verifyInput = await suggestVerifyCommands(config.workspace)
    if (verifyInput.length === 0) {
      return { error: '这个目录里没探测到测试/构建命令，请在 verify 里写明验收命令' }
    }
    const parsed = parseRunSpec(
      {
        task,
        verify: verifyInput,
        kind: body.kind ?? (template ? 'new-app' : 'repo-change'),
        template,
        budget: body.budget,
        acceptance: body.acceptance,
      },
      runSpecDefaults(),
    )
    return parsed.ok ? { spec: parsed.spec } : { error: parsed.error }
  }

  // ---------- 团队：规划 + 执行 + 独立验收 ----------
  interface TeamStateView {
    id: string
    task: string
    status: 'running' | 'passed' | 'failed' | 'aborted'
    phase: string
    planSummary: string
    subtasks: number
    board: { id: string; title: string; status: string; runStatus?: string; steps?: number }[]
    rounds: number
    lastReasons: string[]
    log: string[]
    startedAt: string
    endedAt?: string
    reason?: string
    reportDir?: string
  }

  let teamState: TeamStateView | null = null
  let teamBusy = false
  let teamAbort: AbortController | null = null

  const teamView = () => teamState
  const currentWorkflow = () => workflowView({ run: runState, team: teamState })

  const patchTeam = (patch: Partial<TeamStateView>): void => {
    if (!teamState) return
    Object.assign(teamState, patch)
    broadcast({ type: 'team', team: teamState, workflow: currentWorkflow() })
  }

  const logTeam = (line: string): void => {
    if (!teamState) return
    teamState.log.push(`${new Date().toLocaleTimeString('zh-CN', { hour12: false })}  ${line}`)
    if (teamState.log.length > 300) teamState.log.shift()
    broadcast({ type: 'team', team: teamState, workflow: currentWorkflow() })
  }

  /** 团队历史：读 .mini-harness/team 下每个子目录的 report.json（新的在前）。 */
  const listTeamReports = async (limit = 20): Promise<Record<string, unknown>[]> => {
    const dir = join(config.workspace, '.mini-harness', 'team')
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return []
    }
    const stamps = entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort()
      .reverse()
      .slice(0, limit)
    const out: Record<string, unknown>[] = []
    for (const stamp of stamps) {
      try {
        const raw = JSON.parse(await readFile(join(dir, stamp, 'report.json'), 'utf8')) as Record<string, unknown>
        out.push({
          id: stamp,
          status: raw.status,
          task: raw.task,
          reason: raw.reason,
          rounds: Array.isArray(raw.rounds) ? raw.rounds.length : 0,
          wallMs: raw.wallMs,
          plan: raw.plan,
          board: raw.board,
          reportDir: raw.reportDir,
        })
      } catch {
        /* 坏报告跳过 */
      }
    }
    return out
  }

  const finishTeam = async (runner: () => Promise<{ status: string; reason: string; reportDir: string }>): Promise<void> => {
    try {
      const report = await runner()
      patchTeam({
        // id 用报告目录名：导出 / 续跑 / 历史点开都靠它
        id: basename(report.reportDir),
        status: report.status === 'passed' ? 'passed' : 'failed',
        phase: 'done',
        endedAt: new Date().toISOString(),
        reason: report.reason,
        reportDir: report.reportDir,
      })
      logTeam(report.status === 'passed' ? `✔ 团队通过：${report.reportDir}` : `✖ 团队未通过：${report.reason}`)
      broadcast({ type: 'note', text: report.status === 'passed' ? '团队任务通过验收' : `团队任务未通过：${report.reason}` })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      patchTeam({ status: 'failed', phase: 'error', endedAt: new Date().toISOString(), reason: message })
      logTeam(`✖ 团队执行出错：${message}`)
    } finally {
      teamBusy = false
      teamAbort = null
    }
  }

  const startTeam = async (body: Record<string, unknown>): Promise<{ status: number; payload: Record<string, unknown> }> => {
    if (teamBusy) return { status: 409, payload: { error: '已有团队任务在跑，先等它结束或中止' } }
    const built = await buildSpec(body)
    if ('error' in built) return { status: 400, payload: { error: built.error } }
    const spec = built.spec
    const roundsInput = Number(body.rounds ?? 2)
    const rounds = Number.isFinite(roundsInput) && roundsInput > 0 ? Math.min(5, Math.floor(roundsInput)) : 2
    const plan = body.plan === true
    // 报告目录名就是任务 id：跑的过程中也能导出/续跑
    const teamId = newTeamId()
    teamBusy = true
    teamAbort = new AbortController()
    teamState = {
      id: teamId,
      task: spec.task,
      status: 'running',
      phase: 'prepare',
      planSummary: '',
      subtasks: 0,
      board: [],
      rounds: 0,
      lastReasons: [],
      log: [],
      startedAt: new Date().toISOString(),
    }
    broadcast({ type: 'team', team: teamState, workflow: currentWorkflow() })
    logTeam(`开始：${spec.task}`)
    const injected = options.chat
    void finishTeam(async () => {
      const report = await runTeam({
        config,
        spec,
        rounds,
        plan,
        chat: injected ? { executor: injected, planner: injected, verifier: injected } : undefined,
        reportDir: join(spec.workspace, '.mini-harness', 'team', teamId),
        signal: teamAbort?.signal,
        onPhase: (phase) => {
          patchTeam({ phase })
          logTeam(phase)
        },
        onRound: (round) => {
          patchTeam({ rounds: round.round, lastReasons: round.reasons })
          logTeam(round.verdict === 'pass' ? `✔ 第 ${round.round} 轮验收通过` : `✖ 第 ${round.round} 轮被驳回：${round.reasons[0] ?? ''}`)
        },
      })
      patchTeam({
        planSummary: report.plan.summary,
        subtasks: report.plan.subtasks.length,
        board: report.board.map((entry) => ({
          id: entry.id,
          title: entry.title,
          status: entry.status,
          runStatus: entry.runStatus,
          steps: entry.steps,
        })),
      })
      return report
    })
    return { status: 200, payload: { ok: true, teamId } }
  }

  const startRun = async (
    body: Record<string, unknown>,
  ): Promise<{ status: number; payload: Record<string, unknown> }> => {
    if (runBusy) return { status: 409, payload: { error: '已有 Run 在跑，先等它结束或中止' } }

    const built = await buildSpec(body)
    if ('error' in built) return { status: 400, payload: { error: built.error } }
    const spec = built.spec

    runBusy = true
    runAbort = new AbortController()
    runState = newRunView(spec)
    broadcast({ type: 'run', run: runState, workflow: currentWorkflow() })
    logRun(`开始：${spec.task}`)
    void finishRun(() => executeRun({ config, spec, tools, hooks: runHooks(), signal: runAbort?.signal, chat: options.chat }))
    return { status: 200, payload: { ok: true, runId: spec.id } }
  }

  /** 启动时载入最近一次 Run，页面刷新/重启后还能看到上次结论。 */
  const hydrateRun = async (): Promise<void> => {
    try {
      const latest = (await listRuns(config.workspace, 1))[0]
      if (!latest) return
      const store = new RunStore(config.workspace, latest.runId)
      const result = await store.loadResult()
      if (!result) return
      runState = {
        id: result.runId,
        task: latest.task,
        status: result.status,
        phase: result.phase,
        steps: result.metrics.steps,
        repairRounds: result.metrics.repairRounds,
        stalls: result.metrics.stalls,
        evidence: result.evidence,
        gate: null,
        checkpoints: result.checkpoints,
        log: [],
        startedAt: result.startedAt,
        endedAt: result.endedAt,
        reason: result.reason,
      }
    } catch {
      /* 历史记录读不出来不影响启动 */
    }
  }

  await hydrateRun()

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', `http://${host}`)
    const pathname = decodeURIComponent(url.pathname)
    const method = req.method ?? 'GET'

    try {
      if (method === 'GET' && pathname === '/api/state') return json(res, 200, stateOf())
      if (method === 'GET' && pathname === '/api/history') return json(res, 200, { items })
      if (method === 'GET' && pathname === '/api/workflow') {
        return json(res, 200, { stages: WORKFLOW_STAGES, view: workflowView({ run: runState, team: teamState }) })
      }

      // ---- Run：任务执行、验证证据、检查点 ----
      if (method === 'GET' && pathname === '/api/templates') {
        const items = TEMPLATES.map((item) => ({
          name: item.name,
          title: item.title,
          description: item.description,
          verify: item.verify,
        }))
        return json(res, 200, { templates: items })
      }
      // ---- 团队：规划 + 执行 + 独立验收 ----
      if (method === 'GET' && pathname === '/api/team') {
        return json(res, 200, { team: teamView(), busy: teamBusy, reports: await listTeamReports() })
      }
      if (method === 'POST' && pathname === '/api/team/start') {
        const body = await readBody(req)
        const started = await startTeam(body)
        return json(res, started.status, started.payload)
      }
      if (method === 'POST' && pathname === '/api/team/abort') {
        if (!teamBusy) return json(res, 200, { ok: true })
        teamAbort?.abort()
        patchTeam({ status: 'aborted', phase: 'aborted' })
        logTeam('已请求中止')
        return json(res, 200, { ok: true })
      }
      if (method === 'GET' && pathname === '/api/team/report') {
        const id = url.searchParams.get('id') ?? ''
        if (!/^[A-Za-z0-9._-]+$/.test(id)) return json(res, 400, { error: 'id 不合法' })
        try {
          const report = JSON.parse(await readFile(join(config.workspace, '.mini-harness', 'team', id, 'report.json'), 'utf8'))
          return json(res, 200, report)
        } catch {
          return json(res, 404, { error: '没有这份团队报告' })
        }
      }
      if (method === 'GET' && pathname === '/api/team/report.md') {
        const id = url.searchParams.get('id') ?? ''
        if (!/^[A-Za-z0-9._-]+$/.test(id)) return json(res, 400, { error: 'id 不合法' })
        try {
          const body = await readFile(join(config.workspace, '.mini-harness', 'team', id, 'report.md'), 'utf8')
          return markdown(res, body, `mini-harness-team-${id}.md`)
        } catch {
          return json(res, 404, { error: '这份报告没有 report.md' })
        }
      }
      if (method === 'POST' && pathname === '/api/team/resume') {
        const body = await readBody(req)
        const id = typeof body.id === 'string' ? body.id : ''
        if (!/^[A-Za-z0-9._-]+$/.test(id)) return json(res, 400, { error: 'id 不合法' })
        const dir = join(config.workspace, '.mini-harness', 'team', id)
        try {
          const rawSpec = JSON.parse(await readFile(join(dir, 'spec.json'), 'utf8')) as Record<string, unknown>
          delete rawSpec.id
          const parsed = parseRunSpec(rawSpec, runSpecDefaults())
          if (!parsed.ok) return json(res, 400, { error: `上次的 spec.json 不合法：${parsed.error}` })
          // report.json 可能还没写（规划/执行中被中止）：用默认轮次续跑
          const rawReport = await readFile(join(dir, 'report.json'), 'utf8')
            .then((text) => JSON.parse(text) as { rounds?: unknown[]; plan?: { source?: string } })
            .catch(() => ({ rounds: [], plan: undefined }))
          const started = await startTeam({
            spec: parsed.spec,
            plan: rawReport.plan?.source === 'planner',
            rounds: Array.isArray(rawReport.rounds) && rawReport.rounds.length > 0 ? rawReport.rounds.length : 2,
          })
          return json(res, started.status, started.payload)
        } catch {
          return json(res, 404, { error: '没有这份团队报告，无法续跑' })
        }
      }
      if (method === 'GET' && pathname === '/api/runs') {
        return json(res, 200, { items: await listRuns(config.workspace) })
      }
      if (method === 'GET' && pathname === '/api/run') {
        return json(res, 200, { run: runView(), busy: runBusy })
      }
      if (method === 'POST' && pathname === '/api/run/start') {
        const body = await readBody(req)
        const started = await startRun(body)
        return json(res, started.status, started.payload)
      }
      if (method === 'POST' && pathname === '/api/run/resume') {
        const body = await readBody(req)
        const runId = typeof body.runId === 'string' ? body.runId : ''
        if (!runId) return json(res, 400, { error: '缺少 runId' })
        if (runBusy) return json(res, 409, { error: '已有 Run 在跑，先等它结束或中止' })
        const store = new RunStore(config.workspace, runId)
        const spec = await store.loadSpec()
        if (!spec) return json(res, 404, { error: `找不到 run ${runId}` })
        runBusy = true
        runAbort = new AbortController()
        runState = newRunView(spec)
        broadcast({ type: 'run', run: runState, workflow: currentWorkflow() })
        json(res, 200, { ok: true, runId })
        void finishRun(() => resumeRun({ config, spec, tools, hooks: runHooks(), signal: runAbort?.signal, runId, chat: options.chat }))
        return
      }
      if (method === 'POST' && pathname === '/api/run/abort') {
        runAbort?.abort()
        return json(res, 200, { ok: true })
      }
      if (method === 'GET' && pathname === '/api/run/report.md') {
        const runId = url.searchParams.get('runId') ?? ''
        if (!/^[A-Za-z0-9._-]+$/.test(runId)) return json(res, 400, { error: 'runId 不合法' })
        try {
          const body = await readFile(join(config.workspace, '.mini-harness', 'runs', runId, 'artifacts', 'report.md'), 'utf8')
          return markdown(res, body, `mini-harness-run-${runId}.md`)
        } catch {
          return json(res, 404, { error: '这个 Run 没有 report.md' })
        }
      }
      if (method === 'POST' && pathname === '/api/run/verify') {
        const body = await readBody(req)
        const parsed = parseRunSpec(body.spec ?? { task: '只验证', verify: body.verify }, runSpecDefaults())
        if (!parsed.ok) return json(res, 400, { error: parsed.error })
        const { result } = await verifyOnly({ spec: parsed.spec })
        return json(res, 200, { result })
      }

      // ---- 模型服务设置：读、存、测连通、拉模型列表 ----
      if (method === 'GET' && pathname === '/api/settings') {
        return json(res, 200, settingsPayload())
      }

      if (method === 'POST' && pathname === '/api/settings') {
        const body = await readBody(req)
        const merged = normalizeSettings(
          {
            provider: typeof body.provider === 'string' ? body.provider : undefined,
            apiKey: typeof body.apiKey === 'string' ? body.apiKey : undefined,
            baseUrl: typeof body.baseUrl === 'string' ? body.baseUrl : undefined,
            model: typeof body.model === 'string' ? body.model : undefined,
            clearKey: body.clearKey === true,
          },
          settings,
        )
        if (!merged.ok) return json(res, 400, { error: merged.error })
        saveSettings(merged.value, settingsPath)
        settings = merged.value
        applyToConfig(config, settings)
        broadcast({ type: 'snapshot', items, state: stateOf() })
        return json(res, 200, { ok: true, ...settingsPayload() })
      }

      if (method === 'POST' && pathname === '/api/settings/test') {
        const body = await readBody(req)
        const preset = presetOf(typeof body.provider === 'string' ? body.provider : settings.provider)
        const baseUrl =
          (typeof body.baseUrl === 'string' && body.baseUrl.trim()) || settings.baseUrl || preset?.baseUrl || ''
        const result = await testConnection({
          baseUrl,
          apiKey: effectiveKey(body.apiKey),
          model:
            (typeof body.model === 'string' && body.model.trim()) ||
            settings.model ||
            preset?.models[0] ||
            config.model,
        })
        return json(res, 200, result)
      }

      if (method === 'POST' && pathname === '/api/settings/models') {
        const body = await readBody(req)
        const preset = presetOf(typeof body.provider === 'string' ? body.provider : settings.provider)
        const baseUrl =
          (typeof body.baseUrl === 'string' && body.baseUrl.trim()) || settings.baseUrl || preset?.baseUrl || ''
        const result = await listModels({ baseUrl, apiKey: effectiveKey(body.apiKey) })
        return json(res, 200, result)
      }

      if (method === 'GET' && pathname === '/api/events') {
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          connection: 'keep-alive',
          'x-accel-buffering': 'no',
        })
        clients.add(res)
        res.write(`data: ${JSON.stringify({ type: 'snapshot', items, state: stateOf() })}\n\n`)
        const ping = setInterval(() => {
          try {
            res.write(': ping\n\n')
          } catch {
            /* ignore */
          }
        }, 15_000)
        req.on('close', () => {
          clearInterval(ping)
          clients.delete(res)
        })
        return
      }

      if (method === 'POST' && pathname === '/api/message') {
        const body = await readBody(req)
        const text = typeof body.text === 'string' ? body.text.trim() : ''
        if (!text) return json(res, 400, { error: 'text 不能为空' })
        if (busy) return json(res, 409, { error: '上一轮还没结束' })
        void runTurn(text)
        return json(res, 202, { ok: true, turn: turnIndex + 1 })
      }

      if (method === 'POST' && pathname === '/api/abort') {
        for (const [id, done] of pending) {
          pending.delete(id)
          pendingText.delete(id)
          done(false)
          broadcast({ type: 'permission_done', id, allow: false })
        }
        controller?.abort()
        return json(res, 200, { ok: true })
      }

      if (method === 'POST' && pathname === '/api/permission') {
        const body = await readBody(req)
        const id = String(body.id ?? '')
        const allow = Boolean(body.allow)
        const done = pending.get(id)
        if (!done) return json(res, 404, { error: '这个请求已经失效了' })
        pending.delete(id)
        pendingText.delete(id)
        done(allow)
        broadcast({ type: 'permission_done', id, allow })
        return json(res, 200, { ok: true })
      }

      if (method === 'POST' && pathname === '/api/undo') {
        const body = await readBody(req)
        const turn = Number(body.turn) || turnIndex
        const result = await snapshots.undo(turn)
        broadcast({ type: 'note', text: `已回滚第 ${turn} 回合（${result.restored?.length ?? 0} 个文件）` })
        return json(res, 200, result)
      }

      if (method === 'GET' && pathname === '/api/diff') {
        const turn = Number(url.searchParams.get('turn')) || turnIndex
        return json(res, 200, { turn, items: await snapshots.diffOf(turn) })
      }

      if (method === 'POST' && pathname === '/api/compact') {
        if (busy) return json(res, 409, { error: '等这一轮结束再压缩' })
        try {
          await agent.autoCompact()
        } catch (error) {
          // 没有历史可压缩是客户端条件，不是服务端错误
          return json(res, 400, { error: error instanceof Error ? error.message : String(error) })
        }
        await persist()
        broadcast({ type: 'snapshot', items, state: stateOf() })
        return json(res, 200, { ok: true, contextTokens: agent.contextTokens })
      }

      if (method === 'GET' && pathname === '/api/sessions') {
        return json(res, 200, { sessions: await listSessions(config.workspace), current: sessionId })
      }

      if (method === 'POST' && pathname === '/api/session') {
        const body = await readBody(req)
        if (busy) return json(res, 409, { error: '等这一轮结束再切换' })
        await switchSession(String(body.id ?? 'last'))
        return json(res, 200, stateOf())
      }

      if (method === 'POST' && pathname === '/api/session/new') {
        if (busy) return json(res, 409, { error: '等这一轮结束再新建' })
        startNewSession()
        return json(res, 200, stateOf())
      }

      if (method === 'GET' && pathname === '/api/files') {
        const rel = url.searchParams.get('path') ?? ''
        return json(res, 200, { path: rel, entries: await listDir(rel) })
      }

      if (method === 'GET' && pathname === '/api/file') {
        const rel = url.searchParams.get('path') ?? ''
        const abs = resolve(config.workspace, rel)
        if (!abs.startsWith(resolve(config.workspace))) return json(res, 400, { error: '路径越界' })
        const info = await stat(abs).catch(() => null)
        if (!info || !info.isFile()) return json(res, 404, { error: '文件不存在' })
        if (info.size > 4 * 1024 * 1024) return json(res, 413, { error: '文件太大（>4MB）' })
        const text = await readFile(abs, 'utf8')
        if (text.includes('\u0000')) return json(res, 415, { error: '二进制文件不支持预览' })
        return json(res, 200, {
          path: rel,
          size: info.size,
          text: text.slice(0, MAX_FILE_CHARS),
          truncated: text.length > MAX_FILE_CHARS,
        })
      }

      if (method === 'POST' && pathname === '/api/permission-mode') {
        const body = await readBody(req)
        const mode = String(body.mode ?? '') as PermissionMode
        if (!MODES.includes(mode)) return json(res, 400, { error: `未知权限模式：${mode}` })
        config.permissionMode = mode
        broadcast({ type: 'snapshot', items, state: stateOf() })
        return json(res, 200, stateOf())
      }

      if (method === 'POST' && pathname === '/api/sandbox') {
        const body = await readBody(req)
        const mode = String(body.mode ?? '')
        if (!isSandboxMode(mode)) return json(res, 400, { error: `未知沙箱档位：${mode}` })
        config.sandbox = mode
        tools = buildTools()
        agent.tools = tools
        broadcast({ type: 'snapshot', items, state: stateOf() })
        return json(res, 200, stateOf())
      }

      if (method === 'GET' && (pathname === '/' || STATIC_TYPES[extname(pathname).toLowerCase()])) {
        if (await serveStatic(res, pathname)) return
      }

      json(res, 404, { error: `没有这个接口：${pathname}` })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (!res.headersSent) json(res, 500, { error: message })
      else res.end()
    }
  })

  // --ui --resume last 直接打开那个会话
  if (config.resume) {
    try {
      await switchSession(config.resume)
    } catch {
      /* 恢复失败就当新会话 */
    }
  }

  const port = options.port ?? 4317
  await new Promise<void>((done, fail) => {
    server.once('error', fail)
    server.listen(port, host, () => {
      server.off('error', fail)
      done()
    })
  })
  const actualPort = (server.address() as { port: number }).port
  const url = `http://${host}:${actualPort}`

  if (options.open) openBrowser(url)

  return {
    url,
    port: actualPort,
    server,
    close: async () => {
      for (const client of clients) {
        try {
          client.end()
        } catch {
          /* ignore */
        }
      }
      clients.clear()
      for (const [, done] of pending) done(false)
      pending.clear()
      pendingText.clear()
      controller?.abort()
      await new Promise<void>((done) => server.close(() => done()))
    },
  }
}

/** 优先用 Edge/Chrome 的 --app 模式，看起来就是个独立窗口，而不是浏览器标签。 */
export function openBrowser(url: string): void {
  const candidates =
    process.platform === 'win32'
      ? [
          join(process.env['PROGRAMFILES(X86)'] ?? 'C:\\Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
          join(process.env.PROGRAMFILES ?? 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe'),
          join(process.env.LOCALAPPDATA ?? '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
        ]
      : []

  for (const exe of candidates) {
    if (exe && existsSync(exe)) {
      spawn(exe, [`--app=${url}`, '--window-size=1280,860'], { detached: true, stdio: 'ignore', windowsHide: false }).unref()
      return
    }
  }

  if (process.platform === 'win32') {
    spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' }).unref()
  } else if (process.platform === 'darwin') {
    spawn('open', [url], { detached: true, stdio: 'ignore' }).unref()
  } else {
    spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref()
  }
}

/** 供测试/嵌入方复用：把一条消息转成相对路径。 */
export function relOf(config: Config, absPath: string): string {
  return relFromWorkspace(config.workspace, absPath)
}

export function isAbsolutePath(path: string): boolean {
  return isAbsolute(path)
}
