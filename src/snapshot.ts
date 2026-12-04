import { existsSync } from 'node:fs'
import { copyFile, mkdir, readFile, rm, stat, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { lineDiff } from './diff.ts'
import { relFromWorkspace } from './tools.ts'

export interface SnapshotEntry {
  turn: number
  /** 绝对路径 */
  path: string
  /** 相对工作目录，用 / 分隔 */
  rel: string
  existed: boolean
  backup: string | null
  at: string
}

export interface UndoResult {
  turn: number
  restored: string[]
  deleted: string[]
}

const MAX_BACKUP_BYTES = 4 * 1024 * 1024

/** 写文件前的快照，支持按回合回滚和差异查看。 */
export class SnapshotStore {
  workspace: string
  sessionId: string
  entries: SnapshotEntry[] = []

  constructor(workspace: string, sessionId: string) {
    this.workspace = workspace
    this.sessionId = sessionId
  }

  get root(): string {
    return join(this.workspace, '.mini-harness', 'backups', this.sessionId)
  }

  get manifestPath(): string {
    return join(this.root, 'manifest.json')
  }

  setSession(sessionId: string): void {
    this.sessionId = sessionId
    this.entries = []
  }

  /** 从磁盘恢复清单（会话恢复后用）。 */
  async load(): Promise<void> {
    try {
      const raw = await readFile(this.manifestPath, 'utf8')
      const parsed = JSON.parse(raw) as { entries?: SnapshotEntry[] }
      this.entries = Array.isArray(parsed.entries) ? parsed.entries : []
    } catch {
      this.entries = []
    }
  }

  private async persist(): Promise<void> {
    try {
      await mkdir(this.root, { recursive: true })
      await writeFile(this.manifestPath, JSON.stringify({ sessionId: this.sessionId, entries: this.entries }, null, 2), 'utf8')
    } catch {
      /* 快照清单写不进去不影响主流程 */
    }
  }

  has(turn: number): boolean {
    return this.entries.some((e) => e.turn === turn)
  }

  turns(): number[] {
    return [...new Set(this.entries.map((e) => e.turn))].sort((a, b) => a - b)
  }

  get lastTurn(): number | null {
    const turns = this.turns()
    return turns.length ? turns[turns.length - 1] : null
  }

  /**
   * 在写入前备份一个文件。同一回合内同一个文件只备份一次（保留最早的原始内容）。
   * 返回 true 表示这次真的拍了快照。
   */
  async capture(absPath: string, turn: number): Promise<boolean> {
    if (this.entries.some((e) => e.turn === turn && e.path === absPath)) return false
    const rel = relFromWorkspace(this.workspace, absPath)

    let existed = false
    let backup: string | null = null
    try {
      const info = await stat(absPath)
      if (info.isFile() && info.size <= MAX_BACKUP_BYTES) {
        existed = true
        const dir = join(this.root, `turn-${turn}`)
        await mkdir(dir, { recursive: true })
        const safe = `${this.entries.length}-${rel.replace(/[\\/]/g, '__')}`
        backup = join(dir, safe)
        await copyFile(absPath, backup)
      } else if (info.isFile()) {
        existed = true // 太大不备份，撤销时会提示无法还原
        backup = null
      }
    } catch {
      existed = false
    }

    this.entries.push({ turn, path: absPath, rel, existed, backup, at: new Date().toISOString() })
    await this.persist()
    return true
  }

  /** 回滚指定回合（默认最近一次有快照的回合）。 */
  async undo(turn?: number): Promise<UndoResult> {
    const target = turn ?? this.lastTurn
    if (target === null) return { turn: -1, restored: [], deleted: [] }

    const affected = this.entries.filter((e) => e.turn === target)
    if (affected.length === 0) return { turn: target, restored: [], deleted: [] }

    const restored: string[] = []
    const deleted: string[] = []
    for (const entry of [...affected].reverse()) {
      try {
        if (entry.existed && entry.backup && existsSync(entry.backup)) {
          await copyFile(entry.backup, entry.path)
          restored.push(entry.rel)
        } else if (!entry.existed) {
          if (existsSync(entry.path)) {
            await unlink(entry.path)
            deleted.push(entry.rel)
          }
        }
      } catch {
        /* 单个文件失败继续处理其他文件 */
      }
    }

    this.entries = this.entries.filter((e) => e.turn !== target)
    try {
      await rm(join(this.root, `turn-${target}`), { recursive: true, force: true })
    } catch {
      /* ignore */
    }
    await this.persist()
    return { turn: target, restored, deleted }
  }

  /** 某一回合改了什么：备份内容 vs 当前内容。 */
  async diffOf(turn?: number): Promise<Array<{ rel: string; diff: string }>> {
    const target = turn ?? this.lastTurn
    if (target === null) return []
    const result: Array<{ rel: string; diff: string }> = []
    for (const entry of this.entries.filter((e) => e.turn === target)) {
      let before = ''
      if (entry.existed) {
        if (!entry.backup) {
          result.push({ rel: entry.rel, diff: '（文件太大，没有快照，无法比较）' })
          continue
        }
        try {
          before = await readFile(entry.backup, 'utf8')
        } catch {
          result.push({ rel: entry.rel, diff: '（备份读取失败）' })
          continue
        }
      }
      let after = ''
      if (existsSync(entry.path)) {
        try {
          after = await readFile(entry.path, 'utf8')
        } catch {
          after = ''
        }
      }
      const diff = entry.existed ? lineDiff(before, after) : `（新建文件）\n${after.split(/\r?\n/).map((l) => `+ ${l}`).join('\n')}`
      result.push({ rel: entry.rel, diff: diff || '（没有变化）' })
    }
    return result
  }
}
