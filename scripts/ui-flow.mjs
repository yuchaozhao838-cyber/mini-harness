// 可视化流程验证：打开页面 → 发消息 → 截权限弹窗 → 点允许 → 再截结果
import { spawn } from 'node:child_process'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const url = process.argv[2] ?? 'http://127.0.0.1:4321'
const text = process.argv[3] ?? '把这个项目的说明写进 agent-out.txt'
const shotA = process.argv[4] ?? 'ui-perm.png'
const shotB = process.argv[5] ?? 'ui-done.png'
const theme = process.argv[6] ?? 'light'

const candidates = [
  join(process.env['PROGRAMFILES(X86)'] ?? 'C:\\Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
  join(process.env.PROGRAMFILES ?? 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe'),
]
const exe = candidates.find((p) => existsSync(p))
if (!exe) {
  console.error('没有浏览器')
  process.exit(1)
}

const port = 9335
const child = spawn(exe, [
  '--headless=new',
  '--disable-gpu',
  '--hide-scrollbars',
  '--no-first-run',
  '--no-default-browser-check',
  `--remote-debugging-port=${port}`,
  `--user-data-dir=${join(tmpdir(), `mh-flow-${Date.now()}`)}`,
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
const shot = async (file) => {
  const result = await send('Page.captureScreenshot', { format: 'png' })
  writeFileSync(file, Buffer.from(result.data, 'base64'))
  console.log('已保存', file)
}

await new Promise((resolve) => socket.addEventListener('open', resolve))
await send('Runtime.enable')
await send('Page.enable')
await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })
// 截图用指定主题（临时浏览器 profile 里没有偏好，脚本先把主题钉住）
await send('Page.addScriptToEvaluateOnNewDocument', {
  source: `try{localStorage.setItem('mh-theme','${theme}')}catch(e){}`,
})
await send('Page.navigate', { url })
await sleep(2200)

await fetch(`${url}/api/message`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ text }),
})
console.log('已发送消息，等权限弹窗…')
await sleep(3500)
console.log('弹窗可见:', await evaluate("!document.querySelector('#permModal').hidden"))
console.log('问题文本:', String(await evaluate("document.querySelector('#permQuestion').textContent")).slice(0, 80))
await shot(shotA)

await evaluate("document.querySelector('#permAllow').click()")
console.log('已点允许，等这一轮结束…')
await sleep(4000)
console.log('回合结束（停止按钮隐藏）:', await evaluate("document.querySelector('#abort').hidden"))
await shot(shotB)

socket.close()
child.kill()
process.exit(0)
