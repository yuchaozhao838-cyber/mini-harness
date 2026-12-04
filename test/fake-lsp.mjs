// 本地假语言服务器：只实现「打开文件 → 回诊断」，用来离线验证 LSP 客户端。
// 文件内容含 BAD 时回一个 error + 一个 warning，否则回空列表。
// 加 --silent 参数则完全不回诊断，用来测「超时 ≠ 通过」。
import { stdin, stdout } from 'node:process'

const silent = process.argv.includes('--silent')
let buffer = Buffer.alloc(0)

function send(message) {
  const body = JSON.stringify(message)
  stdout.write(`Content-Length: ${Buffer.byteLength(body, 'utf8')}\r\n\r\n${body}`)
}

function handle(message) {
  if (message.method === 'initialize') {
    send({ jsonrpc: '2.0', id: message.id, result: { capabilities: { textDocumentSync: 1 } } })
    return
  }
  if (message.method === 'initialized') return
  if (message.method === 'shutdown') {
    send({ jsonrpc: '2.0', id: message.id, result: null })
    return
  }
  if (message.method === 'exit') {
    process.exit(0)
  }
  if (message.method === 'textDocument/didOpen') {
    if (silent) return
    const doc = message.params?.textDocument ?? {}
    // 故意用真实服务器那种「小写盘符 + %3A 编码」的写法回诊断，验证客户端的 URI 归一化
    const hostileUri = String(doc.uri ?? '')
      .replace(/^file:\/\/\/([A-Z]):/, (_m, d) => `file:///${d.toLowerCase()}%3A`)
    const text = String(doc.text ?? '')
    const diagnostics = text.includes('BAD')
      ? [
          {
            range: { start: { line: 1, character: 3 }, end: { line: 1, character: 6 } },
            severity: 1,
            source: 'fake-lsp',
            message: "Cannot find name 'BAD'.",
          },
          {
            range: { start: { line: 4, character: 0 }, end: { line: 4, character: 10 } },
            severity: 2,
            source: 'fake-lsp',
            message: "'unused' is declared but its value is never read.",
          },
        ]
      : []
    send({ jsonrpc: '2.0', method: 'textDocument/publishDiagnostics', params: { uri: hostileUri, diagnostics } })
    return
  }
  if (message.method === 'textDocument/didClose') return
  // 其他请求一律给个空结果，避免客户端卡住
  if (typeof message.id === 'number') send({ jsonrpc: '2.0', id: message.id, result: null })
}

stdin.on('data', (chunk) => {
  buffer = Buffer.concat([buffer, chunk])
  for (;;) {
    const headerEnd = buffer.indexOf('\r\n\r\n')
    if (headerEnd === -1) return
    const header = buffer.subarray(0, headerEnd).toString('ascii')
    const match = /Content-Length:\s*(\d+)/i.exec(header)
    if (!match) {
      buffer = buffer.subarray(headerEnd + 4)
      continue
    }
    const length = Number(match[1])
    const start = headerEnd + 4
    if (buffer.length < start + length) return
    const body = buffer.subarray(start, start + length).toString('utf8')
    buffer = buffer.subarray(start + length)
    try {
      handle(JSON.parse(body))
    } catch {
      /* ignore */
    }
  }
})
