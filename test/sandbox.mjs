// 沙箱测试：环境擦洗、写入边界、超时/中断杀进程树、strict 白名单
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { hasShellMeta, isInsideWorkspace, killTree, relInside, scrubEnv } from '../src/sandbox.ts'
import { decide, defaultRules } from '../src/permissions.ts'
import { createTools } from '../src/tools.ts'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const ws = join(root, 'test', 'tmp-sandbox')
const outside = join(root, 'test', 'tmp-sandbox-outside')

const checks = []
function check(name, ok, detail = '') {
  checks.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? `\n      ${String(detail).slice(0, 300)}` : ''}`)
}

await rm(ws, { recursive: true, force: true })
await rm(outside, { recursive: true, force: true })
await mkdir(ws, { recursive: true })
await mkdir(outside, { recursive: true })

// 环境擦洗
{
  const source = {
    PATH: 'C:\\bin',
    TEMP: 'C:\\tmp',
    DEEPSEEK_API_KEY: 'sk-secret',
    MINI_HARNESS_MODEL: 'x',
    GITHUB_TOKEN: 'ghp_secret',
    MY_PASSWORD: 'pw',
    CUSTOM_BUILD_FLAG: '1',
  }
  const standard = scrubEnv(source, 'standard')
  check('剔除 API key', !('DEEPSEEK_API_KEY' in standard.env), JSON.stringify(standard.env))
  check('剔除 harness 自身配置', !('MINI_HARNESS_MODEL' in standard.env))
  check('剔除 token', !('GITHUB_TOKEN' in standard.env))
  check('剔除 password', !('MY_PASSWORD' in standard.env))
  check('保留 PATH', standard.env.PATH === 'C:\\bin')
  check('standard 保留普通变量', standard.env.CUSTOM_BUILD_FLAG === '1')
  check('记录被剔除的变量名', standard.removed.includes('DEEPSEEK_API_KEY'), JSON.stringify(standard.removed))

  const strict = scrubEnv(source, 'strict')
  check('strict 剔除普通变量', !('CUSTOM_BUILD_FLAG' in strict.env), JSON.stringify(strict.env))
  check('strict 仍保留 PATH', strict.env.PATH === 'C:\\bin')

  const off = scrubEnv(source, 'off')
  check('off 模式不擦洗', off.env.DEEPSEEK_API_KEY === 'sk-secret' && off.removed.length === 0)
}

// 路径边界
check('工作目录内为真', isInsideWorkspace(ws, join(ws, 'src', 'a.ts')))
check('工作目录本身为真', isInsideWorkspace(ws, ws))
check('上级目录为假', !isInsideWorkspace(ws, join(ws, '..', 'a.ts')))
check('绝对路径外部为假', !isInsideWorkspace(ws, outside))
check('relInside 用 / 分隔', relInside(ws, join(ws, 'a', 'b.ts')) === 'a/b.ts', relInside(ws, join(ws, 'a', 'b.ts')))

// shell 元字符
check('识别 &&', hasShellMeta('npm i && rm -rf x'))
check('识别管道', hasShellMeta('cat a | grep b'))
check('识别重定向', hasShellMeta('echo x > y'))
check('识别反引号', hasShellMeta('echo `whoami`'))
check('识别 $()', hasShellMeta('echo $(whoami)'))
check('普通命令不误判', !hasShellMeta('npm test'))

// 权限层：写入边界
{
  const rules = defaultRules()
  const denied = decide({ mode: 'yolo', rules, tool: 'write_file', risk: 'write', path: '../x.txt', autoApprove: false })
  check('越界写入被拒绝', denied.action === 'deny' && denied.reason.includes('工作目录之外'), JSON.stringify(denied))
  const allowed = decide({
    mode: 'yolo',
    rules,
    tool: 'write_file',
    risk: 'write',
    path: '../x.txt',
    autoApprove: false,
    allowOutside: true,
  })
  check('--allow-outside-writes 后放行', allowed.action === 'allow', JSON.stringify(allowed))
  const inside = decide({ mode: 'yolo', rules, tool: 'write_file', risk: 'write', path: 'src/a.ts', autoApprove: false })
  check('工作目录内正常放行', inside.action === 'allow', JSON.stringify(inside))
}

const baseCfg = {
  provider: 'deepseek',
  apiKey: 'test-key',
  url: 'http://127.0.0.1:9/v1/chat/completions',
  model: 'fake-model',
  system: 's',
  maxSteps: 3,
  tools: true,
  allowShell: true,
  yes: true,
  permissionMode: 'auto',
  rules: defaultRules(),
  projectConfig: null,
  temperature: 0,
  workspace: ws,
  verbose: false,
  contextLimit: 64000,
  autoCompact: false,
  sandbox: 'standard',
  allowOutsideWrites: false,
  autoCheck: false,
}

// 写入边界（工具层兜底）
{
  const tools = createTools(baseCfg)
  const writeTool = tools.find((t) => t.spec.function.name === 'write_file')
  let message = ''
  try {
    await writeTool.run({ path: join(outside, 'evil.txt'), content: 'x' }, {})
  } catch (error) {
    message = error instanceof Error ? error.message : String(error)
  }
  check('工具拒绝写到工作目录外', message.includes('工作目录之外'), message)
  check('越界文件确实没被创建', !existsSync(join(outside, 'evil.txt')))

  const allowedTools = createTools({ ...baseCfg, allowOutsideWrites: true })
  const out = await allowedTools
    .find((t) => t.spec.function.name === 'write_file')
    .run({ path: join(outside, 'ok.txt'), content: 'x' }, {})
  check('允许后可以写到外部', out.includes('已新建') && existsSync(join(outside, 'ok.txt')), out)
}

// run_command：环境擦洗
{
  process.env.DEEPSEEK_API_KEY = 'sk-should-not-leak'
  process.env.MY_TEST_TOKEN = 'tok-should-not-leak'
  const tools = createTools(baseCfg)
  const runTool = tools.find((t) => t.spec.function.name === 'run_command')
  const out = await runTool.run(
    { command: 'node -e "console.log(\'KEY=\'+(process.env.DEEPSEEK_API_KEY||\'none\'),\'TOK=\'+(process.env.MY_TEST_TOKEN||\'none\'))"' },
    {},
  )
  check('子进程看不到 API key', out.includes('KEY=none'), out)
  check('子进程看不到自定义 token', out.includes('TOK=none'), out)
  check('命令本身仍然能跑', out.includes('KEY='), out)
  delete process.env.DEEPSEEK_API_KEY
  delete process.env.MY_TEST_TOKEN
}

// run_command：超时杀进程
{
  const tools = createTools(baseCfg)
  const runTool = tools.find((t) => t.spec.function.name === 'run_command')
  const started = Date.now()
  const out = await runTool.run({ command: 'node -e "setTimeout(()=>{},30000)"', timeout_seconds: 1 }, {})
  const elapsed = Date.now() - started
  check('超时被终止', out.includes('超时被终止'), out)
  check('超时后及时返回', elapsed < 8000, `${elapsed}ms`)
}

// run_command：中断
{
  const tools = createTools(baseCfg)
  const runTool = tools.find((t) => t.spec.function.name === 'run_command')
  const controller = new AbortController()
  setTimeout(() => controller.abort(), 300)
  const out = await runTool.run({ command: 'node -e "setTimeout(()=>{},30000)"' }, { signal: controller.signal })
  check('中断返回标记', out.includes('已中断'), out)
}

// run_command：strict 白名单
{
  const strictCfg = {
    ...baseCfg,
    sandbox: 'strict',
    rules: { ...defaultRules(), allowCommands: ['node -e'] },
  }
  const tools = createTools(strictCfg)
  const runTool = tools.find((t) => t.spec.function.name === 'run_command')
  const ok = await runTool.run({ command: 'node -e "console.log(1)"' }, {})
  check('strict 允许白名单命令', ok.includes('1') && !ok.includes('拒绝'), ok)

  let blocked = ''
  try {
    await runTool.run({ command: 'node -e "console.log(1)" && whoami' }, {})
  } catch (error) {
    blocked = error instanceof Error ? error.message : String(error)
  }
  check('strict 拒绝 shell 元字符', blocked.includes('元字符'), blocked)

  let notAllowed = ''
  try {
    await runTool.run({ command: 'whoami' }, {})
  } catch (error) {
    notAllowed = error instanceof Error ? error.message : String(error)
  }
  check('strict 拒绝白名单外命令', notAllowed.includes('白名单'), notAllowed)
}

// killTree 真的能杀掉
{
  const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{},30000)'], { stdio: 'ignore' })
  await new Promise((r) => setTimeout(r, 300))
  const pid = child.pid
  killTree(pid)
  let alive = true
  // taskkill 是异步的，轮询最多 5s 而不是死等固定时长
  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, 250))
    try {
      process.kill(pid, 0)
    } catch {
      alive = false
      break
    }
  }
  check('killTree 杀掉了进程', !alive, `pid=${pid} alive=${alive}`)
  try {
    child.kill()
  } catch {
    /* ignore */
  }
}

await rm(ws, { recursive: true, force: true })
await rm(outside, { recursive: true, force: true })

const failed = checks.filter((c) => !c.ok)
console.log(`\n${checks.length - failed.length}/${checks.length} 通过`)
process.exitCode = failed.length ? 1 : 0
