import type { Config } from './config.ts'
import { Agent } from './agent.ts'
import { createTools } from './tools.ts'
import type { Tool } from './tools.ts'
import { runPool } from './parallel.ts'

/** 子 agent 的系统提示词（测试会靠这句话识别子 agent 请求）。 */
export const SUBAGENT_SYSTEM = [
  '你是一个子 agent，被主 agent 派来处理一个独立的小任务。',
  '你看不到主对话的历史，只有下面这段任务描述。',
  '你只能用只读工具（读文件、搜索、列目录），不能修改任何文件。',
  '完成后用简洁的要点汇报结论，不要复述过程。',
  '用用户使用的语言回答。',
].join(' ')

const MAX_RESULT = 4_000

export interface SubagentResult {
  text: string
  steps: number
  promptTokens: number
  completionTokens: number
}

export async function runSubagent(
  config: Config,
  task: { description: string; prompt: string },
  signal?: AbortSignal,
): Promise<SubagentResult> {
  const childConfig: Config = {
    ...config,
    system: SUBAGENT_SYSTEM,
    maxSteps: Math.min(8, Math.max(3, config.maxSteps)),
    // 子 agent 只读，且不接受交互式确认
    permissionMode: 'read-only',
    yes: false,
    temperature: 0,
  }

  const childTools = createTools(childConfig).filter((t) => t.risk === 'read')
  const agent = new Agent(childConfig, childTools)

  const result = await agent.send(
    `任务：${task.description}\n\n${task.prompt}`,
    {
      onStep() {
        /* 子 agent 不打印中间过程 */
      },
    },
    signal,
  )

  return {
    text: result.text.slice(0, MAX_RESULT),
    steps: result.steps,
    promptTokens: agent.totals.prompt,
    completionTokens: agent.totals.completion,
  }
}

export interface SubagentTask {
  description: string
  prompt: string
}

export interface ParallelSubagentResult extends SubagentResult {
  description: string
}

/**
 * 并行跑多个只读子任务（多 Agent 的最小子集：并行调研，不是自由讨论网络）。
 * 有界并发，单个子任务失败不影响其它；结果按输入顺序返回。
 */
export async function runSubagentsParallel(
  config: Config,
  tasks: SubagentTask[],
  options: { concurrency?: number; signal?: AbortSignal } = {},
): Promise<ParallelSubagentResult[]> {
  const limit = options.concurrency ?? 3
  const results = await runPool(
    tasks,
    async (task) => {
      try {
        const result = await runSubagent(config, task, options.signal)
        return { description: task.description, ...result }
      } catch (error) {
        return {
          description: task.description,
          text: `子任务失败：${error instanceof Error ? error.message : String(error)}`,
          steps: 0,
          promptTokens: 0,
          completionTokens: 0,
        } satisfies ParallelSubagentResult
      }
    },
    limit,
  )
  return results
}

/** 把子 agent 包成一个 `task` 工具。 */
export function createTaskTool(config: Config): Tool {
  return {
    spec: {
      type: 'function',
      function: {
        name: 'task',
        description:
          '把一个独立的子任务交给子 agent 处理。子 agent 有独立上下文、只能用只读工具，完成后返回结论。适合：大范围搜索、独立调研、验证某个假设——这些事情不该占满主对话的上下文。',
        parameters: {
          type: 'object',
          properties: {
            description: { type: 'string', description: '三五个字的任务标题' },
            prompt: { type: 'string', description: '完整任务描述。子 agent 看不到当前对话，必须自包含。' },
            tasks: {
              type: 'array',
              description: '一次派发多个独立子任务：并行跑（最多 3 个一组），结果按顺序汇总。和 description/prompt 二选一。',
              items: {
                type: 'object',
                properties: {
                  description: { type: 'string' },
                  prompt: { type: 'string' },
                },
                required: ['description', 'prompt'],
              },
            },
          },
          required: [],
        },
      },
    },
    risk: 'read',
    summary: (args) => {
      if (Array.isArray(args.tasks)) return `${args.tasks.length} 个子任务（并行）`
      const description = typeof args.description === 'string' ? args.description : '子任务'
      const prompt = typeof args.prompt === 'string' ? args.prompt : ''
      return `${description}（${prompt.length} 字符）`
    },
    async run(args, ctx) {
      // 并行派发：tasks 数组
      if (Array.isArray(args.tasks) && args.tasks.length > 0) {
        const tasks: SubagentTask[] = []
        for (const [index, item] of args.tasks.entries()) {
          if (!item || typeof item !== 'object') throw new Error(`tasks[${index}] 必须是对象`)
          const entry = item as Record<string, unknown>
          const description = typeof entry.description === 'string' ? entry.description.trim() : ''
          const prompt = typeof entry.prompt === 'string' ? entry.prompt.trim() : ''
          if (!prompt) throw new Error(`tasks[${index}].prompt 不能为空`)
          if (prompt.length > 8_000) throw new Error(`tasks[${index}].prompt 过长（上限 8000 字符）`)
          tasks.push({ description: description || `子任务${index + 1}`, prompt })
        }
        if (tasks.length > 8) throw new Error('一次最多派发 8 个子任务')
        const results = await runSubagentsParallel(config, tasks, { concurrency: 3, signal: ctx.signal })
        const lines = results.map((result, index) => {
          const body = result.text.trim() || '（没有产出结论）'
          return `${index + 1}. ${result.description}（${result.steps} 步）：\n${body}`
        })
        return `${results.length} 个子任务并行完成：\n${lines.join('\n\n')}`
      }

      const description = typeof args.description === 'string' ? args.description.trim() : ''
      const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : ''
      if (!prompt) throw new Error('prompt 不能为空')
      if (prompt.length > 8_000) throw new Error('prompt 过长（上限 8000 字符），请精简后再派发')

      const result = await runSubagent(config, { description: description || '子任务', prompt }, ctx.signal)
      if (!result.text.trim()) return `子任务「${description}」没有产出结论（${result.steps} 步）。`
      return `子任务「${description}」完成（${result.steps} 步）：\n${result.text}`
    },
  }
}
