// 一次会话里拍多张图：深色/浅色/对话。用于设计校验。
import { spawn } from 'node:child_process'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const url = process.argv[2] ?? 'http://127.0.0.1:4331'
const outDir = process.argv[3] ?? 'docs'
const message = process.argv[4] ?? '看一下这个项目'

const candidates = [
  join(process.env['PROGRAMFILES(X86)'] ?? 'C:\\Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
  join(process.env.PROGRAMFILES ?? 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe'),
]
const exe = candidates.find((p) => existsSync(p))
if (!exe) {
  console.error('没有浏览器')
  process.exit(1)
}

const port = 9341
const child = spawn(exe, [
  '--headless=new',
  '--disable-gpu',
  '--hide-scrollbars',
  '--no-first-run',
  '--no-default-browser-check',
  `--remote-debugging-port=${port}`,
  `--user-data-dir=${join(tmpdir(), `mh-shots-${Date.now()}`)}`,
  '--window-size=1440,900',
  'about:blank',
], { stdio: 'ignore' })

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let page
for (let i = 0; i < 60 && !page; i++) {
  try {
    const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
    page = list.find((t) => t.type === 'page')
  } catch {
    /* wait */
  }
  if (!page) await sleep(250)
}

const socket = new WebSocket(page.webSocketDebuggerUrl)
let id = 0
const pending = new Map()
socket.addEventListener('message', (event) => {
  const message = JSON.parse(event.data)
  if (message.id && pending.has(message.id)) {
    pending.get(message.id)(message.result)
    pending.delete(message.id)
  }
})
const send = (method, params = {}) =>
  new Promise((resolve) => {
    const messageId = ++id
    pending.set(messageId, resolve)
    socket.send(JSON.stringify({ id: messageId, method, params }))
  })
const evaluate = async (expression) => {
  const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
  return result?.result?.value
}
const shot = async (name) => {
  const result = await send('Page.captureScreenshot', { format: 'png' })
  const file = join(outDir, name)
  writeFileSync(file, Buffer.from(result.data, 'base64'))
  console.log('已保存', file)
}

await new Promise((resolve) => socket.addEventListener('open', resolve))
await send('Runtime.enable')
await send('Page.enable')
await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })

await send('Page.navigate', { url })
await sleep(2200)
await evaluate("localStorage.setItem('mh-theme','light')")
await send('Page.reload')
await sleep(1800)
await shot('ui-empty.png')

await evaluate("localStorage.setItem('mh-theme','dark')")
await send('Page.reload')
await sleep(1800)
await shot('ui-dark.png')

await evaluate("localStorage.setItem('mh-theme','light')")
await send('Page.reload')
await sleep(1500)
await fetch(`${url}/api/message`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ text: message }),
})
await sleep(3500)
await shot('ui-chat.png')

socket.close()
child.kill()
process.exit(0)
