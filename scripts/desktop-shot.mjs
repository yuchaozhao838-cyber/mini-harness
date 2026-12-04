// 截取「正在运行的 Electron 应用窗口」——连它的 CDP，不新开浏览器。
// 用法: node scripts/desktop-shot.mjs <cdpPort> <输出png> [等待毫秒]
import { writeFileSync } from 'node:fs'

const port = Number(process.argv[2] ?? 9333)
const out = process.argv[3] ?? 'desktop-shot.png'
const waitMs = Number(process.argv[4] ?? 2500)

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function page() {
  for (let i = 0; i < 40; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
      const target = list.find((t) => t.type === 'page' && /127\.0\.0\.1|localhost/.test(t.url))
      if (target) return target
    } catch {
      /* 还没起来 */
    }
    await sleep(250)
  }
  throw new Error(`CDP ${port} 上没找到页面`)
}

const target = await page()
const socket = new WebSocket(target.webSocketDebuggerUrl)
const pending = new Map()
let id = 0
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

await new Promise((resolve) => socket.addEventListener('open', resolve))
await send('Page.enable')
await sleep(waitMs)
const shot = await send('Page.captureScreenshot', { format: 'png' })
writeFileSync(out, Buffer.from(shot.data, 'base64'))
const info = await send('Runtime.evaluate', { expression: 'document.title + " | " + location.href', returnByValue: true })
console.log(`已保存 ${out} | 页面: ${info.result?.value}`)
socket.close()
process.exit(0)
