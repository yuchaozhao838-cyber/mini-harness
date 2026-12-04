// CLI 端到端测试：一次性提问、REPL、会话保存/恢复、审批、错误提示。
// 不需要 API key：一部分用 --mock，一部分用本地假模型服务。
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const tmp = join(root, 'test', 'tmp-e2e')

const checks = []
function check(name, ok, detail = '') {
  checks.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? `\n      ${String(detail).slice(0, 400)}` : ''}`)
}

function run(args, { env = {}, input = null } = {}) {
  return new Promise((done) => {
    const child = spawn(process.execPath, ['src/main.ts', ...args], {
      cwd: root,
      env: { ...process.env, ...env },
    })
    let out = ''
    child.stdout.on('data', (d) => (out += d.toString()))
    child.stderr.on('data', (d) => (out += d.toString()))
    child.on('close', (code) => done({ out, code }))

    if (input) {
      let i = 0
      const tick = setInterval(() => {
        if (i < input.length) child.stdin.write(`${input[i++]}\n`)
        else clearInterval(tick)
      }, 320)
    }
  })
}

function startFake(mode) {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, ['test/fake-server.mjs'], {
      cwd: root,
      env: { ...process.env, FAKE_MODE: mode },
    })
    let buf = ''
    const timer = setTimeout(() => fail(new Error(`假服务启动超时（${mode}）`)), 6000)
    child.stdout.on('data', (d) => {
      buf += d.toString()
      const m = buf.match(/PORT=(\d+)/)
      if (m) {
        clearTimeout(timer)
        done({ child, port: Number(m[1]) })
      }
    })
  })
}

const fakeEnv = (port) => ({
  MINI_HARNESS_PROVIDER: 'deepseek',
  DEEPSEEK_API_KEY: 'test-key',
  MINI_HARNESS_BASE_URL: `http://127.0.0.1:${port}/v1`,
  MINI_HARNESS_MODEL: 'fake-model',
})

await rm(tmp, { recursive: true, force: true })
await mkdir(tmp, { recursive: true })

// ---------- 1. 一次性提问（mock） ----------
const one = await run(['--mock', '你好'])
check('一次性提问有输出', one.out.includes('离线演示'), one.out)
check('触发了工具调用', one.out.includes('list_dir'), one.out)
check('工具结果回灌到模型', one.out.includes('工具返回了'), one.out)
check('打印耗时与步数', /步/.test(one.out), one.out)

// ---------- 2. 纯对话模式 ----------
const plain = await run(['--mock', '--no-tools', '纯聊天'])
check('--no-tools 不调用工具', !plain.out.includes('⚙'), plain.out)

// ---------- 3. REPL 命令 ----------
const repl = await run(['--mock', '--cwd', tmp], {
  input: ['hi', '/tools', '/todos', '/model deepseek-reasoner', '/clear', '/exit'],
})
check('/tools 列出读写工具', repl.out.includes('read_file') && repl.out.includes('write_file'), repl.out)
check('/todos 空清单有提示', repl.out.includes('还没有待办'), repl.out)
check('/model 切换模型', repl.out.includes('模型已切换为 deepseek-reasoner'), repl.out)
check('/clear 清空历史并换会话', repl.out.includes('历史已清空，新会话'), repl.out)
check('/exit 正常退出', repl.code === 0, `exit=${repl.code}`)

const repl2 = await run(['--mock', '--cwd', tmp], { input: ['/permissions', '/permissions read-only', '/exit'] })
check('/permissions 显示模式与规则', repl2.out.includes('模式') && repl2.out.includes('禁止路径'), repl2.out)
check('/permissions 可切换模式', repl2.out.includes('权限模式已切换为 read-only'), repl2.out)

// ---------- 4. 缺 key 与网络错误 ----------
const isolated = join(tmp, 'appdata')
const noKey = await run(['hi'], { env: { APPDATA: isolated, USERPROFILE: tmp } })
check('缺 key 时提示怎么配', noKey.out.includes('没有找到 API key'), noKey.out)
check('缺 key 时提示里给出界面配置入口', noKey.out.includes('齿轮') || noKey.out.includes('模型服务'), noKey.out)

// 只复核 / 导出 / 流程说明这些纯本地命令不该被 API key 拦住
{
  const ws = join(tmp, 'verify-only')
  mkdirSync(ws, { recursive: true })
  writeFileSync(join(ws, 'check.mjs'), "console.log('ok')\n")
  writeFileSync(join(ws, 'spec.json'), JSON.stringify({ id: 'v', task: 'x', workspace: ws, verify: [{ id: 'V1', command: 'node check.mjs', level: 'L1' }] }))
  const verify = await run(['--run', 'spec.json', '--verify-only', '--cwd', ws], { env: { APPDATA: isolated, USERPROFILE: tmp } })
  check('没配 key 也能 --verify-only 复核', verify.code === 0 && /验证通过|V1/.test(verify.out), verify.out)
  writeFileSync(join(ws, 'spec-fail.json'), JSON.stringify({ id: 'vf', task: 'x', workspace: ws, verify: [{ id: 'V1', command: 'node -e "process.exit(1)"', level: 'L1' }] }))
  const verifyFail = await run(['--run', 'spec-fail.json', '--verify-only', '--cwd', ws], { env: { APPDATA: isolated, USERPROFILE: tmp } })
  check('没配 key 时复核失败也如实退出 1', verifyFail.code === 1, verifyFail.out)
  const workflow = await run(['--workflow'], { env: { APPDATA: isolated, USERPROFILE: tmp } })
  check('没配 key 也能 --workflow', workflow.code === 0 && workflow.out.includes('需求理解'), workflow.out)
  const exportNothing = await run(['--run-export', 'last', '--cwd', ws], { env: { APPDATA: isolated, USERPROFILE: tmp } })
  check('没配 key 时导出缺失报告给出明确错误', exportNothing.code === 1 && exportNothing.out.includes('没有'), exportNothing.out)
}

// 设置文件里的配置能被 CLI 直接读到（模拟用户在界面里配好第三方）
{
  const dir = join(isolated, 'mini-harness')
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'settings.json'),
    JSON.stringify({ provider: 'custom', baseUrl: 'http://127.0.0.1:9/v1', model: 'third-party-model', apiKey: 'sk-fake' }),
    'utf8',
  )
  const fromSettings = await run(['hi'], { env: { APPDATA: isolated, USERPROFILE: tmp } })
  check('CLI 会读界面里存的设置（模型名生效）', fromSettings.out.includes('third-party-model'), fromSettings.out)
  check('设置里的地址生效（连不上 9 端口会报错）', /✖|错误|失败|ECONNREFUSED/i.test(fromSettings.out), fromSettings.out)
  rmSync(dir, { recursive: true, force: true })
}

const badUrl = await run(['hi'], {
  env: { MINI_HARNESS_PROVIDER: 'deepseek', DEEPSEEK_API_KEY: 'x', MINI_HARNESS_BASE_URL: 'http://127.0.0.1:9/v1' },
})
check('网络错误被捕获并打印', /✖/.test(badUrl.out), badUrl.out)

// ---------- 5. 真实 SSE 路径 + 分片 tool_call ----------
{
  const { child, port } = await startFake('read')
  const read = await run(['读一下 package.json'], { env: fakeEnv(port) })
  child.kill()
  check('SSE 流式文本被正确拼接', read.out.includes('读到了 package.json，它定义了 mini-harness。'), read.out)
  check('分片 tool_call 参数拼接正确', read.out.includes('read_file') && read.out.includes('package.json'), read.out)
  check('读取到 usage token 数', read.out.includes('in 120'), read.out)
  check('真实路径不显示 mock 字样', !read.out.includes('离线演示'), read.out)
}

// ---------- 6. 写文件：--yes 自动批准 ----------
{
  const ws = join(tmp, 'write-yes')
  await mkdir(ws, { recursive: true })
  const { child, port } = await startFake('write')
  const res = await run(['--yes', '--cwd', ws, '写个文件'], { env: fakeEnv(port) })
  child.kill()
  check('--yes 时文件被创建', existsSync(join(ws, 'agent-out.txt')), res.out)
  check('写操作在终端可见', res.out.includes('write_file'), res.out)
  check('模型收尾正常', res.out.includes('写好了'), res.out)
}

// ---------- 6b. 快照 / 差异 / 回滚 ----------
{
  const ws = join(tmp, 'undo')
  await mkdir(ws, { recursive: true })
  const { child, port } = await startFake('write')
  const res = await run(['--yes', '--cwd', ws], {
    env: fakeEnv(port),
    input: ['写个文件', '/diff', '/undo', '/exit'],
  })
  child.kill()
  check('写完提示已快照', res.out.includes('已快照'), res.out)
  check('/diff 显示新建文件差异', res.out.includes('新建文件') && res.out.includes('+ written by agent'), res.out)
  check('/undo 回滚成功', res.out.includes('已回滚'), res.out)
  check('回滚后文件被删除', !existsSync(join(ws, 'agent-out.txt')), res.out)
}

// ---------- 7. 写文件：非交互且没有 --yes → 拒绝 ----------
{
  const ws = join(tmp, 'write-deny')
  await mkdir(ws, { recursive: true })
  const { child, port } = await startFake('write')
  const res = await run(['--cwd', ws, '写个文件'], { env: fakeEnv(port) })
  child.kill()
  check('没批准时文件没被创建', !existsSync(join(ws, 'agent-out.txt')), res.out)
  check('提示了非交互模式需要 --yes', res.out.includes('非交互模式'), res.out)
}

// ---------- 7b. 只读模式：策略直接拒绝 ----------
{
  const ws = join(tmp, 'read-only')
  await mkdir(ws, { recursive: true })
  const { child, port } = await startFake('write')
  const res = await run(['--permission-mode', 'read-only', '--cwd', ws, '写个文件'], { env: fakeEnv(port) })
  child.kill()
  check('read-only 模式拒绝写', !existsSync(join(ws, 'agent-out.txt')), res.out)
  check('拒绝原因回灌给模型', res.out.includes('权限策略拒绝'), res.out)
}

// ---------- 8. 会话保存与恢复 ----------
{
  const ws = join(tmp, 'session')
  await mkdir(ws, { recursive: true })
  const first = await run(['--mock', '--cwd', ws, '第一条消息'])
  check('会话自动保存到磁盘', first.out.includes('离线演示'), first.out)

  const dir = join(ws, '.mini-harness', 'sessions')
  const files = existsSync(dir) ? (await readdir(dir)).filter((f) => f.endsWith('.json')) : []
  check('生成了会话文件', files.length === 1, files.join(','))

  if (files.length === 1) {
    const data = JSON.parse(await readFile(join(dir, files[0]), 'utf8'))
    check('会话里存了 system + user + assistant', data.messages.length >= 3 && data.messages[0].role === 'system', JSON.stringify(data.messages.map((m) => m.role)))
  }

  const resumed = await run(['--mock', '--cwd', ws, '--resume', 'last', '第二条消息'])
  check('--resume last 能恢复会话', resumed.out.includes('已恢复会话'), resumed.out)

  const listed = await run(['--mock', '--cwd', ws], { input: ['/sessions', '/exit'] })
  check('/sessions 列出会话', listed.out.includes('条 ·'), listed.out)
}

// ---------- 9. 项目上下文与自定义命令 ----------
{
  const ws = join(tmp, 'project')
  await mkdir(join(ws, '.mini-harness', 'commands'), { recursive: true })
  await writeFile(join(ws, 'AGENTS.md'), '# 约定\n禁止使用 var。\n')
  await writeFile(join(ws, 'ref.txt'), '被引用的内容\n')
  await writeFile(join(ws, '.mini-harness', 'commands', 'review.md'), '审查 $ARGUMENTS\n')

  const res = await run(['--mock', '--cwd', ws], { input: ['/commands', '/review src/a.ts', '/exit'] })
  check('/commands 列出自定义命令', res.out.includes('/review'), res.out)
  check('自定义命令被展开执行', res.out.includes('审查 src/a.ts'), res.out)

  const started = await run(['--mock', '--cwd', ws, 'hi'])
  check('启动时显示已加载的 AGENTS.md', started.out.includes('AGENTS.md'), started.out)

  const noCtx = await run(['--mock', '--cwd', ws, '--no-context', 'hi'])
  check('--no-context 不加载上下文', !noCtx.out.includes('context  '), noCtx.out)

  const mentioned = await run(['--mock', '--cwd', ws], { input: ['看看 @ref.txt', '/exit'] })
  check('@文件 被展开并提示', mentioned.out.includes('📎') && mentioned.out.includes('ref.txt'), mentioned.out)

  const missingMention = await run(['--mock', '--cwd', ws], { input: ['看看 @nope.txt', '/exit'] })
  check('引用不存在的文件给出提示', missingMention.out.includes('找不到'), missingMention.out)

  const multiline = await run(['--mock', '--cwd', ws], { input: ['第一行 \\', '第二行', '/exit'] })
  check('行尾反斜杠支持多行输入', multiline.out.includes('第二行'), multiline.out)
}

await rm(tmp, { recursive: true, force: true })

const failed = checks.filter((c) => !c.ok)
console.log(`\n${checks.length - failed.length}/${checks.length} 通过`)
process.exitCode = failed.length ? 1 : 0
