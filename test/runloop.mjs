// Run 状态机端到端测试：完成门禁、修复轮、无进展暂停、断点续跑、只验证模式。
// 模型调用用注入的脚本函数模拟，不联网；验证命令是真跑 node 进程。
import { existsSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { executeRun, resumeRun, verifyOnly } from '../src/runloop.ts'
import { RunStore, parseRunSpec } from '../src/run.ts'
import { defaultRules } from '../src/permissions.ts'
import { templateVerify } from '../src/template.ts'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const ws = join(root, 'test', 'tmp-runloop')

const checks = []
function check(name, ok, detail = '') {
  checks.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? `\n      ${String(detail).slice(0, 500)}` : ''}`)
}

async function resetWs() {
  await rm(ws, { recursive: true, force: true })
  await mkdir(ws, { recursive: true })
}

function makeConfig() {
  return {
    workspace: ws,
    system: '你是一个执行任务的助手。',
    maxSteps: 8,
    tools: true,
    autoCompact: false,
    contextLimit: 32_000,
    temperature: 0,
    permissionMode: 'ask',
    rules: defaultRules(),
    yes: true,
    allowOutsideWrites: false,
    json: false,
    provider: 'mock',
  }
}

/** 最小写入工具：够 agent 改文件就行。 */
function makeWriteTool() {
  return {
    spec: {
      type: 'function',
      function: {
        name: 'write_file',
        description: '写文件',
        parameters: {
          type: 'object',
          properties: { path: { type: 'string' }, content: { type: 'string' } },
          required: ['path', 'content'],
        },
      },
    },
    risk: 'write',
    summary: (args) => `写 ${args.path}`,
    pathOf: (args) => join(ws, String(args.path)),
    run: async (args) => {
      const abs = join(ws, String(args.path))
      await mkdir(dirname(abs), { recursive: true })
      await writeFile(abs, String(args.content), 'utf8')
      return `已写入 ${args.path}`
    },
  }
}

const writeCall = (path, content, id = 'call_w') => ({
  content: '',
  toolCalls: [
    {
      id,
      type: 'function',
      function: { name: 'write_file', arguments: JSON.stringify({ path, content }) },
    },
  ],
  finishReason: 'tool_calls',
  usage: { prompt_tokens: 20, completion_tokens: 8 },
})
const textCall = (text) => ({ content: text, toolCalls: [], finishReason: 'stop', usage: { prompt_tokens: 20, completion_tokens: 8 } })

/** 按顺序返回预设响应的假模型。 */
function scriptedChat(responses) {
  let index = 0
  const calls = []
  const chat = async (opts) => {
    calls.push(opts.messages.length)
    const response = responses[Math.min(index, responses.length - 1)]
    index += 1
    return typeof response === 'function' ? response(opts) : response
  }
  chat.calls = calls
  return chat
}

const defaults = { workspace: ws, provider: 'mock', model: 'fake', mode: 'ask', sandbox: 'standard' }
const mkSpec = (verify, extra = {}) => {
  const parsed = parseRunSpec({ task: '实现 add 函数', verify, ...extra }, defaults)
  if (!parsed.ok) throw new Error(parsed.error)
  return parsed.spec
}

const VERIFY_ADD = {
  id: 'V1',
  command:
    'node -e "import(\'./calc.mjs\').then(m=>{const r=m.add(2,3);if(r!==5){console.error(\'add(2,3)=\'+r);process.exit(1)};console.log(\'ok\')}).catch(e=>{console.error(e.message);process.exit(1)})"',
  level: 'L1',
  proves: 'add(2,3) 等于 5',
}

const WRONG = 'export function add(a, b) {\n  return a - b\n}\n'
const RIGHT = 'export function add(a, b) {\n  return a + b\n}\n'

// ============ 1. 正常路径：第一版错了，看到证据后修好，门禁放行 ============
{
  await resetWs()
  const spec = mkSpec([VERIFY_ADD], { budget: { maxSteps: 20, maxRepairRounds: 2, maxStalls: 3, maxWallMs: 0 } })
  const chat = scriptedChat([writeCall('calc.mjs', WRONG), textCall('做完了'), writeCall('calc.mjs', RIGHT), textCall('修好了')])
  const phases = []
  const evidenceSeen = []
  const result = await executeRun({
    config: makeConfig(),
    spec,
    tools: [makeWriteTool()],
    chat,
    hooks: {
      onPhase: (phase) => phases.push(phase),
      onEvidence: (evidence) => evidenceSeen.push(evidence),
    },
  })

  check('正常路径：状态是 passed', result.status === 'passed', `${result.status} / ${result.reason}`)
  check('正常路径：原因说明验证通过', result.reason === '验证通过', result.reason)
  check('正常路径：跑了两轮（一轮失败一轮修复）', result.metrics.repairRounds === 1, String(result.metrics.repairRounds))
  check('正常路径：有检查点', result.checkpoints.length === 1, JSON.stringify(result.checkpoints))
  check('正常路径：验收条件标记为满足', result.acceptance[0].met === true)
  check('正常路径：证据里有 L1 通过', result.evidence.some((item) => item.level === 'L1' && item.verdict === 'pass'))
  check('正常路径：阶段顺序正确', phases.join('>') === 'baseline>implement>verify>repair>verify>checkpoint', phases.join('>'))
  check('正常路径：失败那一轮也回调了证据', evidenceSeen.length === 2 && evidenceSeen[0].some((item) => item.verdict === 'fail'))
  check('正常路径：文件被改对', (await readFile(join(ws, 'calc.mjs'), 'utf8')).includes('a + b'))
  check('正常路径：模型被调用了 4 次', chat.calls.length === 4, String(chat.calls.length))

  const store = new RunStore(ws, spec.id)
  const saved = await store.loadResult()
  check('正常路径：result.json 落盘', saved?.status === 'passed', JSON.stringify(saved?.status))
  const events = await store.readEvents()
  const types = events.map((event) => event.type)
  check('正常路径：事件流含 run_start/run_end', types[0] === 'run_start' && types[types.length - 1] === 'run_end', types.join(','))
  check('正常路径：事件流记录了 baseline 与 verify', types.includes('baseline') && types.includes('verify'))
  check('正常路径：事件序号连续', events.every((event, index) => event.seq === index + 1), JSON.stringify(events.map((e) => e.seq)))
  check('正常路径：生成了报告产物', result.artifacts.some((artifact) => artifact.path.endsWith('report.md')))
  const report = await readFile(join(store.dir, 'artifacts', 'report.md'), 'utf8')
  check('正常路径：报告里有验证证据', report.includes('验证证据') && report.includes('V1'))
  const checkpointDir = join(store.dir, result.checkpoints[0])
  check('正常路径：检查点目录存在', existsSync(join(checkpointDir, 'state.json')))
  const cpState = JSON.parse(await readFile(join(checkpointDir, 'state.json'), 'utf8'))
  check('正常路径：检查点记了改过的文件', cpState.files.some((file) => file.path === 'calc.mjs'), JSON.stringify(cpState.files))
}

// ============ 2. 一直修不好：用完修复轮次后失败 ============
{
  await resetWs()
  const spec = mkSpec([VERIFY_ADD], { budget: { maxSteps: 40, maxRepairRounds: 1, maxStalls: 9, maxWallMs: 0 } })
  const chat = scriptedChat([writeCall('calc.mjs', WRONG), textCall('做完了'), writeCall('calc.mjs', WRONG), textCall('又做完了')])
  const result = await executeRun({ config: makeConfig(), spec, tools: [makeWriteTool()], chat })
  check('修不好：状态是 failed', result.status === 'failed', `${result.status} / ${result.reason}`)
  check('修不好：原因提到修复轮次', result.reason.includes('修复'), result.reason)
  check('修不好：没有生成通过检查点', result.checkpoints.length === 0, JSON.stringify(result.checkpoints))
  check('修不好：验收条件未满足', result.acceptance[0].met === false)
  check('修不好：证据里保留了失败输出', result.evidence.some((item) => item.verdict === 'fail' && item.outputTail.includes('add(2,3)')))
}

// ============ 3. 无进展：同样的错误反复出现 → 暂停并保存检查点 ============
{
  await resetWs()
  const spec = mkSpec([VERIFY_ADD], { budget: { maxSteps: 60, maxRepairRounds: 9, maxStalls: 1, maxWallMs: 0 } })
  const chat = scriptedChat([writeCall('calc.mjs', WRONG), textCall('做完了')])
  const stalls = []
  const result = await executeRun({
    config: makeConfig(),
    spec,
    tools: [makeWriteTool()],
    chat,
    hooks: { onStall: (reasons, attempt) => stalls.push(attempt) },
  })
  check('无进展：状态是 paused', result.status === 'paused', `${result.status} / ${result.reason}`)
  check('无进展：原因提到暂停与检查点', result.reason.includes('已暂停') && result.reason.includes('检查点'), result.reason)
  check('无进展：触发了无进展告警', stalls.length >= 1 && result.metrics.stalls >= 1, JSON.stringify(stalls))
  check('无进展：保存了检查点', result.checkpoints.length >= 1, JSON.stringify(result.checkpoints))
  check('无进展：暂停后步数没有失控', result.metrics.steps <= spec.budget.maxSteps)
}

// ============ 4. 没有验收命令：直接拒绝执行 ============
{
  await resetWs()
  const spec = mkSpec([])
  const chat = scriptedChat([textCall('我做完了')])
  const result = await executeRun({ config: makeConfig(), spec, tools: [], chat })
  check('无验收命令：状态 failed', result.status === 'failed')
  check('无验收命令：原因说清要配 verify', result.reason.includes('验收命令'), result.reason)
  check('无验收命令：没有调用模型', chat.calls.length === 0, String(chat.calls.length))
}

// ============ 5. 断点续跑：从检查点恢复文件后继续 ============
{
  await resetWs()
  const spec = mkSpec([VERIFY_ADD], { budget: { maxSteps: 60, maxRepairRounds: 9, maxStalls: 1, maxWallMs: 0 } })
  const paused = await executeRun({
    config: makeConfig(),
    spec,
    tools: [makeWriteTool()],
    chat: scriptedChat([writeCall('calc.mjs', WRONG), textCall('做完了')]),
  })
  check('续跑：第一次运行是 paused', paused.status === 'paused', paused.status)
  // 模拟「用户手动改坏了文件」，续跑时应先恢复检查点
  await writeFile(join(ws, 'calc.mjs'), 'this is not valid js (((\n', 'utf8')
  const resumed = await resumeRun({
    config: makeConfig(),
    spec,
    tools: [makeWriteTool()],
    chat: scriptedChat([writeCall('calc.mjs', RIGHT), textCall('修好了')]),
    runId: spec.id,
  })
  check('续跑：状态变成 passed', resumed.status === 'passed', `${resumed.status} / ${resumed.reason}`)
  check('续跑：文件被改对', (await readFile(join(ws, 'calc.mjs'), 'utf8')).includes('a + b'))
  const store = new RunStore(ws, spec.id)
  const events = await store.readEvents()
  check('续跑：事件流里有 resume 记录', events.some((event) => event.type === 'resume'), events.map((e) => e.type).join(','))
}

// ============ 6. 只验证模式 ============
{
  await resetWs()
  await writeFile(join(ws, 'calc.mjs'), RIGHT, 'utf8')
  const spec = mkSpec([VERIFY_ADD])
  const { gate, result } = await verifyOnly({ spec })
  check('只验证：门禁通过', gate.passed === true, JSON.stringify(gate))
  check('只验证：结果状态 passed', result.status === 'passed')
  check('只验证：证据落盘', (await new RunStore(ws, spec.id).loadResult())?.status === 'passed')
}

// ============ 7. 改动范围：动了 scope 之外的文件，门禁不放行 ============
{
  await resetWs()
  const spec = mkSpec([VERIFY_ADD], {
    scope: ['src/**'],
    budget: { maxSteps: 20, maxRepairRounds: 0, maxStalls: 9, maxWallMs: 0 },
  })
  const chat = scriptedChat([writeCall('calc.mjs', RIGHT), textCall('修好了')])
  const result = await executeRun({ config: makeConfig(), spec, tools: [makeWriteTool()], chat })
  check('范围外改动：状态 failed', result.status === 'failed', `${result.status} / ${result.reason}`)
  check('范围外改动：证据里有 scope 阻断', result.evidence.some((item) => item.commandId === 'scope' && item.verdict === 'fail'), JSON.stringify(result.evidence.map((e) => e.commandId)))
  check('范围外改动：changes 里标了 outside', result.changes?.outside.includes('calc.mjs'), JSON.stringify(result.changes))
  check('范围外改动：即使验证命令通过也不放行', result.evidence.some((item) => item.commandId === 'V1' && item.verdict === 'pass'))
}

// ============ 8. 上下文编译：仓库地图与基线失败进提示词 ============
{
  await resetWs()
  await mkdir(join(ws, 'src'), { recursive: true })
  await writeFile(join(ws, 'src', 'alpha.ts'), 'export function alpha() {\n  return 1\n}\n', 'utf8')
  const prompts = []
  const chat = async (opts) => {
    const last = [...opts.messages].reverse().find((message) => message.role === 'user')
    prompts.push(String(last?.content ?? ''))
    return textCall('看过了')
  }
  const spec = mkSpec([{ id: 'V1', command: 'node -e "process.exit(0)"', level: 'L1' }], {
    kind: 'repo-change',
    budget: { maxSteps: 10, maxRepairRounds: 0, maxStalls: 9, maxWallMs: 0 },
  })
  const result = await executeRun({ config: makeConfig(), spec, tools: [makeWriteTool()], chat })
  check('上下文：仓库地图进了提示词', prompts[0]?.includes('仓库地图') && prompts[0]?.includes('alpha'), prompts[0]?.slice(0, 200))
  check('上下文：地图里带文件路径', prompts[0]?.includes('src/alpha.ts'), prompts[0]?.slice(0, 300))
  check('上下文：任务仍然通过', result.status === 'passed', result.reason)

  // 基线就失败的场景：提示词里要说明「别当成你的锅」
  await resetWs()
  await writeFile(join(ws, 'calc.mjs'), WRONG, 'utf8')
  const prompts2 = []
  let round = 0
  const chat2 = async (opts) => {
    const last = [...opts.messages].reverse().find((message) => message.role === 'user')
    prompts2.push(String(last?.content ?? ''))
    round += 1
    return round === 1 ? writeCall('calc.mjs', RIGHT) : textCall('修好了')
  }
  const spec2 = mkSpec([VERIFY_ADD], { budget: { maxSteps: 20, maxRepairRounds: 1, maxStalls: 9, maxWallMs: 0 } })
  const result2 = await executeRun({ config: makeConfig(), spec: spec2, tools: [makeWriteTool()], chat: chat2 })
  check('上下文：基线失败写进提示词', prompts2[0]?.includes('基线状态'), prompts2[0]?.slice(0, 200))
  check('上下文：基线失败带命令号', prompts2[0]?.includes('[V1]'), prompts2[0]?.slice(0, 300))
  check('上下文：基线失败后仍然能修好', result2.status === 'passed', result2.reason)
  check('上下文：changes 记了修改的文件', result2.changes?.modified.includes('calc.mjs'), JSON.stringify(result2.changes))
}

// ============ 9. 0→1：模板脚手架 + 模板自带验收命令 ============
{
  await resetWs()
  const spec = mkSpec(templateVerify('node-cli'), {
    kind: 'new-app',
    template: 'node-cli',
    task: '在模板基础上把问候语改成中文',
    budget: { maxSteps: 10, maxRepairRounds: 1, maxStalls: 9, maxWallMs: 0 },
  })
  const events = []
  const prompts = []
  const chat = async (opts) => {
    const last = [...opts.messages].reverse().find((message) => message.role === 'user')
    prompts.push(String(last?.content ?? ''))
    return textCall('模板已经够用了')
  }
  const result = await executeRun({
    config: makeConfig(),
    spec,
    tools: [makeWriteTool()],
    chat,
    hooks: { onEvent: (event) => events.push(event) },
  })
  check('0→1：状态 passed', result.status === 'passed', `${result.status} / ${result.reason}`)
  check('0→1：骨架文件被写出来', existsSync(join(ws, 'src', 'index.mjs')) && existsSync(join(ws, 'package.json')))
  check('0→1：事件流里有 scaffold', events.some((event) => event.type === 'scaffold'), events.map((e) => e.type).join(','))
  check('0→1：提示词里说明起始模板', prompts[0]?.includes('起始模板') && prompts[0]?.includes('node-cli'), prompts[0]?.slice(0, 300))
  check('0→1：模板验收命令跑通', result.evidence.filter((item) => item.verdict === 'pass').length >= 2, JSON.stringify(result.evidence.map((e) => `${e.commandId}:${e.verdict}`)))
  const report = await readFile(join(new RunStore(ws, spec.id).dir, 'artifacts', 'report.md'), 'utf8')
  check('0→1：报告里记了模板骨架', report.includes('模板骨架') && report.includes('src/index.mjs'), report.slice(0, 400))

  // 模板不存在：直接失败，不调模型
  await resetWs()
  const badSpec = mkSpec(templateVerify('node-cli'), { kind: 'new-app', template: 'nope' })
  const badChat = scriptedChat([textCall('不该被调用')])
  const bad = await executeRun({ config: makeConfig(), spec: badSpec, tools: [makeWriteTool()], chat: badChat })
  check('0→1：未知模板直接失败', bad.status === 'failed' && bad.reason.includes('没有这个模板'), bad.reason)
  check('0→1：未知模板不调用模型', badChat.calls.length === 0, String(badChat.calls.length))
}

  // 工作区里只有散落文件（spec.json 之类）时，模板照样能落地
  await resetWs()
  await writeFile(join(ws, 'spec.json'), '{ "task": "x" }\n', 'utf8')
  const looseSpec = mkSpec(templateVerify('node-cli'), { kind: 'new-app', template: 'node-cli', task: '按模板起项目' })
  const loose = await executeRun({ config: makeConfig(), spec: looseSpec, tools: [makeWriteTool()], chat: scriptedChat([textCall('好')]) })
  check('0→1：散落文件不阻止模板落地', loose.status === 'passed' && existsSync(join(ws, 'src', 'index.mjs')), `${loose.status} / ${loose.reason}`)

  // 工作区里已经有一个别的项目：0→1 不覆盖，直接失败
  await resetWs()
  await writeFile(join(ws, 'package.json'), '{ "name": "别人的项目" }\n', 'utf8')
  const conflictSpec = mkSpec(templateVerify('node-cli'), { kind: 'new-app', template: 'node-cli', task: '起个项目' })
  const conflictChat = scriptedChat([textCall('不该被调用')])
  const conflict = await executeRun({ config: makeConfig(), spec: conflictSpec, tools: [makeWriteTool()], chat: conflictChat })
  check('0→1：已有别的项目时失败快返', conflict.status === 'failed' && conflict.reason.includes('无法落地'), conflict.reason)
  check('0→1：冲突时不调用模型', conflictChat.calls.length === 0, String(conflictChat.calls.length))
  check('0→1：冲突时不动别人的文件', (await readFile(join(ws, 'package.json'), 'utf8')).includes('别人的项目'))

// ============ 10. L3 浏览器证据进 Run ============
{
  await resetWs()
  await writeFile(join(ws, 'app.js'), 'export const ok = true\n', 'utf8')
  const spec = mkSpec(
    [
      { id: 'V1', command: 'node -e "process.exit(0)"', level: 'L1', proves: '脚本能跑' },
      { id: 'V2', command: 'browser http://127.0.0.1:1/', level: 'L3', proves: '页面能打开', browser: { url: 'http://127.0.0.1:1/', expect: [{ selector: '#app' }] } },
    ],
    { budget: { maxSteps: 6, maxRepairRounds: 0, maxStalls: 9, maxWallMs: 0 } },
  )
  const observations = []
  const result = await executeRun({
    config: makeConfig(),
    spec,
    tools: [makeWriteTool()],
    chat: scriptedChat([textCall('做完了')]),
    browserRun: async (check) => {
      observations.push(check.url)
      return {
        ok: true, skipped: false, url: check.url, title: '页面', browser: 'Edge',
        consoleErrors: [], failedRequests: [], matches: [{ selector: '#app', count: 1, sample: '内容' }], problems: [], durationMs: 5,
      }
    },
  })
  check('L3：Run 通过', result.status === 'passed', `${result.status} / ${result.reason}`)
  check('L3：证据里有浏览器项', result.evidence.some((item) => item.level === 'L3' && item.verdict === 'pass'), JSON.stringify(result.evidence.map((e) => `${e.commandId}:${e.level}:${e.verdict}`)))
  check('L3：浏览器执行器被调用', observations.length >= 1, String(observations.length))

  // 浏览器失败要挡门禁
  await resetWs()
  const badSpec = mkSpec(
    [
      { id: 'V1', command: 'node -e "process.exit(0)"', level: 'L1' },
      { id: 'V2', command: 'browser http://127.0.0.1:1/', level: 'L3', browser: { url: 'http://127.0.0.1:1/' } },
    ],
    { budget: { maxSteps: 6, maxRepairRounds: 0, maxStalls: 9, maxWallMs: 0 } },
  )
  const bad = await executeRun({
    config: makeConfig(),
    spec: badSpec,
    tools: [makeWriteTool()],
    chat: scriptedChat([textCall('做完了')]),
    browserRun: async (check) => ({
      ok: false, skipped: false, url: check.url, title: '页面', browser: 'Edge',
      consoleErrors: ['boom'], failedRequests: [], matches: [], problems: ['控制台有 1 个错误：boom'], durationMs: 5,
    }),
  })
  check('L3：浏览器失败挡住完成', bad.status === 'failed', `${bad.status} / ${bad.reason}`)
  check('L3：失败证据落在 V2', bad.evidence.some((item) => item.commandId === 'V2' && item.verdict === 'fail'), JSON.stringify(bad.evidence.map((e) => `${e.commandId}:${e.verdict}`)))
  check('L3：失败原因说明验证未过', bad.reason.includes('验证未通过'), bad.reason)
}

// ============ 11. 第三方来源与许可证门禁 ============
{
  await resetWs()
  const allowSource = {
    repo: 'mit/demo',
    url: 'https://github.com/mit/demo',
    commit: 'a'.repeat(40),
    license: 'MIT',
    licenseVerdict: 'allow',
    retrievedAt: new Date().toISOString(),
  }
  const spec = mkSpec([{ id: 'V1', command: 'node -e "process.exit(0)"', level: 'L1' }], {
    sources: [allowSource],
    budget: { maxSteps: 6, maxRepairRounds: 0, maxStalls: 9, maxWallMs: 0 },
  })
  const ok = await executeRun({ config: makeConfig(), spec, tools: [makeWriteTool()], chat: scriptedChat([textCall('好')]) })
  check('来源：放行许可证不挡完成', ok.status === 'passed', `${ok.status} / ${ok.reason}`)
  const store = new RunStore(ws, spec.id)
  const sourcesFile = join(store.dir, 'artifacts', 'sources.json')
  check('来源：落盘 sources.json', existsSync(sourcesFile), sourcesFile)
  const report = await readFile(join(store.dir, 'artifacts', 'report.md'), 'utf8')
  check('来源：报告里列了第三方来源', report.includes('第三方来源') && report.includes('mit/demo'), report.slice(0, 500))
  const noticeFile = join(store.dir, 'artifacts', 'NOTICE')
  const sbomFile = join(store.dir, 'artifacts', 'sbom.cdx.json')
  check('合规：NOTICE 落盘', existsSync(noticeFile), noticeFile)
  check('合规：SBOM 落盘且是 CycloneDX', existsSync(sbomFile) && JSON.parse(await readFile(sbomFile, 'utf8')).bomFormat === 'CycloneDX', sbomFile)
  check('合规：报告指向两份产物', report.includes('artifacts/NOTICE') && report.includes('artifacts/sbom.cdx.json'), report.slice(-600))
  check('合规：报告写了合规总结', report.includes('合规：共 1 个第三方来源'), report.slice(-600))

  // review 档：不挡完成，但要留一条需要人工确认的证据
  await resetWs()
  const reviewSpec = mkSpec([{ id: 'V1', command: 'node -e "process.exit(0)"', level: 'L1' }], {
    sources: [{ ...allowSource, repo: 'mpl/demo', license: 'MPL-2.0', licenseVerdict: 'review' }],
    budget: { maxSteps: 6, maxRepairRounds: 0, maxStalls: 9, maxWallMs: 0 },
  })
  const review = await executeRun({ config: makeConfig(), spec: reviewSpec, tools: [makeWriteTool()], chat: scriptedChat([textCall('好')]) })
  check('来源：review 不挡完成', review.status === 'passed', `${review.status} / ${review.reason}`)
  check('来源：review 留人工确认证据', review.evidence.some((item) => item.commandId === 'license:mpl/demo' && item.verdict === 'skip'), JSON.stringify(review.evidence.map((e) => `${e.commandId}:${e.verdict}`)))

  await resetWs()
  const blockSource = { ...allowSource, repo: 'gpl/demo', license: 'GPL-3.0', licenseVerdict: 'block' }
  const badSpec = mkSpec([{ id: 'V1', command: 'node -e "process.exit(0)"', level: 'L1' }], {
    sources: [blockSource],
    budget: { maxSteps: 6, maxRepairRounds: 0, maxStalls: 9, maxWallMs: 0 },
  })
  const bad = await executeRun({ config: makeConfig(), spec: badSpec, tools: [makeWriteTool()], chat: scriptedChat([textCall('好')]) })
  check('来源：禁止许可证挡住完成', bad.status === 'failed', `${bad.status} / ${bad.reason}`)
  check('来源：证据里有 license 阻断', bad.evidence.some((item) => item.commandId.startsWith('license:gpl/demo') && item.verdict === 'fail'), JSON.stringify(bad.evidence.map((e) => e.commandId)))
  check('来源：禁止许可证时不调用模型', bad.metrics.steps === 0, String(bad.metrics.steps))
  check('来源：阻断证据说明许可证原因', bad.evidence.some((item) => item.commandId.startsWith('license:') && item.outputTail.includes('许可证')), JSON.stringify(bad.evidence.find((item) => item.commandId.startsWith('license:'))?.outputTail))
}

await rm(ws, { recursive: true, force: true })
const failed = checks.filter((c) => !c.ok)
console.log(`\n${checks.length - failed.length}/${checks.length} 通过`)
process.exitCode = failed.length ? 1 : 0
