// L3 浏览器验证测试：真开 Edge/Chrome 看页面（没有浏览器就跳过，不算失败）。
import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { findBrowser, formatObservation, runBrowserCheck } from '../src/browser.ts'
import { parseBrowserCheck } from '../src/run.ts'

const checks = []
function check(name, ok, detail = '') {
  checks.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? `\n      ${String(detail).slice(0, 400)}` : ''}`)
}

// ---------- 协议解析（不需要浏览器） ----------
{
  check('browser 字段可选', parseBrowserCheck(undefined).ok && parseBrowserCheck(undefined).value === undefined)
  check('缺 url 报错', !parseBrowserCheck({}).ok && String(parseBrowserCheck({}).error).includes('url'))
  check('非 http 地址报错', !parseBrowserCheck({ url: 'file:///x' }).ok)
  check('expect 必须是数组', !parseBrowserCheck({ url: 'http://x', expect: {} }).ok)
  check('expect 缺 selector 报错', !parseBrowserCheck({ url: 'http://x', expect: [{}] }).ok)
  const parsed = parseBrowserCheck({
    url: 'http://127.0.0.1:1/',
    serve: 'node s.mjs',
    waitMs: 100,
    titleContains: 'x',
    expect: [{ selector: '#a', minCount: 2, text: 'y' }],
  })
  check('完整 browser 配置能解析', parsed.ok && parsed.value.expect.length === 1 && parsed.value.expect[0].minCount === 2, JSON.stringify(parsed))
  check('默认禁止控制台错误', parsed.ok && parsed.value.forbidConsoleErrors === true)
  check('显式关闭后允许控制台错误', parseBrowserCheck({ url: 'http://x', forbidConsoleErrors: false }).value.forbidConsoleErrors === false)
}

// ---------- 真浏览器 ----------
const browser = findBrowser()
if (!browser) {
  console.log('SKIP  没找到 Edge/Chrome，跳过真实浏览器用例')
} else {
  const html = `<!doctype html><html><head><title>浏览器检查页</title></head><body>
<h1 id="title">你好</h1>
<ul><li class="item">甲</li><li class="item">乙</li></ul>
<button id="go">点我</button><p id="out"></p>
<script>document.querySelector('#go').addEventListener('click', () => { document.querySelector('#out').textContent = '已点击' })</script>
</body></html>`

  const server = createServer((req, res) => {
    if (req.url === '/ok' || req.url === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(html)
      return
    }
    if (req.url === '/console-error') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(html.replace('</body>', '<script>console.error("boom")</script></body>'))
      return
    }
    if (req.url === '/missing') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(html.replace('</body>', '<img src="/nope.png"></body>'))
      return
    }
    if (req.url === '/throw') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(html.replace('</body>', '<script>throw new Error("炸了")</script></body>'))
      return
    }
    res.writeHead(404).end('nope')
  })
  await new Promise((done) => server.listen(0, '127.0.0.1', done))
  const port = server.address().port
  const base = `http://127.0.0.1:${port}`
  const dir = await mkdtemp(join(tmpdir(), 'mh-browser-test-'))
  try {
    const good = await runBrowserCheck(
      {
        url: `${base}/ok`,
        titleContains: '浏览器检查页',
        expect: [
          { selector: '#title', text: '你好' },
          { selector: '.item', minCount: 2 },
        ],
      },
      { workspace: dir },
    )
    check('正常页检查通过', good.ok, JSON.stringify(good.problems))
    check('拿到页面标题', good.title === '浏览器检查页', good.title)
    check('选择器计数正确', good.matches.find((item) => item.selector === '.item')?.count === 2, JSON.stringify(good.matches))
    check('记录了浏览器名字', Boolean(good.browser), String(good.browser))
    check('正常页无问题', good.problems.length === 0, JSON.stringify(good.problems))

    const summary = formatObservation(good)
    check('观察摘要含 url/标题/选择器', summary.includes('url') && summary.includes('浏览器检查页') && summary.includes('.item'), summary)
    check('观察摘要给结论', summary.includes('结论'), summary)

    const missing = await runBrowserCheck({ url: `${base}/ok`, expect: [{ selector: '#nope' }] }, { workspace: dir })
    check('缺选择器判失败', !missing.ok && missing.problems.some((item) => item.includes('#nope')), JSON.stringify(missing.problems))

    const wrongText = await runBrowserCheck({ url: `${base}/ok`, expect: [{ selector: '#title', text: '不存在' }] }, { workspace: dir })
    check('文本不符判失败', !wrongText.ok && wrongText.problems.some((item) => item.includes('不存在')), JSON.stringify(wrongText.problems))

    const countRule = await runBrowserCheck({ url: `${base}/ok`, expect: [{ selector: '.item', minCount: 3 }] }, { workspace: dir })
    check('数量不够判失败', !countRule.ok && countRule.problems.some((item) => item.includes('≥3')), JSON.stringify(countRule.problems))

    const consoleError = await runBrowserCheck({ url: `${base}/console-error` }, { workspace: dir })
    check('控制台 error 判失败', !consoleError.ok && consoleError.consoleErrors.length > 0, JSON.stringify(consoleError.problems))
    check('控制台错误写进摘要', formatObservation(consoleError).includes('控制台错误'), formatObservation(consoleError))

    const thrown = await runBrowserCheck({ url: `${base}/throw` }, { workspace: dir })
    check('未捕获异常判失败', !thrown.ok, JSON.stringify(thrown.problems))

    const notFound = await runBrowserCheck({ url: `${base}/missing` }, { workspace: dir })
    check('资源 404 判失败', !notFound.ok && notFound.failedRequests.length > 0, JSON.stringify(notFound.problems))

    const allowed = await runBrowserCheck({ url: `${base}/console-error`, forbidConsoleErrors: false }, { workspace: dir })
    check('可以显式放过控制台错误', allowed.ok, JSON.stringify(allowed.problems))

    const titleBad = await runBrowserCheck({ url: `${base}/ok`, titleContains: '不存在的标题' }, { workspace: dir })
    check('标题不符判失败', !titleBad.ok && titleBad.problems.some((item) => item.includes('标题')), JSON.stringify(titleBad.problems))

    // serve 选项：自己起服务、自己收掉
    const served = await runBrowserCheck(
      {
        url: 'http://127.0.0.1:5199',
        serve: 'node -e "require(\'node:http\').createServer((q,s)=>{s.writeHead(200,{\'content-type\':\'text/html\'});s.end(\'<div id=served>ok</div>\')}).listen(5199)"',
        expect: [{ selector: '#served', text: 'ok' }],
      },
      { workspace: dir },
    )
    check('serve 选项能起服务并检查', served.ok, JSON.stringify(served.problems))
    let afterStop = 'still-up'
    for (let i = 0; i < 20; i++) {
      afterStop = await fetch('http://127.0.0.1:5199').then(() => 'still-up').catch(() => 'stopped')
      if (afterStop === 'stopped') break
      await new Promise((done) => setTimeout(done, 150))
    }
    check('检查完服务被收掉', afterStop === 'stopped', afterStop)
  } finally {
    server.close()
    await rm(dir, { recursive: true, force: true })
  }
}

const failed = checks.filter((item) => !item.ok)
console.log(`\n${checks.length - failed.length}/${checks.length} 通过`)
process.exitCode = failed.length ? 1 : 0
