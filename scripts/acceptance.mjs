// 黑盒验收：不 import 内部模块，只启动真实的 CLI / Web 服务，用真实输出做断言。
// 结果写到 docs/acceptance-<version>.md（可作为发布证据）。
// 用法：node scripts/acceptance.mjs [--real]
//   --real  额外跑真实模型链路（单 Run、团队、Web 中止+续跑、权限确认）
import { spawn, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const tmp = join(root, 'test', 'tmp-acceptance')
const mockWs = join(tmp, 'mock-ws')
const failWs = join(tmp, 'fail-ws')
const teamWs = join(tmp, 'team-ws')
const parallelDir = join(tmp, 'parallel')
const appData = join(tmp, 'appdata')
const webPort = 5311
const realPort = 5312
const real = process.argv.includes('--real')
const version = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')).version

const results = []
let currentGroup = ''
function group(name) {
  currentGroup = name
  results.push({ group: name, checks: [] })
}
function check(name, ok, evidence = '') {
  const entry = { name, ok, evidence: String(evidence).replace(/\s+/g, ' ').slice(0, 260) }
  results[results.length - 1].checks.push(entry)
  console.log(`${ok ? 'PASS' : 'FAIL'}  [${currentGroup}] ${name}${!ok && evidence ? `\n      ${entry.evidence}` : ''}`)
}

const node = process.execPath
const main = join(root, 'src', 'main.ts')

function run(args, options = {}) {
  const result = spawnSync(node, [main, ...args], {
    cwd: options.cwd ?? root,
    env: { ...process.env, ...(options.env ?? {}) },
    input: options.input,
    encoding: 'utf8',
    timeout: options.timeout ?? 240_000,
    windowsHide: true,
  })
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '', signal: result.signal }
}

function makeSpec(file, { task, command, workspace }) {
  return {
    id: file.replace(/\.json$/, ''),
    task,
    workspace,
    verify: [{ id: 'V1', command, level: 'L1' }],
    budget: { maxSteps: 4 },
    mode: 'yolo',
  }
}

async function pollJson(url, predicate, timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs
  let last = null
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url)
      last = await response.json()
      if (predicate(last)) return last
    } catch {
      /* 还没起来 */
    }
    await new Promise((done) => setTimeout(done, 200))
  }
  throw new Error(`轮询超时：${url} 最后结果 ${JSON.stringify(last)?.slice(0, 300)}`)
}

async function startWeb({ port, ws, mock, env }) {
  const args = [main, '--ui', '--port', String(port), '--cwd', ws]
  if (mock) args.push('--mock', '--yes')
  const child = spawn(node, args, {
    cwd: root,
    env: { ...process.env, ...(env ?? {}) },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  let output = ''
  child.stdout.on('data', (chunk) => {
    output += chunk.toString('utf8')
  })
  child.stderr.on('data', (chunk) => {
    output += chunk.toString('utf8')
  })
  const base = `http://127.0.0.1:${port}`
  await pollJson(`${base}/api/state`, () => true, 40_000).catch((error) => {
    child.kill()
    throw new Error(`Web 服务没起来：${error.message}\n${output.slice(-800)}`)
  })
  return { child, base, output: () => output }
}

async function stopWeb(handle) {
  if (!handle) return
  handle.child.kill()
  await new Promise((done) => setTimeout(done, 300))
}

async function getJson(base, path) {
  const response = await fetch(`${base}${path}`)
  return { status: response.status, data: await response.json().catch(() => null), text: '' }
}
async function getText(base, path) {
  const response = await fetch(`${base}${path}`)
  return { status: response.status, headers: response.headers, text: await response.text() }
}
async function postJson(base, path, body) {
  const response = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  })
  return { status: response.status, data: await response.json().catch(() => null) }
}

await rm(tmp, { recursive: true, force: true })
await mkdir(mockWs, { recursive: true })
await mkdir(failWs, { recursive: true })
await mkdir(teamWs, { recursive: true })
await mkdir(parallelDir, { recursive: true })
await mkdir(appData, { recursive: true })

// 通过 / 失败的验收命令
await writeFile(join(mockWs, 'check.mjs'), "console.log('acceptance-ok')\n")
await writeFile(join(mockWs, 'package.json'), JSON.stringify({ name: 'mock-ws', private: true, scripts: { test: 'node check.mjs' } }, null, 2))
await writeFile(join(failWs, 'check.mjs'), "console.error('boom')\nprocess.exit(1)\n")
await writeFile(join(failWs, 'package.json'), JSON.stringify({ name: 'fail-ws', private: true, scripts: { test: 'node check.mjs' } }, null, 2))
await writeFile(join(teamWs, 'check.mjs'), "console.log('team-ok')\n")
await writeFile(join(teamWs, 'package.json'), JSON.stringify({ name: 'team-ws', private: true, scripts: { test: 'node check.mjs' } }, null, 2))

// ============================ A. 版本与自检 ============================
group('A. 版本与自检')
check('版本号格式正确', /^\d+\.\d+\.\d+$/.test(version), version)
{
  const workflow = run(['--workflow'])
  const names = ['需求理解', '验收条件', '环境检查', '修改前基线', '小步修改', '构建与运行', '自动观察', '独立验证', '检查点或回滚']
  check('--workflow 退出 0', workflow.status === 0, `exit=${workflow.status}`)
  check('--workflow 输出 9 个阶段', names.every((name) => workflow.stdout.includes(name)), workflow.stdout.slice(0, 120))
  check('--workflow 输出证据与实现', workflow.stdout.includes('证据：') && workflow.stdout.includes('实现：'))
}
{
  const sandbox = run(['--sandbox-check'])
  check('--sandbox-check 在本机诚实退出 1（无 docker）', sandbox.status === 1, `exit=${sandbox.status}`)
  check('--sandbox-check 给出原因与提示', sandbox.stdout.includes('docker CLI') && sandbox.stdout.includes('没找到'), sandbox.stdout.slice(0, 200))
}
{
  const templates = run(['--templates'])
  check('--templates 列出内置模板', templates.status === 0 && templates.stdout.includes('node-cli') && templates.stdout.includes('web-static'), templates.stdout.slice(0, 200))
  const policy = run(['--license-policy'])
  check('--license-policy 打印策略', policy.status === 0 && policy.stdout.includes('放行'), policy.stdout.slice(0, 120))
  const runs = run(['--runs', '--cwd', mockWs])
  check('--runs 在空目录正常返回', runs.status === 0, runs.stdout.slice(0, 120))
}

// ============================ B. REPL（mock） ============================
group('B. 对话 / 命令（mock）')
{
  const input = ['你好', '/help', '/cost', '/todos', '/tools', '/permissions', '/sandbox', '/sessions', '/exit', ''].join('\n')
  const repl = run(['--mock', '--cwd', mockWs], { input, env: { APPDATA: appData, USERPROFILE: appData, HOME: appData } })
  check('mock 对话退出 0', repl.status === 0, `exit=${repl.status} ${repl.stderr.slice(-200)}`)
  check('/help 输出命令列表', repl.stdout.includes('命令') && repl.stdout.includes('/compact'))
  check('/tools 列出工具', repl.stdout.includes('read_file') && repl.stdout.includes('write_file'))
  check('/permissions 列出模式', repl.stdout.includes('read-only') && repl.stdout.includes('yolo'))
  check('/sandbox 显示当前档位', repl.stdout.includes('standard'))
  check('/cost 显示 token 统计', /token|tokens|用量/i.test(repl.stdout))
}
{
  const repl = run(['--mock', '--cwd', mockWs], { input: ['你好', '/compact', '/exit', ''].join('\n'), env: { APPDATA: appData, USERPROFILE: appData, HOME: appData } })
  check('/compact 输出压缩结果', repl.status === 0 && /压缩|compact/i.test(repl.stdout), repl.stdout.slice(-200))
}
{
  await writeFile(join(mockWs, 'note.txt'), 'MENTION-OK-123\n')
  const repl = run(['--mock', '--cwd', mockWs], { input: ['看下 @note.txt', '/exit', ''].join('\n'), env: { APPDATA: appData, USERPROFILE: appData, HOME: appData } })
  check('@文件 引用进入上下文', repl.status === 0 && repl.stdout.includes('MENTION-OK-123'), repl.stdout.slice(-300))
}

// ============================ C. Run 模式（mock） ============================
group('C. Run 模式（mock）')
{
  const pass = run(['--task', '让 check.mjs 通过', '--mock', '--yes', '--cwd', mockWs], { env: { APPDATA: appData, USERPROFILE: appData, HOME: appData } })
  check('单 Run 通过退出 0', pass.status === 0, `exit=${pass.status} ${pass.stdout.slice(-300)}`)
  check('Run 输出验证证据', pass.stdout.includes('V1') && pass.stdout.includes('检查点'), pass.stdout.slice(-300))
  const runsDir = join(mockWs, '.mini-harness', 'runs')
  const ids = existsSync(runsDir) ? (await readdir(runsDir)).sort() : []
  check('Run 目录与 report.md 落盘', ids.length >= 1 && existsSync(join(runsDir, ids[ids.length - 1], 'artifacts', 'report.md')))
  const result = ids.length ? JSON.parse(await readFile(join(runsDir, ids[ids.length - 1], 'result.json'), 'utf8')) : null
  check('result.json 状态 passed', result?.status === 'passed', JSON.stringify(result?.status))
  check('report.md 含验证证据', ids.length ? (await readFile(join(runsDir, ids[ids.length - 1], 'artifacts', 'report.md'), 'utf8')).includes('验证证据') : false)
  const runsList = run(['--runs', '--cwd', mockWs])
  check('--runs 列出刚跑完的 Run', runsList.status === 0 && runsList.stdout.includes(ids[ids.length - 1] ?? '___'))
  const exportDir = join(tmp, 'export')
  await mkdir(exportDir, { recursive: true })
  const exported = run(['--run-export', 'last', '--cwd', mockWs], { cwd: exportDir })
  const exportedFiles = (await readdir(exportDir)).filter((name) => name.endsWith('.md'))
  check('--run-export 写出 Markdown', exported.status === 0 && exportedFiles.length === 1, JSON.stringify(exportedFiles))
  check('导出的 Run Markdown 有状态与证据', exportedFiles.length === 1 && (await readFile(join(exportDir, exportedFiles[0]), 'utf8')).includes('验证证据'))
}
{
  const fail = run(['--task', '让 check.mjs 通过', '--mock', '--yes', '--cwd', failWs], { env: { APPDATA: appData, USERPROFILE: appData, HOME: appData } })
  check('失败验收退出 1', fail.status === 1, `exit=${fail.status}`)
  const runsDir = join(failWs, '.mini-harness', 'runs')
  const ids = existsSync(runsDir) ? (await readdir(runsDir)).sort() : []
  const result = ids.length ? JSON.parse(await readFile(join(runsDir, ids[ids.length - 1], 'result.json'), 'utf8')) : null
  check('失败 Run 状态 failed 且带原因', result?.status === 'failed' && Boolean(result?.reason), `${result?.status} ${result?.reason ?? ''}`.slice(0, 160))
  check('失败时仍保留检查点', Array.isArray(result?.checkpoints) && result.checkpoints.length > 0, JSON.stringify(result?.checkpoints?.length))
}
{
  const spec = makeSpec('pass.json', { task: '看结构', command: 'node check.mjs', workspace: mockWs })
  await writeFile(join(mockWs, 'pass.json'), JSON.stringify(spec, null, 2))
  const verify = run(['--run', 'pass.json', '--verify-only', '--cwd', mockWs], { env: { APPDATA: appData, USERPROFILE: appData, HOME: appData } })
  check('--verify-only 通过时退出 0', verify.status === 0, `exit=${verify.status} ${verify.stdout.slice(-200)}`)
  const failSpec = makeSpec('fail.json', { task: '看结构', command: 'node check.mjs', workspace: failWs })
  await writeFile(join(failWs, 'fail.json'), JSON.stringify(failSpec, null, 2))
  const verifyFail = run(['--run', 'fail.json', '--verify-only', '--cwd', failWs], { env: { APPDATA: appData, USERPROFILE: appData, HOME: appData } })
  check('--verify-only 失败时退出 1', verifyFail.status === 1, `exit=${verifyFail.status}`)
}
{
  const runsDir = join(failWs, '.mini-harness', 'runs')
  const ids = existsSync(runsDir) ? (await readdir(runsDir)).sort() : []
  const resume = run(['--resume-run', ids[ids.length - 1] ?? 'nope', '--mock', '--yes', '--cwd', failWs], { env: { APPDATA: appData, USERPROFILE: appData, HOME: appData } })
  check('--resume-run 能从检查点继续（仍失败但流程走通）', resume.status === 1 && /继续|检查点|恢复/.test(resume.stdout), `exit=${resume.status} ${resume.stdout.slice(-200)}`)
}
{
  const a = makeSpec('a.json', { task: 'A', command: 'node check.mjs', workspace: join(parallelDir, 'wa') })
  const b = makeSpec('b.json', { task: 'B', command: 'node check.mjs', workspace: join(parallelDir, 'wb') })
  await mkdir(join(parallelDir, 'wa'), { recursive: true })
  await mkdir(join(parallelDir, 'wb'), { recursive: true })
  await writeFile(join(parallelDir, 'wa', 'check.mjs'), "console.log('wa-ok')\n")
  await writeFile(join(parallelDir, 'wb', 'check.mjs'), "console.log('wb-ok')\n")
  await writeFile(join(parallelDir, 'a.json'), JSON.stringify(a, null, 2))
  await writeFile(join(parallelDir, 'b.json'), JSON.stringify(b, null, 2))
  const parallel = run(['--parallel', parallelDir, '--mock', '--yes', '--cwd', parallelDir], { env: { APPDATA: appData, USERPROFILE: appData, HOME: appData } })
  check('--parallel 两个 spec 都跑通', parallel.status === 0 && /2/.test(parallel.stdout), `exit=${parallel.status} ${parallel.stdout.slice(-300)}`)
}

// ============================ D. 团队模式（mock） ============================
group('D. 团队模式（mock）')
{
  const team = run(['--team', '让 check.mjs 通过', '--team-plan', '--mock', '--yes', '--cwd', teamWs], { env: { APPDATA: appData, USERPROFILE: appData, HOME: appData } })
  check('团队任务通过退出 0', team.status === 0, `exit=${team.status} ${team.stdout.slice(-300)}`)
  const teamDir = join(teamWs, '.mini-harness', 'team')
  const stamps = existsSync(teamDir) ? (await readdir(teamDir)).sort() : []
  check('团队产物完整（plan/board/spec/report）', stamps.length === 1 && ['plan.json', 'board.json', 'spec.json', 'report.json', 'report.md'].every((name) => existsSync(join(teamDir, stamps[0], name))), JSON.stringify(stamps))
  const report = stamps.length ? JSON.parse(await readFile(join(teamDir, stamps[0], 'report.json'), 'utf8')) : null
  check('report.json 状态 passed 且有轮次', report?.status === 'passed' && Array.isArray(report?.rounds) && report.rounds.length >= 1)
  const exportDir = join(tmp, 'export-team')
  await mkdir(exportDir, { recursive: true })
  const exported = run(['--team-export', 'latest', '--cwd', teamWs], { cwd: exportDir })
  const exportedFiles = (await readdir(exportDir)).filter((name) => name.endsWith('.md'))
  check('--team-export 写出 Markdown', exported.status === 0 && exportedFiles.length === 1, JSON.stringify(exportedFiles))
  check('导出的团队 Markdown 有任务板', exportedFiles.length === 1 && (await readFile(join(exportDir, exportedFiles[0]), 'utf8')).includes('任务板'))
  const resume = run(['--team', '续跑', '--team-resume', 'latest', '--mock', '--yes', '--cwd', teamWs], { env: { APPDATA: appData, USERPROFILE: appData, HOME: appData } })
  check('--team-resume 续跑退出 0', resume.status === 0, `exit=${resume.status} ${resume.stdout.slice(-300)}`)
  check('续跑后有两份团队报告', (await readdir(teamDir)).length === 2)
}
{
  const team = run(['--team', '让 check.mjs 通过', '--mock', '--yes', '--cwd', failWs], { env: { APPDATA: appData, USERPROFILE: appData, HOME: appData } })
  check('团队失败时退出 1', team.status === 1, `exit=${team.status}`)
  const teamDir = join(failWs, '.mini-harness', 'team')
  const stamps = existsSync(teamDir) ? (await readdir(teamDir)).sort() : []
  const report = stamps.length ? JSON.parse(await readFile(join(teamDir, stamps[stamps.length - 1], 'report.json'), 'utf8')) : null
  check('团队失败报告写明原因', report?.status === 'failed' && Boolean(report?.reason), `${report?.status} ${report?.reason ?? ''}`.slice(0, 160))
}
{
  const docker = run(['--team', 'x', '--mock', '--yes', '--sandbox-backend', 'docker', '--cwd', teamWs], { env: { APPDATA: appData, USERPROFILE: appData, HOME: appData } })
  check('docker 后端不可用时明确报错', docker.status === 1 && /docker|Docker/.test(docker.stdout + docker.stderr), (docker.stdout + docker.stderr).slice(-200))
  const remote = run(['--team', 'x', '--mock', '--yes', '--sandbox-backend', 'remote', '--cwd', teamWs], { env: { APPDATA: appData, USERPROFILE: appData, HOME: appData } })
  check('remote 后端缺 URL 时明确报错', remote.status === 1 && /sandbox-url|URL|远程/.test(remote.stdout + remote.stderr), (remote.stdout + remote.stderr).slice(-200))
}

// ============================ E. Web 接口（mock） ============================
group('E. Web 接口（mock）')
let web = null
try {
  web = await startWeb({ port: webPort, ws: mockWs, mock: true, env: { APPDATA: appData, USERPROFILE: appData, HOME: appData } })
  const base = web.base
  {
    const state = await getJson(base, '/api/state')
    check('/api/state 版本与 package.json 一致且带流程', state.status === 200 && state.data.version === version && state.data.workflow?.stages?.length === 9, JSON.stringify(state.data?.version))
    const workflow = await getJson(base, '/api/workflow')
    check('/api/workflow 9 阶段', workflow.status === 200 && workflow.data.stages.length === 9 && workflow.data.stages[0].id === 'intent')
    const html = await getText(base, '/')
    check('首页返回 200 且含团队/流程 tab', html.status === 200 && html.text.includes('data-tab="team"') && html.text.includes('data-tab="workflow"'))
    const js = await getText(base, '/app.js')
    check('/app.js 返回 200 且含导出/续跑', js.status === 200 && js.text.includes('renderWorkflow') && js.text.includes('/api/team/resume'))
    const css = await getText(base, '/style.css')
    check('/style.css 返回 200 且含流程样式', css.status === 200 && css.text.includes('.pipeline'))
    const traversal = await getText(base, '/api/file?path=..%2F..%2Fpackage.json')
    check('/api/file 路径穿越被拒', traversal.status === 400 || traversal.status === 403, String(traversal.status))
    const files = await getJson(base, '/api/files?path=')
    check('/api/files 列出工作区', files.status === 200 && Array.isArray(files.data.entries) && files.data.entries.some((entry) => entry.name === 'check.mjs'), JSON.stringify(files.data).slice(0, 160))
    const file = await getJson(base, '/api/file?path=check.mjs')
    check('/api/file 读到文件内容', file.status === 200 && String(file.data.text ?? '').includes('acceptance-ok'))
    const sessions = await getJson(base, '/api/sessions')
    check('/api/sessions 返回列表', sessions.status === 200 && Array.isArray(sessions.data.sessions))
    const settings = await getJson(base, '/api/settings')
    check('/api/settings 返回 mock 配置', settings.status === 200 && JSON.stringify(settings.data).includes('mock'), JSON.stringify(settings.data).slice(0, 160))
    const templates = await getJson(base, '/api/templates')
    check('/api/templates 有内置模板', templates.status === 200 && JSON.stringify(templates.data).includes('web-static'))
  }
  {
    // SSE：连接后至少收到 snapshot
    const controller = new AbortController()
    const response = await fetch(`${base}/api/events`, { signal: controller.signal })
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    let types = []
    const deadline = Date.now() + 8000
    while (Date.now() < deadline && types.length < 3) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      for (const line of buffer.split('\n')) {
        const trimmed = line.trim()
        if (!trimmed.startsWith('data:')) continue
        try {
          types.push(JSON.parse(trimmed.slice(5).trim()).type)
        } catch {
          /* 半行 */
        }
      }
      buffer = ''
      await new Promise((done) => setTimeout(done, 100))
    }
    controller.abort()
    check('SSE 连接收到 snapshot', types.includes('snapshot'), JSON.stringify(types.slice(0, 5)))
  }
  {
    const started = await postJson(base, '/api/run/start', { task: '让 check.mjs 通过', verify: [{ id: 'V1', command: 'node check.mjs', level: 'L1' }] })
    check('/api/run/start 返回 runId', started.status === 200 && Boolean(started.data.runId), JSON.stringify(started.data))
    const run = await pollJson(`${base}/api/run`, (data) => data.run && data.run.status !== 'running')
    check('Web Run 通过', run.run.status === 'passed' && run.run.evidence.length >= 1, JSON.stringify(run.run.status))
    const md = await getText(base, `/api/run/report.md?runId=${encodeURIComponent(run.run.id)}`)
    check('Web 导出 Run Markdown', md.status === 200 && md.text.includes('验证证据'), `${md.status} ${md.text.slice(0, 80)}`)
    const failed = await postJson(base, '/api/run/start', { task: '让失败检查通过', verify: [{ id: 'V1', command: 'node -e "process.exit(1)"', level: 'L1' }] })
    check('/api/run/start 失败任务启动', failed.status === 200 && Boolean(failed.data.runId), JSON.stringify(failed.data))
    const failedRun = await pollJson(`${base}/api/run`, (data) => data.run && data.run.status !== 'running', 60_000)
    check('失败任务最终状态 failed 且有原因', failedRun.run.status === 'failed' && Boolean(failedRun.run.reason), `${failedRun.run.status} ${failedRun.run.reason ?? ''}`.slice(0, 160))
  }
  {
    const started = await postJson(base, '/api/team/start', { task: '让 check.mjs 通过', verify: [{ id: 'V1', command: 'node check.mjs', level: 'L1' }], plan: true, rounds: 2 })
    check('/api/team/start 返回 teamId', started.status === 200 && Boolean(started.data.teamId), JSON.stringify(started.data))
    const team = await pollJson(`${base}/api/team`, (data) => data.team && data.team.status !== 'running')
    check('Web 团队任务通过', team.team.status === 'passed', JSON.stringify(team.team.status))
    check('团队任务板 1 项', Array.isArray(team.team.board) && team.team.board.length >= 1)
    const id = team.team.id
    const md = await getText(base, `/api/team/report.md?id=${encodeURIComponent(id)}`)
    check('Web 导出团队 Markdown', md.status === 200 && md.text.includes('任务板') && String(md.headers.get('content-type')).includes('text/markdown'), String(md.headers.get('content-type')))
    const resume = await postJson(base, '/api/team/resume', { id })
    check('/api/team/resume 启动续跑', resume.status === 200 && Boolean(resume.data.teamId), JSON.stringify(resume.data))
    await pollJson(`${base}/api/team`, (data) => data.team && data.team.status === 'running', 30_000)
    const resumed = await pollJson(`${base}/api/team`, (data) => data.team && data.team.status !== 'running', 120_000)
    check('续跑任务通过', resumed.team.status === 'passed', JSON.stringify(resumed.team.status))
    const reports = await getJson(base, '/api/team')
    check('团队历史有 2 份报告', reports.data.reports.length === 2, String(reports.data.reports.length))
  }
  {
    // 中止：用一条会跑几秒的验收命令，确保能卡在 running
    const started = await postJson(base, '/api/team/start', {
      task: '慢任务',
      verify: [{ id: 'V1', command: 'node -e "setTimeout(()=>process.exit(0),6000)"', level: 'L1' }],
      rounds: 1,
    })
    check('慢任务启动成功', started.status === 200, JSON.stringify(started.data))
    await new Promise((done) => setTimeout(done, 800))
    const abort = await postJson(base, '/api/team/abort', {})
    check('中止接口返回 ok', abort.status === 200 && abort.data.ok === true, JSON.stringify(abort.data))
    const aborted = await pollJson(`${base}/api/team`, (data) => data.team && ['aborted', 'failed'].includes(data.team.status), 30_000)
    check('中止后状态为 aborted/failed', ['aborted', 'failed'].includes(aborted.team.status), aborted.team.status)
  }
  {
    const mode = await postJson(base, '/api/permission-mode', { mode: 'ask' })
    check('切换权限模式到 ask', mode.status === 200 && JSON.stringify(mode.data).includes('ask'))
    await postJson(base, '/api/permission-mode', { mode: 'yolo' })
    const sandbox = await postJson(base, '/api/sandbox', { mode: 'strict' })
    check('切换沙箱档位到 strict', sandbox.status === 200)
    await postJson(base, '/api/sandbox', { mode: 'standard' })
    const compact = await postJson(base, '/api/compact', {})
    check('/api/compact 空历史时明确提示、不崩', (compact.status === 200 && typeof compact.data.contextTokens === 'number') || (compact.status === 400 && Boolean(compact.data.error)), `${compact.status} ${JSON.stringify(compact.data).slice(0, 120)}`)
    const message = await postJson(base, '/api/message', { text: '你好' })
    check('/api/message 接受一轮对话', message.status === 200 || message.status === 202, String(message.status))
    await pollJson(`${base}/api/state`, (data) => data.busy === false, 30_000)
    const after = await getJson(base, '/api/state')
    check('对话结束后状态可读', after.status === 200)
  }
} finally {
  await stopWeb(web)
}

// ============================ F. 真实模型（可选） ============================
if (real) {
  group('F. 真实模型端到端')
  const realWs = join(tmp, 'real-ws')
  await mkdir(realWs, { recursive: true })
  await writeFile(join(realWs, 'calc.mjs'), 'export function add(a, b) {\n  return a + b\n}\n')
  await writeFile(join(realWs, 'calc.test.mjs'), "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { add, sub } from './calc.mjs'\n\ntest('add', () => assert.equal(add(2, 3), 5))\ntest('sub', () => assert.equal(sub(5, 3), 2))\n")
  await writeFile(join(realWs, 'package.json'), JSON.stringify({ name: 'real-ws', private: true, type: 'module', scripts: { test: 'node --test' } }, null, 2))
  {
    const runResult = run(['--task', 'calc.mjs 只有 add，补一个 sub 函数并让 node --test 通过', '--yes', '--cwd', realWs], { timeout: 300_000 })
    check('真实模型单 Run 通过', runResult.status === 0, `exit=${runResult.status} ${runResult.stdout.slice(-300)}`)
    check('真实 Run 有验证证据', runResult.stdout.includes('✔') && /步数/.test(runResult.stdout), runResult.stdout.slice(-200))
  }
  {
    const team = run(['--team', 'calc.mjs 只有 add，请补 sub 并让 node --test 通过', '--team-plan', '--yes', '--cwd', realWs], { timeout: 600_000 })
    check('真实模型团队任务通过', team.status === 0, `exit=${team.status} ${team.stdout.slice(-400)}`)
    check('真实团队有规划/验收过程', /规划|子任务/.test(team.stdout) && /验收/.test(team.stdout), team.stdout.slice(-300))
  }
  {
    const realWeb = await startWeb({ port: realPort, ws: realWs, mock: false })
    try {
      const base = realWeb.base
      // 权限确认：ask 模式下让模型写文件，收到 permission 事件后批准
      await postJson(base, '/api/permission-mode', { mode: 'ask' })
      const controller = new AbortController()
      const response = await fetch(`${base}/api/events`, { signal: controller.signal })
      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''
      const events = []
      const permissionPromise = (async () => {
        const deadline = Date.now() + 120_000
        while (Date.now() < deadline) {
          const { value, done } = await reader.read()
          if (done) break
          buffer += decoder.decode(value, { stream: true })
          const lines = buffer.split('\n')
          buffer = lines.pop() ?? ''
          for (const line of lines) {
            const trimmed = line.trim()
            if (!trimmed.startsWith('data:')) continue
            try {
              events.push(JSON.parse(trimmed.slice(5).trim()))
            } catch {
              /* 半行 */
            }
          }
          const permission = events.find((event) => event.type === 'permission')
          if (permission) return permission
        }
        return null
      })()
      await postJson(base, '/api/message', { text: '在工作区写一个 out.txt，内容是 hello-acceptance' })
      const permission = await permissionPromise
      controller.abort()
      check('ask 模式弹出权限确认', Boolean(permission) && Boolean(permission.id), JSON.stringify(permission).slice(0, 200))
      if (permission) {
        await postJson(base, '/api/permission', { id: permission.id, allow: true })
        await pollJson(`${base}/api/state`, (data) => data.busy === false, 180_000)
        const written = existsSync(join(realWs, 'out.txt')) ? await readFile(join(realWs, 'out.txt'), 'utf8') : ''
        check('批准后文件真的写出来了', written.includes('hello-acceptance'), written.slice(0, 120))
      }
      // 真实模型 Web 中止 + 续跑
      const started = await postJson(base, '/api/team/start', { task: '把 calc.mjs 的 add 改成支持负数并让 node --test 通过', verify: [{ id: 'V1', command: 'node --test', level: 'L1' }], rounds: 2 })
      check('真实 Web 团队任务启动', started.status === 200 && Boolean(started.data.teamId), JSON.stringify(started.data))
      await new Promise((done) => setTimeout(done, 2500))
      const abort = await postJson(base, '/api/team/abort', {})
      check('真实团队任务可中止', abort.status === 200)
      const aborted = await pollJson(`${base}/api/team`, (data) => data.team && ['aborted', 'failed', 'passed'].includes(data.team.status), 120_000)
      check('中止后状态可读', ['aborted', 'failed', 'passed'].includes(aborted.team.status), aborted.team.status)
      // 中止的收尾（teamBusy=false）可能比状态更新晚一拍，等空闲再续跑
      await pollJson(`${base}/api/team`, (data) => data.busy === false, 30_000).catch(() => null)
      const resume = await postJson(base, '/api/team/resume', { id: aborted.team.id })
      check('真实团队任务可续跑', resume.status === 200 && Boolean(resume.data.teamId), JSON.stringify(resume.data))
      await pollJson(`${base}/api/team`, (data) => data.team && data.team.status === 'running', 60_000)
      const resumed = await pollJson(`${base}/api/team`, (data) => data.team && data.team.status !== 'running', 600_000)
      check('真实续跑任务有最终结论', ['passed', 'failed'].includes(resumed.team.status), resumed.team.status)
    } finally {
      await stopWeb(realWeb)
    }
  }
}

// ============================ 汇总 ============================
await rm(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => undefined)

const all = results.flatMap((section) => section.checks)
const failed = all.filter((item) => !item.ok)
const lines = []
lines.push(`# mini-harness ${version} 验收记录`)
lines.push('')
lines.push(`- 时间：${new Date().toISOString()}`)
lines.push(`- 方式：黑盒验收脚本 \`scripts/acceptance.mjs\`（启动真实 CLI / Web 服务，用真实输出断言；不 import 内部实现）`)
lines.push(`- 结果：**${all.length - failed.length}/${all.length} 通过**${failed.length ? `，失败 ${failed.length} 项` : ''}`)
lines.push('')
lines.push('| 分组 | 通过/总数 |')
lines.push('|---|---|')
for (const section of results) {
  const passed = section.checks.filter((item) => item.ok).length
  lines.push(`| ${section.group} | ${passed}/${section.checks.length} |`)
}
lines.push('')
for (const section of results) {
  lines.push(`## ${section.group}`)
  lines.push('')
  lines.push('| 检查项 | 结果 | 证据 |')
  lines.push('|---|---|---|')
  for (const item of section.checks) {
    lines.push(`| ${item.name} | ${item.ok ? '✅' : '❌'} | ${item.evidence.replace(/\|/g, '\\|')} |`)
  }
  lines.push('')
}
const reportPath = join(root, 'docs', `acceptance-${version}.md`)
await writeFile(reportPath, lines.join('\n'), 'utf8')
console.log(`\n验收报告：${reportPath}`)
console.log(`${all.length - failed.length}/${all.length} 通过`)
process.exitCode = failed.length ? 1 : 0
