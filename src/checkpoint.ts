// 检查点：把「可信状态」存下来，失败/中断/回归时能回去。
//
// 设计稿 5.4 要求检查点同时绑定：工作区快照 + 任务状态 + 已通过验证 + 环境版本 + 恢复摘要。
// 这里存的是**改动过的文件**（不是整个仓库），加状态 JSON，恢复时按文件写回。
import { createHash } from 'node:crypto'
import { cp, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import type { RunPhase, RunStore } from './run.ts'

export interface CheckpointFile {
  /** 相对工作区的路径（正斜杠）。 */
  path: string
  sha: string
  bytes: number
}

export interface CheckpointState {
  id: string
  createdAt: string
  phase: RunPhase
  step: number
  reason: string
  /** 当时已通过的验证命令 id。 */
  verified: string[]
  /** 给模型看的「上次做到哪、下一步做什么」。 */
  recoverySummary: string
  budgetLeft: { steps: number; repairRounds: number }
  files: CheckpointFile[]
  /** 存了哪些文件之外的说明（比如被跳过的大文件）。 */
  skipped: string[]
}

const MAX_FILE_BYTES = 2 * 1024 * 1024
const MAX_TOTAL_BYTES = 20 * 1024 * 1024

function shaOf(content: Buffer | string): string {
  return createHash('sha256').update(content).digest('hex').slice(0, 16)
}

function toPosix(path: string): string {
  return path.replace(/\\/g, '/')
}

export class CheckpointStore {
  private store: RunStore
  constructor(store: RunStore) {
    this.store = store
  }

  get dir(): string {
    return this.store.checkpointsDir
  }

  /** 存一个检查点：只抓改动过的文件，超限的记在 skipped 里。 */
  async save(input: {
    phase: RunPhase
    step: number
    reason: string
    verified: string[]
    recoverySummary: string
    budgetLeft: { steps: number; repairRounds: number }
    changedFiles: string[]
    id?: string
  }): Promise<CheckpointState> {
    const id = input.id ?? `cp-${String(input.step).padStart(2, '0')}-${Date.now().toString(36).slice(-4)}`
    const root = join(this.dir, id)
    const filesDir = join(root, 'files')
    await mkdir(filesDir, { recursive: true })

    const files: CheckpointFile[] = []
    const skipped: string[] = []
    let total = 0

    for (const rel of [...new Set(input.changedFiles.map(toPosix))]) {
      const abs = join(this.store.workspace, rel)
      if (!existsSync(abs)) {
        skipped.push(`${rel}（已不存在）`)
        continue
      }
      const info = await stat(abs)
      if (!info.isFile()) {
        skipped.push(`${rel}（不是普通文件）`)
        continue
      }
      if (info.size > MAX_FILE_BYTES || total + info.size > MAX_TOTAL_BYTES) {
        skipped.push(`${rel}（${Math.round(info.size / 1024)} KB，超上限）`)
        continue
      }
      const content = await readFile(abs)
      const target = join(filesDir, rel)
      await mkdir(dirname(target), { recursive: true })
      await writeFile(target, content)
      total += content.length
      files.push({ path: rel, sha: shaOf(content), bytes: content.length })
    }

    const state: CheckpointState = {
      id,
      createdAt: new Date().toISOString(),
      phase: input.phase,
      step: input.step,
      reason: input.reason,
      verified: input.verified,
      recoverySummary: input.recoverySummary,
      budgetLeft: input.budgetLeft,
      files,
      skipped,
    }
    await writeFile(join(root, 'state.json'), `${JSON.stringify(state, null, 2)}\n`, 'utf8')
    return state
  }

  async list(): Promise<CheckpointState[]> {
    if (!existsSync(this.dir)) return []
    const entries = await readdir(this.dir, { withFileTypes: true })
    const states: CheckpointState[] = []
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const state = await this.load(entry.name)
      if (state) states.push(state)
    }
    states.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
    return states
  }

  async load(id: string): Promise<CheckpointState | null> {
    const file = join(this.dir, id, 'state.json')
    if (!existsSync(file)) return null
    try {
      return JSON.parse(await readFile(file, 'utf8')) as CheckpointState
    } catch {
      return null
    }
  }

  /** 最近一个检查点。 */
  async latest(): Promise<CheckpointState | null> {
    const all = await this.list()
    return all[0] ?? null
  }

  /** 恢复：把检查点里的文件写回工作区，返回写回了哪些、哪些被跳过。 */
  async restore(id: string): Promise<{ restored: string[]; missing: string[]; state: CheckpointState | null }> {
    const state = await this.load(id)
    if (!state) return { restored: [], missing: [], state: null }
    const root = join(this.dir, id, 'files')
    const restored: string[] = []
    const missing: string[] = []
    for (const file of state.files) {
      const source = join(root, file.path)
      if (!existsSync(source)) {
        missing.push(file.path)
        continue
      }
      const target = join(this.store.workspace, file.path)
      await mkdir(dirname(target), { recursive: true })
      await cp(source, target)
      restored.push(file.path)
    }
    return { restored, missing, state }
  }

  async remove(id: string): Promise<void> {
    await rm(join(this.dir, id), { recursive: true, force: true })
  }

  /** 检查点目录相对 run 目录的路径（写进 result.checkpoints）。 */
  relOf(id: string): string {
    return toPosix(relative(this.store.dir, join(this.dir, id)))
  }
}
