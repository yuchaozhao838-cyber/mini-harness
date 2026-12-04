/** 行级差异：给确认提示和 /diff 用。只依赖 LCS，不引第三方库。 */

const MAX_LINES = 800

export interface DiffOptions {
  context?: number
  maxLines?: number
}

interface Op {
  kind: 'keep' | 'del' | 'add'
  text: string
}

function splitLines(text: string): string[] {
  if (text === '') return []
  return text.replace(/\r\n/g, '\n').split('\n')
}

function lcsOps(before: string[], after: string[]): Op[] {
  const n = before.length
  const m = after.length
  const width = m + 1
  const table = new Int32Array((n + 1) * width)
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      table[i * width + j] =
        before[i] === after[j]
          ? table[(i + 1) * width + (j + 1)] + 1
          : Math.max(table[(i + 1) * width + j], table[i * width + (j + 1)])
    }
  }
  const ops: Op[] = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (before[i] === after[j]) {
      ops.push({ kind: 'keep', text: before[i] })
      i++
      j++
    } else if (table[(i + 1) * width + j] >= table[i * width + (j + 1)]) {
      ops.push({ kind: 'del', text: before[i] })
      i++
    } else {
      ops.push({ kind: 'add', text: after[j] })
      j++
    }
  }
  while (i < n) ops.push({ kind: 'del', text: before[i++] })
  while (j < m) ops.push({ kind: 'add', text: after[j++] })
  return ops
}

/** 生成带上下文的紧凑 diff；没有变化返回空字符串。 */
export function lineDiff(before: string, after: string, options: DiffOptions = {}): string {
  if (before === after) return ''
  const context = options.context ?? 2
  const maxLines = options.maxLines ?? 40
  const a = splitLines(before)
  const b = splitLines(after)

  if (a.length > MAX_LINES || b.length > MAX_LINES) {
    return `（文件太大，不展开差异：${a.length} 行 → ${b.length} 行）`
  }

  const ops = lcsOps(a, b)
  const changed = ops.map((op, index) => ({ op, index })).filter((x) => x.op.kind !== 'keep')
  if (changed.length === 0) return ''

  const keepSet = new Set<number>()
  for (const { index } of changed) {
    for (let k = Math.max(0, index - context); k <= Math.min(ops.length - 1, index + context); k++) {
      keepSet.add(k)
    }
  }

  const lines: string[] = []
  const firstKept = Math.min(...keepSet)
  const lastKept = Math.max(...keepSet)
  if (firstKept > 0) lines.push('  …')
  let previousKept = -1
  for (let index = 0; index < ops.length; index++) {
    if (!keepSet.has(index)) continue
    if (previousKept !== -1 && index > previousKept + 1) lines.push('  …')
    const op = ops[index]
    const prefix = op.kind === 'del' ? '- ' : op.kind === 'add' ? '+ ' : '  '
    lines.push(`${prefix}${op.text}`)
    previousKept = index
    if (lines.length >= maxLines) {
      lines.push('  …（差异过长，已截断）')
      break
    }
  }
  if (lastKept < ops.length - 1 && !lines[lines.length - 1].includes('已截断')) lines.push('  …')

  const added = ops.filter((o) => o.kind === 'add').length
  const removed = ops.filter((o) => o.kind === 'del').length
  lines.push(`  （+${added} / -${removed}）`)
  return lines.join('\n')
}

/** 统计增删行数，不生成文本。 */
export function diffStat(before: string, after: string): { added: number; removed: number } {
  if (before === after) return { added: 0, removed: 0 }
  const ops = lcsOps(splitLines(before), splitLines(after))
  return {
    added: ops.filter((o) => o.kind === 'add').length,
    removed: ops.filter((o) => o.kind === 'del').length,
  }
}
