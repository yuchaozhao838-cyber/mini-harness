// 无进展检测：识别「转圈」并给出下一步动作，而不是无限重试。
//
// 设计稿 5.1 要求识别四类模式：
//   1) 相同错误反复出现    2) 同文件反复修改
//   3) 补丁反复撤销        4) 失败数量持续增加（没有收敛）
// 触发后优先「缩小问题 / 补充观察 / 切换策略 / 回到最近检查点」，而不是继续重试。
import { createHash } from 'node:crypto'

export interface ProgressLimits {
  /** 同一个错误签名出现几次算卡住。 */
  sameError: number
  /** 同一个文件被改几次算原地打转。 */
  sameFile: number
  /** 同一份 diff 反复出现几次算补丁撤销。 */
  sameDiff: number
  /** 连续几轮验证失败数没有下降算没有收敛。 */
  noConverge: number
}

export const DEFAULT_LIMITS: ProgressLimits = { sameError: 3, sameFile: 5, sameDiff: 3, noConverge: 3 }

export interface ProgressObservation {
  /** 第几步（模型 → 工具一轮算一步）。 */
  step: number
  /** 写入类工具的目标文件（相对路径）。 */
  filePath?: string
  /** 本次工作区 diff 的指纹（用来识别「改了又撤」）。 */
  diffHash?: string
  /** 验证结果：失败条数 + 失败文本（用来做错误签名）。 */
  verify?: { failedCount: number; signature?: string }
}

export interface StallReport {
  stalled: boolean
  reasons: string[]
  counts: { error: number; file: number; diff: number; noConverge: number }
}

/** 把错误文本归一成签名：去掉行号、路径、耗时、临时目录，只留「错在哪类事上」。 */
export function signatureOf(text: string): string {
  const normalized = text
    .replace(/\r\n/g, '\n')
    .replace(/[A-Za-z]:\\[^\s:]+/g, '<path>')
    .replace(/\/[^\s:]*\/[^\s:]+/g, '<path>')
    .replace(/:\d+:\d+/g, ':<line>')
    .replace(/\b\d+ms\b/g, '<ms>')
    .replace(/\b\d+(\.\d+)?s\b/g, '<s>')
    .replace(/\b0x[0-9a-f]+\b/gi, '<addr>')
    .replace(/\b\d{4,}\b/g, '<n>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 600)
  return createHash('sha1').update(normalized).digest('hex').slice(0, 12)
}

export class ProgressTracker {
  private limits: ProgressLimits
  private errorCounts = new Map<string, number>()
  private fileEdits = new Map<string, number>()
  private diffCounts = new Map<string, number>()
  private failureHistory: number[] = []
  private lastStep = 0

  constructor(limits: Partial<ProgressLimits> = {}) {
    this.limits = { ...DEFAULT_LIMITS, ...limits }
  }

  observe(observation: ProgressObservation): void {
    this.lastStep = Math.max(this.lastStep, observation.step)

    if (observation.filePath) {
      const count = (this.fileEdits.get(observation.filePath) ?? 0) + 1
      this.fileEdits.set(observation.filePath, count)
    }
    if (observation.diffHash) {
      const count = (this.diffCounts.get(observation.diffHash) ?? 0) + 1
      this.diffCounts.set(observation.diffHash, count)
    }
    if (observation.verify) {
      this.failureHistory.push(observation.verify.failedCount)
      if (this.failureHistory.length > 12) this.failureHistory.shift()
      if (observation.verify.signature && observation.verify.failedCount > 0) {
        const key = signatureOf(observation.verify.signature)
        this.errorCounts.set(key, (this.errorCounts.get(key) ?? 0) + 1)
      }
    }
  }

  /** 验证通过或换策略之后清掉计数，避免一次成功之后还被历史拖累。 */
  reset(): void {
    this.errorCounts.clear()
    this.fileEdits.clear()
    this.diffCounts.clear()
    this.failureHistory = []
  }

  report(): StallReport {
    const reasons: string[] = []

    let worstError = 0
    let worstErrorKey = ''
    for (const [key, count] of this.errorCounts) {
      if (count > worstError) {
        worstError = count
        worstErrorKey = key
      }
    }
    if (worstError >= this.limits.sameError) {
      reasons.push(`同一个错误已经出现 ${worstError} 次（签名 ${worstErrorKey}），继续原样重试不会变好`)
    }

    let worstFile = 0
    let worstFileKey = ''
    for (const [file, count] of this.fileEdits) {
      if (count > worstFile) {
        worstFile = count
        worstFileKey = file
      }
    }
    if (worstFile >= this.limits.sameFile) {
      reasons.push(`${worstFileKey} 已被修改 ${worstFile} 次，说明还没找对问题`)
    }

    let worstDiff = 0
    for (const count of this.diffCounts.values()) worstDiff = Math.max(worstDiff, count)
    if (worstDiff >= this.limits.sameDiff) {
      reasons.push(`同一份改动出现 ${worstDiff} 次（改了又撤回），补丁在原地打转`)
    }

    let noConverge = 0
    const recent = this.failureHistory.slice(-this.limits.noConverge)
    if (recent.length === this.limits.noConverge && recent[0] > 0) {
      const nonIncreasing = recent.every((value, index) => index === 0 || value >= recent[index - 1])
      if (nonIncreasing) {
        noConverge = recent.length
        reasons.push(`连续 ${recent.length} 轮验证失败数没有下降（${recent.join(' → ')}）`)
      }
    }

    return {
      stalled: reasons.length > 0,
      reasons,
      counts: { error: worstError, file: worstFile, diff: worstDiff, noConverge },
    }
  }

  get step(): number {
    return this.lastStep
  }
}

/** 卡住时给模型的具体指令：先缩小、再观察、再换策略，最后才回滚。 */
export function stallGuidance(reasons: string[], attempt: number): string {
  const header =
    attempt <= 1
      ? '检测到你在原地打转，换一种做法，别再重复同样的修改：'
      : '同一个问题已经绕了多轮，先停下来按下面的顺序处理：'
  const steps =
    attempt <= 1
      ? [
          '1) 缩小范围：只保留一处最小改动，先把这一个错误消掉，其它问题先不管。',
          '2) 补充观察：重新读一遍报错涉及的源文件和验证命令输出，确认你改的是真正出错的地方。',
          '3) 换策略：如果同一处改了两遍还失败，说明假设错了，先验证假设（打印/单步/最小复现）。',
        ]
      : [
          '1) 停止继续修改，把当前改动回退到最近一个通过验证的检查点。',
          '2) 重新读需求与验收条件，确认目标本身有没有理解偏。',
          '3) 只做一个最小、可验证的改动，验证通过后再继续下一步。',
        ]
  return [header, ...reasons.map((reason) => `- ${reason}`), ...steps].join('\n')
}
