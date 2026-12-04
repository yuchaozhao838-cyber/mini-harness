// 校验 Electron 桌面壳：连上窗口的 DevTools，检查 preload 注入、标题栏、截图。
import { writeFileSync } from 'node:fs'

const port = Number(process.argv[2] ?? 9223)
const out = process.argv[3] ?? 'docs/ui-desktop.png'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

let page = null
for (let i = 0; i < 80 && !page; i++) {
  try {
    const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
    page = list.find((t) => t.type === 'page' && /^http:\/\/127\.0\.0\.1/.test(t.url))
  } catch {
    /* 还没起来 */
  }
  if (!page) await sleep(250)
}
if (!page) {
  console.error('没等到窗口页面')
  process.exit(1)
}
console.log('窗口 URL:', page.url)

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

await new Promise((resolve) => socket.addEventListener('open', resolve))
await send('Runtime.enable')
await send('Page.enable')
await sleep(2500)

const checks = [
  ['preload 注入了 harnessDesktop', '!!window.harnessDesktop'],
  ['窗口控制方法齐全', "['minimize','toggleMaximize','close','state'].every(k => typeof window.harnessDesktop[k] === 'function')"],
  ['标题栏显示出来了', "!document.querySelector('#titlebar').hidden"],
  ['标题栏有拖拽区', "!!document.querySelector('.tb-drag')"],
  ['桌面版标记可见', "!document.querySelector('#desktopBadge').hidden"],
  ['页面能连上后端（模型名已填充）', "document.querySelector('#modelName').textContent.length > 0 && document.querySelector('#modelName').textContent !== '…'"],
  ['文件面板加载了目录', "document.querySelectorAll('.filerow').length > 0"],
  ['主题已应用', "['dark','light'].includes(document.documentElement.dataset.theme)"],
]

let failed = 0
for (const [name, expression] of checks) {
  const ok = await evaluate(expression)
  if (!ok) failed++
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`)
}

const appInfo = await evaluate('window.harnessDesktop.info()')
console.log('app info:', JSON.stringify(appInfo))

const shot = await send('Page.captureScreenshot', { format: 'png' })
writeFileSync(out, Buffer.from(shot.data, 'base64'))
console.log('已保存', out)

socket.close()
process.exit(failed ? 1 : 0)
