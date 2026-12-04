// 独立验证器测试：命令执行、L0 语法检查、完成门禁、基线对比。
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  classifyAgainstBaseline,
  describeGate,
  execCommand,
  gateVerdict,
  l0SyntaxCheck,
  runVerifyCommands,
} from '../src/verify.ts'
import { suggestVerifyCommands } from '../src/runloop.ts'
import { parseRunSpec } from '../src/run.ts'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const ws = join(root, 'test', 'tmp-verify')
await rm(ws, { recursive: true, force: true })
await mkdir(ws, { recursive: true })

const checks = []
function check(name, ok, detail = '') {
  checks.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? `\n      ${String(detail).slice(0, 400)}` : ''}`)
}

const defaults = { workspace: ws, provider: 'deepseek', model: 'm', mode: 'ask', sandbox: 'standard' }
const mkSpec = (verify, extra = {}) => {
  const parsed = parseRunSpec({ task: 't', verify, ...extra }, defaults)
  if (!parsed.ok) throw new Error(parsed.error)
  return parsed.spec
}

// ---------- execCommand ----------
const ok = await execCommand('node -e "console.log(42)"', { cwd: ws })
check('成功命令退出码 0', ok.exitCode === 0, JSON.stringify(ok))
check('抓到 stdout', ok.output.includes('42'), ok.output)
check('记录了耗时', ok.durationMs >= 0)

const bad = await execCommand('node -e "process.exit(3)"', { cwd: ws })
check('失败命令退出码非 0', bad.exitCode === 3, JSON.stringify(bad))

const both = await execCommand('node -e "console.error(\'ERR\'); process.exit(1)"', { cwd: ws })
check('stderr 也被抓到', both.output.includes('ERR'), both.output)

const timeout = await execCommand('node -e "setTimeout(()=>{},10000)"', { cwd: ws, timeoutMs: 400 })
check('超时被终止', timeout.timedOut === true && timeout.exitCode !== 0, JSON.stringify(timeout))

const envTest = await execCommand('node -e "console.log(process.env.MY_FLAG||\'none\')"', {
  cwd: ws,
  env: { MY_FLAG: 'yes' },
})
check('可以传环境变量', envTest.output.includes('yes'), envTest.output)

const scrubbed = await execCommand('node -e "console.log(process.env.MY_SECRET_KEY||\'gone\')"', {
  cwd: ws,
  sandbox: 'strict',
  env: { MY_SECRET_KEY: 'leak' },
})
check('沙箱模式会擦掉敏感环境变量', scrubbed.output.includes('gone'), scrubbed.output)

// ---------- L0 ----------
await writeFile(join(ws, 'good.mjs'), 'export const a = 1\n', 'utf8')
await writeFile(join(ws, 'broken.mjs'), 'export const a = (\n', 'utf8')
await writeFile(join(ws, 'data.json'), '{"a":1}', 'utf8')
await writeFile(join(ws, 'bad.json'), '{oops', 'utf8')
await writeFile(join(ws, 'note.md'), '# hi', 'utf8')
await writeFile(join(ws, 'typed.ts'), 'export const a: number = 1\n', 'utf8')

const l0 = await l0SyntaxCheck(ws, ['good.mjs', 'broken.mjs', 'data.json', 'bad.json', 'note.md', 'typed.ts'])
const byId = new Map(l0.map((item) => [item.commandId, item]))
check('L0 只检查 js 系和 JSON（.ts 交给项目自己的 tsc）', l0.length === 4 && !l0.some((i) => i.commandId.includes('.ts')), JSON.stringify(l0.map((i) => i.commandId)))
check('正常 js 通过', byId.get('L0:good.mjs')?.verdict === 'pass', JSON.stringify(byId.get('L0:good.mjs')))
check('语法错误被抓到', byId.get('L0:broken.mjs')?.verdict === 'fail', JSON.stringify(byId.get('L0:broken.mjs')))
check('正常 JSON 通过', byId.get('L0:data.json')?.verdict === 'pass')
check('坏 JSON 被抓到', byId.get('L0:bad.json')?.verdict === 'fail')
check('L0 证据都标 L0', l0.every((item) => item.level === 'L0'))
check('不存在的文件被跳过', (await l0SyntaxCheck(ws, ['gone.mjs'])).length === 0)

// ---------- runVerifyCommands ----------
const spec = mkSpec([
  { id: 'PASS', command: 'node -e "process.exit(0)"', level: 'L1', proves: '总是通过' },
  { id: 'FAIL', command: 'node -e "process.exit(1)"', level: 'L1' },
  { id: 'OPT', command: 'node -e "process.exit(1)"', level: 'L1', optional: true },
  { id: 'BUILD', command: 'node -e "process.exit(0)"', level: 'L2' },
])
const started = []
const ended = []
const evidence = await runVerifyCommands(spec, {
  workspace: ws,
  onStart: (command) => started.push(command.id),
  onEnd: (command, item) => ended.push(`${command.id}:${item.verdict}`),
})
check('按顺序跑了所有命令', evidence.length === 4, JSON.stringify(evidence.map((i) => i.commandId)))
check('onStart 被调用', started.join(',') === 'PASS,FAIL,OPT,BUILD', started.join(','))
check('onEnd 带判定', ended.includes('FAIL:fail'), ended.join(','))
check('通过的命令判 pass', evidence[0].verdict === 'pass')
check('失败的命令判 fail', evidence[1].verdict === 'fail' && evidence[1].exitCode === 1)
check('证据带 proves', evidence[0].proves === '总是通过')
check('证据带时间戳', evidence[0].at.includes('T'))

// ---------- 门禁 ----------
const passSpec = mkSpec([{ id: 'V1', command: 'node -e "process.exit(0)"', level: 'L1' }])
const passGate = gateVerdict(passSpec, [
  { commandId: 'V1', command: 'x', level: 'L1', verdict: 'pass', exitCode: 0, durationMs: 1, outputTail: '', at: '' },
])
check('全通过 → 门禁放行', passGate.passed === true, JSON.stringify(passGate))
check('门禁统计分层', passGate.byLevel.L1.passed === 1)

const failGate = gateVerdict(passSpec, [
  { commandId: 'V1', command: 'x', level: 'L1', verdict: 'fail', exitCode: 1, durationMs: 1, outputTail: 'boom', at: '' },
])
check('有失败 → 门禁拦截', failGate.passed === false)
check('失败项进 blocking', failGate.blocking.length === 1)
check('门禁文案说清原因', describeGate(failGate).includes('必过验证失败'), describeGate(failGate))

const optGate = gateVerdict(
  mkSpec([
    { id: 'V1', command: 'a', level: 'L1' },
    { id: 'V2', command: 'b', level: 'L1', optional: true },
  ]),
  [
    { commandId: 'V1', command: 'a', level: 'L1', verdict: 'pass', exitCode: 0, durationMs: 1, outputTail: '', at: '' },
    { commandId: 'V2', command: 'b', level: 'L1', verdict: 'fail', exitCode: 1, durationMs: 1, outputTail: '', at: '' },
  ],
)
check('可选命令失败不拦截', optGate.passed === true && optGate.blocking.length === 0)

const onlyL0 = gateVerdict(passSpec, [
  { commandId: 'L0:a.mjs', command: 'parse', level: 'L0', verdict: 'pass', exitCode: 0, durationMs: 1, outputTail: '', at: '' },
])
check('只有 L0 证据不算完成', onlyL0.passed === false, JSON.stringify(onlyL0))
check('只有 L0 时文案说明缺行为级证据', describeGate(onlyL0).includes('行为级'), describeGate(onlyL0))

const regressionGate = gateVerdict(passSpec, [
  {
    commandId: 'V1',
    command: 'x',
    level: 'L1',
    verdict: 'fail',
    exitCode: 1,
    durationMs: 1,
    outputTail: '',
    baseline: 'passed-before',
    at: '',
  },
])
check('回归被单独标记', regressionGate.regressions.length === 1)
check('回归文案提到回归', describeGate(regressionGate).includes('回归'), describeGate(regressionGate))

const errorGate = gateVerdict(passSpec, [
  { commandId: 'V1', command: 'x', level: 'L1', verdict: 'error', exitCode: null, durationMs: 1, outputTail: 'timeout', at: '' },
])
check('执行出错也拦截', errorGate.passed === false)

// ---------- 基线对比 ----------
const baseline = [
  { commandId: 'V1', command: 'x', level: 'L1', verdict: 'pass', exitCode: 0, durationMs: 1, outputTail: '', at: '' },
  { commandId: 'V2', command: 'y', level: 'L1', verdict: 'fail', exitCode: 1, durationMs: 1, outputTail: '', at: '' },
]
const current = [
  { commandId: 'V1', command: 'x', level: 'L1', verdict: 'fail', exitCode: 1, durationMs: 1, outputTail: '', at: '' },
  { commandId: 'V2', command: 'y', level: 'L1', verdict: 'fail', exitCode: 1, durationMs: 1, outputTail: '', at: '' },
  { commandId: 'V3', command: 'z', level: 'L1', verdict: 'pass', exitCode: 0, durationMs: 1, outputTail: '', at: '' },
]
const classified = classifyAgainstBaseline(current, baseline)
check('基线通过现在失败 → 回归', classified[0].baseline === 'passed-before')
check('基线就失败 → 原有失败', classified[1].baseline === 'failed-before')
check('基线没有的命令 → unknown', classified[2].baseline === 'unknown')
check('分类不改判定', classified[0].verdict === 'fail')

// ---------- 猜验收命令 ----------
const emptyWs = join(ws, 'empty')
await mkdir(emptyWs, { recursive: true })
check('空目录猜不出命令', (await suggestVerifyCommands(emptyWs)).length === 0)

const nodeWs = join(ws, 'nodeproj')
await mkdir(nodeWs, { recursive: true })
await writeFile(
  join(nodeWs, 'package.json'),
  JSON.stringify({ scripts: { test: 'node --test', lint: 'eslint .', build: 'tsc' } }),
  'utf8',
)
const guessed = await suggestVerifyCommands(nodeWs)
check('从 package.json 猜出 test', guessed.some((command) => command.command === 'npm test' && command.level === 'L1'))
check('lint 标成可选', guessed.find((command) => command.command === 'npm run lint')?.optional === true)
check('build 标成 L2', guessed.find((command) => command.command === 'npm run build')?.level === 'L2')

const brokenPkg = join(ws, 'brokenpkg')
await mkdir(brokenPkg, { recursive: true })
await writeFile(join(brokenPkg, 'package.json'), '{oops', 'utf8')
check('package.json 坏了不崩', (await suggestVerifyCommands(brokenPkg)).length === 0)

const bomPkg = join(ws, 'bompkg')
await mkdir(bomPkg, { recursive: true })
await writeFile(join(bomPkg, 'package.json'), '\uFEFF' + JSON.stringify({ scripts: { test: 'node --test' } }), 'utf8')
check('带 BOM 的 package.json 也能探测', (await suggestVerifyCommands(bomPkg)).some((command) => command.command === 'npm test'))

const pyWs = join(ws, 'pyproj')
await mkdir(pyWs, { recursive: true })
await writeFile(join(pyWs, 'pyproject.toml'), '[project]\nname="x"\n', 'utf8')
check('Python 项目猜 pytest', (await suggestVerifyCommands(pyWs)).some((command) => command.command.includes('pytest')))


// ---------- L3 浏览器证据 ----------
{
  const { runVerifyCommands, gateVerdict } = await import('../src/verify.ts')
  const spec = {
    id: 'br-1',
    task: '页面检查',
    workspace: ws,
    verify: [
      { id: 'V1', command: 'node -e "process.exit(0)"', level: 'L1' },
      { id: 'V2', command: 'browser http://127.0.0.1:1/', level: 'L3', browser: { url: 'http://127.0.0.1:1/', expect: [{ selector: '#app' }] } },
    ],
    budget: { maxSteps: 1, maxRepairRounds: 0, maxStalls: 3, maxWallMs: 0 },
    model: { provider: 'p', model: 'm' },
    permissions: { mode: 'ask', sandbox: 'standard' },
  }
  const good = await runVerifyCommands(spec, {
    workspace: ws,
    browserRun: async () => ({
      ok: true, skipped: false, url: 'http://127.0.0.1:1/', title: '页面', browser: 'Edge',
      consoleErrors: [], failedRequests: [], matches: [{ selector: '#app', count: 1, sample: 'hi' }], problems: [], durationMs: 12,
    }),
  })
  const br = good.find((item) => item.commandId === 'V2')
  check('浏览器检查产出 L3 证据', br && br.level === 'L3', JSON.stringify(br))
  check('浏览器检查通过判 pass', br.verdict === 'pass' && br.exitCode === 0, JSON.stringify(br))
  check('浏览器证据带页面摘要', br.outputTail.includes('#app') && br.outputTail.includes('结论'), br.outputTail)
  check('浏览器证据有 proves', Boolean(br.proves), JSON.stringify(br))

  const bad = await runVerifyCommands(spec, {
    workspace: ws,
    browserRun: async () => ({
      ok: false, skipped: false, url: 'http://127.0.0.1:1/', title: '页面', browser: 'Edge',
      consoleErrors: ['boom'], failedRequests: [], matches: [], problems: ['控制台有 1 个错误：boom'], durationMs: 12,
    }),
  })
  const badBr = bad.find((item) => item.commandId === 'V2')
  check('浏览器检查失败判 fail', badBr.verdict === 'fail' && badBr.exitCode === 1, JSON.stringify(badBr))
  check('浏览器失败也挡门禁', gateVerdict(spec, bad).passed === false, JSON.stringify(gateVerdict(spec, bad).blocking.map((i) => i.commandId)))

  const skipped = await runVerifyCommands(spec, {
    workspace: ws,
    browserRun: async () => ({
      ok: false, skipped: true, url: 'http://127.0.0.1:1/', title: '', consoleErrors: [], failedRequests: [],
      matches: [], problems: ['没有找到 Edge/Chrome'], durationMs: 1,
    }),
  })
  const skipBr = skipped.find((item) => item.commandId === 'V2')
  check('没浏览器时判 skip 不算失败', skipBr.verdict === 'skip', JSON.stringify(skipBr))
  check('skip 不阻断门禁', gateVerdict(spec, skipped).passed === true, JSON.stringify(gateVerdict(spec, skipped).blocking))
}

await rm(ws, { recursive: true, force: true })
const failed = checks.filter((c) => !c.ok)
console.log(`\n${checks.length - failed.length}/${checks.length} 通过`)
process.exitCode = failed.length ? 1 : 0
