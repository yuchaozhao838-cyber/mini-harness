import type { Config } from './config.ts'
import { compactThreshold } from './config.ts'
import { summarize } from './compact.ts'
import { chatStream } from './llm.ts'
import type { Message, RetryInfo, ToolCall, Usage } from './llm.ts'
import { decide } from './permissions.ts'
import { findTool, relFromWorkspace, specsOf } from './tools.ts'
import type { Tool, ToolContext } from './tools.ts'

export interface TurnEvents {
  onText?: (chunk: string) => void
  onToolStart?: (name: string, summary: string, risk: 'read' | 'write' | 'exec', id?: string) => void
  onToolEnd?: (name: string, ok: boolean, output: string, id?: string) => void
  /** 一轮结束、准备再问模型时触发。 */
  onStep?: (step: number) => void
  /** 写操作执行前的钩子（用于快照）。 */
  onBeforeMutate?: (name: string, args: Record<string, unknown>) => Promise<void> | void
  /** 需要用户批准时调用；缺省按拒绝处理。 */
  confirm?: (question: string) => Promise<boolean>
  /** 自动压缩上下文之后触发。 */
  onCompact?: (tokensBefore: number, tokensAfter: number) => void
  /** 接口限流/网关错误，正在退避重试。 */
  onRetry?: (info: RetryInfo) => void
}

export interface TurnResult {
  text: string
  steps: number
  usage?: Usage
  aborted?: boolean
}

export interface Totals {
  prompt: number
  completion: number
  turns: number
}

export interface AgentDeps {
  /** 换掉底层模型调用（测试用）。 */
  chat?: typeof chatStream
}

/** 一轮里最多同时跑几个只读工具。 */
export const MAX_PARALLEL_TOOLS = 4

/** 只读工具可以并发，写操作和命令必须串行（确认提示与快照不能并发）。 */
export function partitionToolCalls(
  tools: Tool[],
  calls: ToolCall[],
): { parallel: ToolCall[]; serial: ToolCall[] } {
  const parallel: ToolCall[] = []
  const serial: ToolCall[] = []
  for (const call of calls) {
    const tool = findTool(tools, call.function.name)
    if (tool && tool.risk === 'read') parallel.push(call)
    else serial.push(call)
  }
  return { parallel, serial }
}

/** 粗估 token：中日文约 1 token/字，英文约 1 token/4 字符，取 1/3 作折中。 */
export function estimateTokens(messages: Message[]): number {
  let chars = 0
  for (const m of messages) {
    if ('content' in m && typeof m.content === 'string') chars += m.content.length
    if (m.role === 'assistant' && m.tool_calls) {
      for (const call of m.tool_calls) chars += call.function.name.length + call.function.arguments.length
    }
    chars += 12
  }
  return Math.ceil(chars / 3)
}

/** agent 主循环：模型 → 工具 → 模型，直到模型给出最终回答。 */
export class Agent {
  config: Config
  tools: Tool[]
  messages: Message[]
  totals: Totals = { prompt: 0, completion: 0, turns: 0 }
  private deps: AgentDeps

  constructor(config: Config, tools: Tool[], messages?: Message[], deps: AgentDeps = {}) {
    this.config = config
    this.tools = tools
    this.messages = messages?.length ? messages : [{ role: 'system', content: config.system }]
    this.deps = deps
  }

  reset(): void {
    this.messages = [{ role: 'system', content: this.config.system }]
  }

  get contextTokens(): number {
    return estimateTokens(this.messages)
  }

  replaceSystem(system: string): void {
    this.messages[0] = { role: 'system', content: system }
  }

  /** 用摘要替换全部历史，只留 system + 摘要。 */
  compactTo(summary: string): void {
    this.messages = [
      { role: 'system', content: this.config.system },
      { role: 'user', content: `以下是此前对话的摘要，请以此为基础继续：\n\n${summary}` },
      { role: 'assistant', content: '明白，我接着来。' },
    ]
  }

  /** 上下文是否已经超过自动压缩阈值。 */
  shouldCompact(): boolean {
    if (!this.config.autoCompact) return false
    if (this.messages.length < 4) return false
    return this.contextTokens > compactThreshold(this.config)
  }

  /** 把历史摘要成一条消息，用模型自己压。 */
  async autoCompact(signal?: AbortSignal): Promise<void> {
    const summary = await summarize(this.config, this.messages, signal)
    this.compactTo(summary)
  }

  async send(userText: string, events: TurnEvents = {}, signal?: AbortSignal): Promise<TurnResult> {
    this.messages.push({ role: 'user', content: userText })

    const specs = this.config.tools ? specsOf(this.tools) : undefined
    let usage: Usage | undefined
    let lastText = ''
    this.totals.turns++

    for (let step = 1; step <= this.config.maxSteps; step++) {
      if (this.shouldCompact()) {
        try {
          const before = this.contextTokens
          await this.autoCompact(signal)
          events.onCompact?.(before, this.contextTokens)
        } catch {
          /* 压缩失败就带着原历史继续，不影响本轮 */
        }
      }

      let result
      try {
        result = await this.call(specs, events, signal)
      } catch (error) {
        if (signal?.aborted) {
          this.messages.pop()
          return { text: '', steps: step, aborted: true }
        }
        const message = error instanceof Error ? error.message : String(error)
        // reasoning 类模型不接受 temperature，自动降级重试一次
        if (/temperature/i.test(message) && this.config.temperature > 0) {
          this.config.temperature = 0
          result = await this.call(specs, events, signal)
        } else {
          this.messages.pop()
          throw error
        }
      }

      if (result.usage) {
        usage = result.usage
        this.totals.prompt += result.usage.prompt_tokens ?? 0
        this.totals.completion += result.usage.completion_tokens ?? 0
      }
      lastText = result.content

      if (result.toolCalls.length === 0) {
        this.messages.push({ role: 'assistant', content: result.content })
        return { text: result.content, steps: step, usage }
      }

      this.messages.push({
        role: 'assistant',
        content: result.content || null,
        tool_calls: result.toolCalls,
      })

      const outputs = await this.runToolBatch(result.toolCalls, events, signal)
      // 每个 tool_call 都必须有对应的 tool 消息，否则下一轮请求会被接口拒绝
      for (const call of result.toolCalls) {
        this.messages.push({ role: 'tool', tool_call_id: call.id, content: outputs.get(call.id) ?? '（未执行）' })
      }

      if (signal?.aborted) return { text: lastText, steps: step, aborted: true }

      if (step === this.config.maxSteps) {
        return { text: `${lastText}\n\n（已达最大步数 ${this.config.maxSteps}，停止）`, steps: step, usage }
      }

      events.onStep?.(step)
    }

    return { text: lastText, steps: this.config.maxSteps, usage }
  }

  private async call(specs: ReturnType<typeof specsOf> | undefined, events: TurnEvents, signal?: AbortSignal) {
    const chat = this.deps.chat ?? chatStream
    let streamed = false
    const result = await chat({
      config: this.config,
      messages: this.messages,
      tools: specs,
      onText: (delta) => {
        streamed = true
        events.onText?.(delta)
      },
      signal,
      onRetry: events.onRetry,
    })
    // 有的 provider/注入实现直接返回整段文本、不走流式回调，这里补一次，保证界面不会空着
    if (!streamed && result.content) events.onText?.(result.content)
    return result
  }

  /**
   * 执行一轮里所有工具调用：只读并发、写与命令串行。
   * 返回 Map<tool_call_id, output>，调用方按原始顺序落库，保证消息顺序与模型一致。
   */
  private async runToolBatch(
    calls: ToolCall[],
    events: TurnEvents,
    signal?: AbortSignal,
  ): Promise<Map<string, string>> {
    const outputs = new Map<string, string>()
    const { parallel, serial } = partitionToolCalls(this.tools, calls)

    for (let i = 0; i < parallel.length; i += MAX_PARALLEL_TOOLS) {
      if (signal?.aborted) break
      const batch = parallel.slice(i, i + MAX_PARALLEL_TOOLS)
      const results = await Promise.all(batch.map((call) => this.runTool(call, events, signal)))
      batch.forEach((call, index) => outputs.set(call.id, results[index]))
    }

    for (const call of serial) {
      if (signal?.aborted) break
      outputs.set(call.id, await this.runTool(call, events, signal))
    }

    for (const call of calls) {
      if (!outputs.has(call.id)) outputs.set(call.id, '[已中断] 本轮剩余操作未执行')
    }
    return outputs
  }

  private async runTool(call: ToolCall, events: TurnEvents, signal?: AbortSignal): Promise<string> {
    const name = call.function.name
    const tool = findTool(this.tools, name)

    let args: Record<string, unknown> = {}
    if (call.function.arguments.trim()) {
      try {
        const parsed = JSON.parse(call.function.arguments)
        if (parsed && typeof parsed === 'object') args = parsed as Record<string, unknown>
      } catch {
        return `错误：工具参数不是合法 JSON：${call.function.arguments.slice(0, 200)}`
      }
    }

    if (!tool) {
      const msg = `错误：没有名为 ${name} 的工具。可用工具：${this.tools.map((t) => t.spec.function.name).join(', ')}`
      events.onToolStart?.(name, JSON.stringify(args).slice(0, 80), 'read', call.id)
      events.onToolEnd?.(name, false, msg, call.id)
      return msg
    }

    const absPath = tool.pathOf?.(args)
    const decision = decide({
      mode: this.config.permissionMode,
      rules: this.config.rules,
      tool: name,
      risk: tool.risk,
      path: absPath ? relFromWorkspace(this.config.workspace, absPath) : undefined,
      command: tool.commandOf?.(args),
      autoApprove: this.config.yes,
      allowOutside: this.config.allowOutsideWrites,
    })

    events.onToolStart?.(name, tool.summary(args), tool.risk, call.id)

    if (decision.action === 'deny') {
      const msg = `被权限策略拒绝：${decision.reason}。请换一种做法，或让用户调整 .mini-harness/config.json 里的 permissions。`
      events.onToolEnd?.(name, false, msg, call.id)
      return msg
    }

    if (decision.action === 'ask') {
      let question = `${tool.summary(args)}　—　${decision.reason}`
      if (tool.preview) {
        try {
          const preview = (await tool.preview(args)).trim()
          if (preview) question += `\n${preview}`
        } catch {
          /* 预览失败不影响确认流程 */
        }
      }
      const approved = events.confirm ? await events.confirm(question) : false
      if (!approved) {
        const msg = '用户拒绝了这个操作，没有改动任何文件。'
        events.onToolEnd?.(name, false, msg, call.id)
        return msg
      }
    }

    if (tool.risk !== 'read') {
      try {
        await events.onBeforeMutate?.(name, args)
      } catch {
        /* 快照失败不应该阻止操作 */
      }
    }

    const ctx: ToolContext = { signal }

    try {
      const output = await tool.run(args, ctx)
      events.onToolEnd?.(name, true, output, call.id)
      return output
    } catch (error) {
      const msg = `错误：${error instanceof Error ? error.message : String(error)}`
      events.onToolEnd?.(name, false, msg, call.id)
      return msg
    }
  }
}
