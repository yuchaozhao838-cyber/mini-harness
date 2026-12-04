import { exec } from 'node:child_process'
import { glob as fsGlob } from 'node:fs/promises'
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import type { Config } from './config.ts'
import { createDiagnosticsTool } from './diagnostics.ts'
import { lineDiff } from './diff.ts'
import type { ToolSpec } from './llm.ts'
import type { Risk } from './permissions.ts'
import { hasShellMeta, isInsideWorkspace, killTree, scrubEnv } from './sandbox.ts'
import { normalizeTodos, TodoStore } from './todo.ts'

export interface ToolContext {
  signal?: AbortSignal
}

export interface ToolDeps {
  todos?: TodoStore
  /** 写文件后的诊断回调（LSP 或检查命令），返回一段可读报告。 */
  diagnose?: (paths: string[]) => Promise<string>
}

export interface Tool {
  spec: ToolSpec
  risk: Risk
  /** 一行描述这次调用干了什么，用于终端展示和确认提示。 */
  summary: (args: Record<string, unknown>) => string
  /** 该工具操作的绝对路径（用于路径策略与快照）。 */
  pathOf?: (args: Record<string, unknown>) => string | undefined
  /** 该工具要执行的命令（用于命令策略）。 */
  commandOf?: (args: Record<string, unknown>) => string | undefined
  /** 写操作前的差异预览（显示在确认提示里）。 */
  preview?: (args: Record<string, unknown>) => Promise<string>
  run: (args: Record<string, unknown>, ctx: ToolContext) => Promise<string>
}

const MAX_OUTPUT = 12_000
export const IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  '.mini-harness',
  '.next',
  'dist',
  'build',
  'out',
  '__pycache__',
  '.venv',
  'venv',
  'target',
  '.cache',
  '.turbo',
])

function clip(text: string, limit = MAX_OUTPUT): string {
  if (text.length <= limit) return text
  return `${text.slice(0, limit)}\n…（已截断，共 ${text.length} 字符）`
}

export function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback
}

function isIgnoredPath(p: string): boolean {
  return p.split(/[\\/]/).some((seg) => IGNORED_DIRS.has(seg))
}

/** 把简单 glob（`*.ts`、`src/**`）转成正则，用于 grep 的文件名过滤。 */
function globToRegExp(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '\u0000')
    .replace(/\*/g, '[^/\\\\]*')
    .replace(/\?/g, '[^/\\\\]')
    .replace(/\u0000/g, '.*')
  return new RegExp(`^${escaped}$`, 'i')
}

function looksBinary(buf: Buffer): boolean {
  const n = Math.min(buf.length, 8192)
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true
  return false
}

export function relFromWorkspace(workspace: string, absPath: string): string {
  const rel = relative(workspace, absPath)
  return (rel || '.').replace(/\\/g, '/')
}

export function createTools(config: Config, deps: ToolDeps = {}): Tool[] {
  const ws = config.workspace
  const resolveIn = (p: string): string => (isAbsolute(p) ? p : resolve(ws, p))
  const rel = (p: string): string => relFromWorkspace(ws, p)
  const todos = deps.todos ?? new TodoStore()

  /** 写入边界：默认只允许工作目录内，越界直接抛错（权限层也会拦一道）。 */
  const assertWritable = (path: string): void => {
    if (config.allowOutsideWrites) return
    if (!isInsideWorkspace(ws, path)) {
      throw new Error(
        `拒绝写入工作目录之外的路径：${path}\n（这是沙箱的写入边界。确实要写请加 --allow-outside-writes）`,
      )
    }
  }

  /** 写完之后跑一次诊断，把错误直接喂回给模型。 */
  const withDiagnostics = async (message: string, path: string): Promise<string> => {
    if (!deps.diagnose || !config.autoCheck) return message
    try {
      const report = await deps.diagnose([path])
      return report.trim() ? `${message}\n\n${report.trim()}` : message
    } catch {
      return message
    }
  }

  const tools: Tool[] = []

  tools.push({
    spec: {
      type: 'function',
      function: {
        name: 'todo_write',
        description:
          '创建或更新当前任务的待办清单。多步任务开始时先列清单，每完成一步就更新状态。整份清单会被覆盖，所以每次都要传完整列表。',
        parameters: {
          type: 'object',
          properties: {
            items: {
              type: 'array',
              description: '完整的待办列表（覆盖旧清单）',
              items: {
                type: 'object',
                properties: {
                  content: { type: 'string', description: '这一步要做什么，一句话' },
                  status: {
                    type: 'string',
                    enum: ['pending', 'in_progress', 'completed'],
                    description: 'pending 未开始 / in_progress 进行中 / completed 已完成',
                  },
                },
                required: ['content', 'status'],
              },
            },
          },
          required: ['items'],
        },
      },
    },
    risk: 'read',
    summary: (args) => {
      const items = normalizeTodos(args.items)
      const done = items.filter((i) => i.status === 'completed').length
      return `${items.length} 项（完成 ${done}）`
    },
    async run(args) {
      const items = normalizeTodos(args.items)
      if (items.length === 0) throw new Error('items 不能为空；要清空清单请传空数组 []')
      todos.set(items)
      return todos.toText()
    },
  })

  tools.push({
    spec: {
      type: 'function',
      function: {
        name: 'read_file',
        description: '读取文本文件，返回带行号的内容。大文件请用 offset/limit 分段读。',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: '文件路径（相对工作目录或绝对路径）' },
            offset: { type: 'number', description: '从第几行开始（1 起），默认 1' },
            limit: { type: 'number', description: '最多读多少行，默认 400' },
          },
          required: ['path'],
        },
      },
    },
    risk: 'read',
    pathOf: (args) => resolveIn(asString(args.path)),
    summary: (args) => `${asString(args.path)}${args.offset ? ` @${args.offset}` : ''}`,
    async run(args) {
      const path = resolveIn(asString(args.path))
      const info = await stat(path)
      if (!info.isFile()) throw new Error(`不是文件：${path}`)
      if (info.size > 5 * 1024 * 1024) throw new Error(`文件过大（${info.size} 字节），请用 grep 定位`)
      const offset = Math.max(1, Number(args.offset) || 1)
      const limit = Number(args.limit) > 0 ? Number(args.limit) : 400
      const lines = (await readFile(path, 'utf8')).split(/\r?\n/)
      const slice = lines.slice(offset - 1, offset - 1 + limit)
      if (slice.length === 0) return `（第 ${offset} 行之后没有内容，文件共 ${lines.length} 行）`
      const body = slice.map((line, i) => `${String(offset + i).padStart(4)} | ${line}`).join('\n')
      const tail = offset - 1 + slice.length < lines.length ? `\n…（共 ${lines.length} 行，只显示 ${offset}-${offset + slice.length - 1}）` : ''
      return clip(`${body}${tail}`)
    },
  })

  tools.push({
    spec: {
      type: 'function',
      function: {
        name: 'list_dir',
        description: '列出目录下的文件和子目录。',
        parameters: {
          type: 'object',
          properties: { path: { type: 'string', description: '目录路径，默认工作目录' } },
          required: [],
        },
      },
    },
    risk: 'read',
    pathOf: (args) => resolveIn(asString(args.path, '.')),
    summary: (args) => asString(args.path, '.'),
    async run(args) {
      const path = resolveIn(asString(args.path, '.'))
      const entries = await readdir(path, { withFileTypes: true })
      if (entries.length === 0) return '（空目录）'
      const rows = entries
        .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))
        .slice(0, 300)
        .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
      return rows.join('\n')
    },
  })

  tools.push({
    spec: {
      type: 'function',
      function: {
        name: 'glob',
        description: '按文件名模式查找文件，例如 `**/*.ts`、`src/**/test*`。返回相对路径列表。',
        parameters: {
          type: 'object',
          properties: {
            pattern: { type: 'string', description: 'glob 模式；不含 / 时自动按 **/ 前缀全目录搜索' },
            limit: { type: 'number', description: '最多返回多少个，默认 200' },
          },
          required: ['pattern'],
        },
      },
    },
    risk: 'read',
    summary: (args) => asString(args.pattern),
    async run(args) {
      const raw = asString(args.pattern)
      if (!raw) throw new Error('pattern 不能为空')
      const pattern = raw.includes('/') || raw.includes('\\') ? raw : `**/${raw}`
      const limit = Number(args.limit) > 0 ? Number(args.limit) : 200
      const found: string[] = []
      for await (const entry of fsGlob(pattern, { cwd: ws, exclude: (p) => isIgnoredPath(p) })) {
        found.push(String(entry).replace(/\\/g, '/'))
        if (found.length >= limit) break
      }
      found.sort()
      if (found.length === 0) return `没有匹配 ${pattern} 的文件`
      const more = found.length >= limit ? `\n…（已到 ${limit} 条上限，缩小模式试试）` : ''
      return `${found.join('\n')}${more}`
    },
  })

  tools.push({
    spec: {
      type: 'function',
      function: {
        name: 'grep',
        description: '在文件内容里搜索正则表达式，返回 `文件:行号: 内容`。改代码前先用它定位。',
        parameters: {
          type: 'object',
          properties: {
            pattern: { type: 'string', description: '正则表达式（JS 语法）' },
            path: { type: 'string', description: '搜索起点目录或文件，默认工作目录' },
            include: { type: 'string', description: '只搜匹配的文件名，如 `*.ts`' },
            ignore_case: { type: 'boolean', description: '忽略大小写，默认 false' },
            limit: { type: 'number', description: '最多返回多少条匹配，默认 120' },
          },
          required: ['pattern'],
        },
      },
    },
    risk: 'read',
    pathOf: (args) => resolveIn(asString(args.path, '.')),
    summary: (args) => `/${asString(args.pattern)}/${args.include ? ` ${asString(args.include)}` : ''}`,
    async run(args) {
      const source = asString(args.pattern)
      if (!source) throw new Error('pattern 不能为空')
      let re: RegExp
      try {
        re = new RegExp(source, args.ignore_case ? 'i' : '')
      } catch (error) {
        throw new Error(`正则不合法：${error instanceof Error ? error.message : String(error)}`)
      }
      const start = resolveIn(asString(args.path, '.'))
      const include = asString(args.include) ? globToRegExp(asString(args.include)) : null
      const limit = Number(args.limit) > 0 ? Number(args.limit) : 120
      const hits: string[] = []
      let scanned = 0

      const walk = async (dir: string): Promise<void> => {
        if (hits.length >= limit || scanned > 8000) return
        let entries
        try {
          entries = await readdir(dir, { withFileTypes: true })
        } catch {
          return
        }
        for (const entry of entries) {
          if (hits.length >= limit || scanned > 8000) return
          const full = join(dir, entry.name)
          if (entry.isDirectory()) {
            if (IGNORED_DIRS.has(entry.name)) continue
            await walk(full)
            continue
          }
          if (!entry.isFile()) continue
          if (include && !include.test(entry.name)) continue
          scanned++
          let buf: Buffer
          try {
            const info = await stat(full)
            if (info.size > 2 * 1024 * 1024) continue
            buf = await readFile(full)
          } catch {
            continue
          }
          if (looksBinary(buf)) continue
          const lines = buf.toString('utf8').split(/\r?\n/)
          for (let i = 0; i < lines.length; i++) {
            if (re.test(lines[i])) {
              hits.push(`${rel(full)}:${i + 1}: ${lines[i].trim().slice(0, 300)}`)
              if (hits.length >= limit) break
            }
          }
        }
      }

      const info = await stat(start).catch(() => null)
      if (!info) throw new Error(`路径不存在：${start}`)
      if (info.isFile()) {
        const lines = (await readFile(start, 'utf8')).split(/\r?\n/)
        lines.forEach((line, i) => {
          if (re.test(line) && hits.length < limit) hits.push(`${rel(start)}:${i + 1}: ${line.trim().slice(0, 300)}`)
        })
      } else {
        await walk(start)
      }

      if (hits.length === 0) return `没有匹配 /${source}/ 的内容（扫描 ${scanned} 个文件）`
      return `${hits.join('\n')}\n\n（${hits.length} 条匹配，扫描 ${scanned} 个文件）`
    },
  })

  tools.push({
    spec: {
      type: 'function',
      function: {
        name: 'write_file',
        description: '把内容写入文件（不存在则创建，存在则整体覆盖）。目录会自动创建。改已有文件优先用 edit_file。',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: '文件路径' },
            content: { type: 'string', description: '完整文件内容' },
          },
          required: ['path', 'content'],
        },
      },
    },
    risk: 'write',
    pathOf: (args) => resolveIn(asString(args.path)),
    summary: (args) => `${asString(args.path)}（${asString(args.content).length} 字符）`,
    async preview(args) {
      const path = resolveIn(asString(args.path))
      const next = asString(args.content)
      let before = ''
      try {
        before = await readFile(path, 'utf8')
      } catch {
        // 新建文件：把内容按 + 行预览出来，确认框里能直接看到要写什么
        const lines = next.split(/\r?\n/)
        const shown = lines.slice(0, 24).map((line) => `+${line}`)
        if (lines.length > 24) shown.push(`…（还有 ${lines.length - 24} 行）`)
        return `新建文件 ${rel(path)}\n${shown.join('\n')}`
      }
      const diff = lineDiff(before, next, { maxLines: 24 })
      return diff || '内容与现有文件相同'
    },
    async run(args) {
      const path = resolveIn(asString(args.path))
      assertWritable(path)
      const content = asString(args.content)
      const existing = await stat(path).catch(() => null)
      const verb = existing ? '覆盖' : '新建'
      await mkdir(dirname(path), { recursive: true })
      await writeFile(path, content, 'utf8')
      const lines = content.split(/\r?\n/).length
      return withDiagnostics(`已${verb} ${rel(path)}（${lines} 行，${Buffer.byteLength(content, 'utf8')} 字节）`, path)
    },
  })

  tools.push({
    spec: {
      type: 'function',
      function: {
        name: 'edit_file',
        description:
          '把文件里的一段文本替换成另一段。old_string 必须与原文完全一致（含缩进），且默认要求唯一出现，否则会失败——请带上足够上下文。',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: '文件路径' },
            old_string: { type: 'string', description: '要被替换的原文，必须逐字符一致' },
            new_string: { type: 'string', description: '替换后的文本，传空字符串表示删除' },
            replace_all: { type: 'boolean', description: '允许多处替换，默认 false' },
          },
          required: ['path', 'old_string', 'new_string'],
        },
      },
    },
    risk: 'write',
    pathOf: (args) => resolveIn(asString(args.path)),
    summary: (args) => asString(args.path),
    async preview(args) {
      return lineDiff(asString(args.old_string), asString(args.new_string), { maxLines: 24 })
    },
    async run(args) {
      const path = resolveIn(asString(args.path))
      assertWritable(path)
      const oldString = asString(args.old_string)
      const newString = asString(args.new_string)
      if (!oldString) throw new Error('old_string 不能为空；要新建文件请用 write_file')
      const text = await readFile(path, 'utf8')
      const count = text.split(oldString).length - 1
      if (count === 0) {
        throw new Error(
          `没有找到这段文本。注意缩进和空行必须完全一致。文件 ${rel(path)} 共 ${text.split(/\r?\n/).length} 行，可以先用 read_file 确认。`,
        )
      }
      const replaceAll = args.replace_all === true
      if (count > 1 && !replaceAll) {
        throw new Error(
          `这段文本出现了 ${count} 次，无法确定改哪一处。请扩大 old_string 的上下文使其唯一，或传 replace_all: true。`,
        )
      }
      const next = replaceAll ? text.split(oldString).join(newString) : text.replace(oldString, () => newString)
      await writeFile(path, next, 'utf8')
      const delta = next.split(/\r?\n/).length - text.split(/\r?\n/).length
      const sign = delta === 0 ? '行数不变' : delta > 0 ? `+${delta} 行` : `${delta} 行`
      return withDiagnostics(`已修改 ${rel(path)}（替换 ${replaceAll ? count : 1} 处，${sign}）`, path)
    },
  })

  if (config.allowShell) {
    tools.push({
      spec: {
        type: 'function',
        function: {
          name: 'run_command',
          description: '在工作目录执行一条 shell 命令并返回输出。仅在需要安装依赖、跑测试、运行脚本时使用。',
          parameters: {
            type: 'object',
            properties: {
              command: { type: 'string', description: '要执行的命令' },
              timeout_seconds: { type: 'number', description: '超时秒数，默认 60，最大 300' },
            },
            required: ['command'],
          },
        },
      },
      risk: 'exec',
      commandOf: (args) => asString(args.command),
      summary: (args) => asString(args.command),
      run(args, ctx) {
        const command = asString(args.command)
        if (!command) throw new Error('command 不能为空')
        const timeoutMs = Math.min(300, Math.max(1, Number(args.timeout_seconds) || 60)) * 1000
        const mode = config.sandbox

        if (mode === 'strict' && hasShellMeta(command)) {
          throw new Error(
            'strict 沙箱下不允许 shell 元字符（& | ; < > ` $() 和换行），因为白名单可以被它们绕过。请拆成单条命令，或把 sandbox 设为 standard。',
          )
        }
        if (mode === 'strict') {
          const cmd = command.trim().toLowerCase()
          const allowed = config.rules.allowCommands.some((pattern) => cmd.startsWith(pattern.trim().toLowerCase()))
          if (!allowed) {
            throw new Error(
              `strict 沙箱只允许执行 permissions.allowCommands 里列出的命令前缀。当前命令不在白名单内：${command}`,
            )
          }
        }

        const { env, removed } = scrubEnv(process.env, mode)

        return new Promise<string>((done) => {
          let child: ReturnType<typeof exec> | null = null
          let settled = false
          let timedOut = false
          let timer: NodeJS.Timeout | null = null

          const finish = (text: string): void => {
            if (settled) return
            settled = true
            if (timer) clearTimeout(timer)
            ctx.signal?.removeEventListener('abort', onAbort)
            done(clip(text))
          }
          const onAbort = (): void => {
            killTree(child?.pid)
            finish(`$ ${command}\n[已中断]`)
          }

          child = exec(
            command,
            { cwd: ws, env, maxBuffer: 8 * 1024 * 1024, windowsHide: true },
            (error, stdout, stderr) => {
              const out = `${stdout ?? ''}${stderr ?? ''}`.trim()
              if (ctx.signal?.aborted) return finish(`$ ${command}\n[已中断]`)
              const code =
                error && typeof (error as { code?: unknown }).code === 'number'
                  ? (error as { code: number }).code
                  : error
                    ? 1
                    : 0
              const notes: string[] = []
              if (timedOut) notes.push('[超时被终止]')
              if (code !== 0) notes.push(`[退出码 ${code}]`)
              if (config.verbose && removed.length) notes.push(`[沙箱已隔离 ${removed.length} 个环境变量]`)
              finish(`$ ${command}\n${out || '（无输出）'}${notes.length ? `\n${notes.join(' ')}` : ''}`)
            },
          )

          if (ctx.signal?.aborted) return onAbort()
          ctx.signal?.addEventListener('abort', onAbort, { once: true })
          timer = setTimeout(() => {
            timedOut = true
            killTree(child?.pid)
          }, timeoutMs)
        })
      },
    })
  }

  // 诊断工具跟工具集一起注册，子 agent / 嵌入方也能用
  tools.push(createDiagnosticsTool(config))

  return tools
}

export function specsOf(tools: Tool[]): ToolSpec[] {
  return tools.map((t) => t.spec)
}

export function findTool(tools: Tool[], name: string): Tool | undefined {
  return tools.find((t) => t.spec.function.name === name)
}
