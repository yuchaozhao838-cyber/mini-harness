// 用 Edge（headless）截一张界面图，顺便可以在截图前跑一段页面脚本。
// 用法: node scripts/ui-shot.mjs <url> <输出png> [等待毫秒] [页面脚本]
// 例:   node scripts/ui-shot.mjs http://127.0.0.1:4319 docs/ui-settings.png 1500 "document.querySelector('#settingsBtn').click()"
import { spawn } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'

const url = process.argv[2] ?? 'http://127.0.0.1:4319'
const out = process.argv[3] ?? 'ui-shot.png'
const waitMs = Number(process.argv[4] ?? 1500)
// 页面脚本：直接给表达式，或 @文件路径（避免命令行引号/BOM 被宿主吞掉）
const pageScriptRaw = process.argv[5] ?? ''
const pageScript = pageScriptRaw.startsWith('@')
  ? readFileSync(pageScriptRaw.slice(1), 'utf8').replace(/^\uFEFF/, '')
  : pageScriptRaw

const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
const port = 9400 + Math.floor(Math.random() * 200)
const profile = resolve('test', 'tmp-edge-shot')

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const browser = spawn(
  EDGE,
  [
    '--headless=new',
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profile}`,
    '--window-size=1680,1050',
    '--force-device-scale-factor=1.25',
    '--hide-scrollbars',
    '--no-first-run',
    '--disable-extensions',
    url,
  ],
  { stdio: 'ignore', detached: true },
)
browser.unref()

async function target() {
  for (let i = 0; i < 60; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
      const page = list.find((t) => t.type === 'page' && /^http/.test(t.url))
      if (page) return page
    } catch {
      /* 还没起来 */
    }
    await sleep(250)
  }
  throw new Error('Edge 没起来（CDP 连不上）')
}

const page = await target()
const socket = new WebSocket(page.webSocketDebuggerUrl)
const pending = new Map()
let id = 0
socket.addEventListener('message', (event) => {
  const message = JSON.parse(event.data)
  if (message.id && pending.has(message.id)) {
    pending.get(message.id)(message)
    pending.delete(message.id)
  }
})
await new Promise((done) => socket.addEventListener('open', done))

const send = (method, params = {}) =>
  new Promise((done) => {
    const current = ++id
    pending.set(current, done)
    socket.send(JSON.stringify({ id: current, method, params }))
  })

await send('Page.enable')
await send('Runtime.enable')
await sleep(waitMs)
if (pageScript) {
  const result = await send('Runtime.evaluate', { expression: pageScript, awaitPromise: true })
  if (result.result?.exceptionDetails) console.error('页面脚本报错:', JSON.stringify(result.result.exceptionDetails).slice(0, 300))
  await sleep(900)
}
const shot = await Promise.race([
  send('Page.captureScreenshot', { format: 'png' }),
  sleep(15_000).then(() => null),
])
if (!shot?.result?.data) throw new Error('截图超时')
mkdirSync(dirname(out), { recursive: true })
writeFileSync(out, Buffer.from(shot.result.data, 'base64'))
console.log(`截图已保存: ${out}`)
try {
  process.kill(browser.pid)
} catch {
  /* 已经退了 */
}
process.exit(0)
