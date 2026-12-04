import { chatStream } from './llm.ts'
import type { Config, Message } from './llm.ts'

export const SUMMARY_SYSTEM = '你是一个对话摘要器，只输出摘要，不要寒暄。'

export const SUMMARY_INSTRUCTION =
  '把下面的对话压缩成要点摘要。必须保留：用户的原始目标、已经做过的改动（含文件路径）、未完成的事项、关键结论。用简洁的 Markdown 列表。'

/** 把消息历史拍成纯文本，供摘要器阅读。 */
export function transcriptOf(messages: Message[], toolLimit = 400): string {
  return messages
    .filter((m) => m.role !== 'system')
    .map((m) => {
      if (m.role === 'tool') return `[工具结果] ${String(m.content).slice(0, toolLimit)}`
      if (m.role === 'assistant') return `[助手] ${m.content ?? '(调用了工具)'}`
      return `[用户] ${String(m.content)}`
    })
    .join('\n')
}

/** 让模型把历史压成摘要。失败抛错，由调用方决定是否忽略。 */
export async function summarize(config: Config, messages: Message[], signal?: AbortSignal): Promise<string> {
  const transcript = transcriptOf(messages)
  if (!transcript.trim()) throw new Error('没有可压缩的历史')

  const res = await chatStream({
    config: { ...config, temperature: 0 },
    messages: [
      { role: 'system', content: SUMMARY_SYSTEM },
      { role: 'user', content: `${SUMMARY_INSTRUCTION}\n\n${transcript}` },
    ],
    signal,
  })

  const summary = res.content.trim()
  if (!summary) throw new Error('模型没有返回摘要')
  return summary
}
