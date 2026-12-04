// 本地假模型服务：验证真实 SSE 路径（不需要 API key）。
// FAKE_MODE=read  → 调 read_file，刻意把 arguments 拆成两个分片
// FAKE_MODE=write → 调 write_file
// FAKE_MODE=loop  → 永远返回工具调用（用来测最大步数）
// FAKE_MODE=slow  → 吐一个字就挂住（用来测中断）
// FAKE_MODE=flaky → 前 FAKE_FAILS 次返回 429，之后正常（用来测退避重试）
// FAKE_MODE=compact → 摘要请求返回短摘要，普通请求返回长文本（用来测自动压缩）
// FAKE_MODE=sub / todo / write 见下
import { createServer } from 'node:http'

const MODE = process.env.FAKE_MODE ?? 'read'
const FAILS = Number(process.env.FAKE_FAILS ?? 2)
let hits = 0

const server = createServer((req, res) => {
  let body = ''
  req.on('data', (d) => (body += d))
  req.on('end', () => {
    let parsed = {}
    try {
      parsed = JSON.parse(body || '{}')
    } catch {
      /* ignore */
    }
    const messages = Array.isArray(parsed.messages) ? parsed.messages : []
    const hasToolResult = messages.some((m) => m.role === 'tool')
    const toolRounds = messages.filter((m) => m.role === 'assistant' && m.tool_calls).length

    hits++

    if (MODE === 'flaky' && hits <= FAILS) {
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '0' })
      res.end(JSON.stringify({ error: { message: 'rate limited (fake)' } }))
      return
    }

    if (MODE === 'deny') {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'bad api key (fake)' } }))
      return
    }

    if (MODE === 'compactfail') {
      const last = messages[messages.length - 1]
      const lastText = typeof last?.content === 'string' ? last.content : ''
      if (lastText.includes('压缩成要点摘要')) {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'summary rejected (fake)' } }))
        return
      }
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' })
      for (const ch of '好，继续。') {
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: ch } }] })}\n\n`)
      }
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`)
      res.write('data: [DONE]\n\n')
      res.end()
      return
    }

    if (MODE === 'compact') {
      const last = messages[messages.length - 1]
      const lastText = typeof last?.content === 'string' ? last.content : ''
      const isSummary = lastText.includes('压缩成要点摘要')
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' })
      const emit = (text) => {
        for (const ch of text) res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: ch } }] })}\n\n`)
        res.write(
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } })}\n\n`,
        )
        res.write('data: [DONE]\n\n')
        res.end()
      }
      emit(isSummary ? '摘要：用户要写一个功能，已经读完了相关文件。' : '好，继续。')
      return
    }

    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    })
    const send = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`)
    const callTool = (name, args) => {
      send({
        choices: [
          {
            index: 0,
            delta: { tool_calls: [{ index: 0, id: 'call_a', type: 'function', function: { name, arguments: '' } }] },
          },
        ],
      })
      const raw = JSON.stringify(args)
      const cut = Math.max(1, Math.floor(raw.length / 2))
      send({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: raw.slice(0, cut) } }] } }] })
      send({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: raw.slice(cut) } }] } }] })
      send({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })
      res.write('data: [DONE]\n\n')
      res.end()
    }
    const say = (text, usage) => {
      for (const ch of text) send({ choices: [{ index: 0, delta: { content: ch } }] })
      send({
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        usage: usage ?? { prompt_tokens: 120, completion_tokens: 20, total_tokens: 140 },
      })
      res.write('data: [DONE]\n\n')
      res.end()
    }

    if (MODE === 'slow') {
      send({ choices: [{ index: 0, delta: { content: '慢' } }] })
      return // 不结束响应，等客户端中断
    }

    if (MODE === 'loop') {
      callTool('list_dir', { path: '.' })
      return
    }

    if (MODE === 'sub') {
      const system = messages.find((m) => m.role === 'system')?.content ?? ''
      if (system.includes('子 agent')) return say('子任务完成：在 3 个文件里找到了用法。')
      if (!hasToolResult) {
        return callTool('task', { description: '找用法', prompt: '在仓库里找 grep 的所有调用点' })
      }
      return say('汇总好了。')
    }

    if (MODE === 'todo') {
      if (!hasToolResult) {
        return callTool('todo_write', {
          items: [
            { content: '读代码', status: 'completed' },
            { content: '改实现', status: 'in_progress' },
            { content: '跑测试', status: 'pending' },
          ],
        })
      }
      return say('计划列好了。')
    }

    if (MODE === 'write') {
      if (!hasToolResult) return callTool('write_file', { path: 'agent-out.txt', content: 'written by agent\n' })
      return say('写好了。')
    }

    // MODE=read（默认）
    if (!hasToolResult) {
      send({ choices: [{ index: 0, delta: { role: 'assistant', content: '让我看看 package.json。' } }] })
      return callTool('read_file', { path: 'package.json' })
    }
    if (toolRounds < 1) return say('还没读到。')
    say('读到了 package.json，它定义了 mini-harness。')
  })
})

server.listen(Number(process.env.PORT ?? 0), '127.0.0.1', () => {
  console.log(`PORT=${server.address().port}`)
})
