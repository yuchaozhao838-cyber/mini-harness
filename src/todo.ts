/** 待办清单：多步任务的计划载体，模型通过 todo_write 维护。 */

export type TodoStatus = 'pending' | 'in_progress' | 'completed'

export interface TodoItem {
  content: string
  status: TodoStatus
}

const MARKS: Record<TodoStatus, string> = {
  pending: '○',
  in_progress: '◐',
  completed: '●',
}

export const STATUSES: TodoStatus[] = ['pending', 'in_progress', 'completed']

export function isStatus(value: unknown): value is TodoStatus {
  return typeof value === 'string' && (STATUSES as string[]).includes(value)
}

/** 规整模型传来的待办数组：容忍缺字段、错状态、超长文本。 */
export function normalizeTodos(input: unknown): TodoItem[] {
  if (!Array.isArray(input)) return []
  const items: TodoItem[] = []
  for (const raw of input.slice(0, 30)) {
    if (!raw || typeof raw !== 'object') continue
    const record = raw as Record<string, unknown>
    const content = typeof record.content === 'string' ? record.content.trim() : ''
    if (!content) continue
    items.push({
      content: content.slice(0, 200),
      status: isStatus(record.status) ? record.status : 'pending',
    })
  }
  return items
}

export class TodoStore {
  items: TodoItem[] = []
  /** 每次更新自增，主循环据此判断要不要重绘。 */
  revision = 0

  set(items: TodoItem[]): void {
    this.items = items
    this.revision++
  }

  get counts(): { total: number; completed: number; inProgress: number } {
    return {
      total: this.items.length,
      completed: this.items.filter((i) => i.status === 'completed').length,
      inProgress: this.items.filter((i) => i.status === 'in_progress').length,
    }
  }

  get isEmpty(): boolean {
    return this.items.length === 0
  }

  /** 给模型看的紧凑文本（也作为工具返回值）。 */
  toText(): string {
    if (this.items.length === 0) return '待办已清空。'
    const { total, completed } = this.counts
    const lines = this.items.map((item, i) => `${MARKS[item.status]} ${i + 1}. ${item.content}`)
    return `待办 ${completed}/${total}\n${lines.join('\n')}`
  }
}
