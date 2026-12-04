// 多 Agent 团队：执行 + 独立验收、硬门禁 + 模型复核、驳回重做、轮次上限、报告落盘。
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseRunSpec } from '../src/run.ts'
import { defaultRules } from '../src/permissions.ts'
import { parseVerifierVerdict, runTeam, formatTeamReport } from '../src/team.ts'

const checks = []
function check(name, ok, detail = '') {
  checks.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? `\n      ${String(detail).slice(0, 500)}` : ''}`)
}

const root = await mkdtemp(join(tmpdir(), 'mh-team-'))

function makeConfig(workspace) {
  return {
    workspace,
    system: '你是一个执行任务的助手。',
    maxSteps: 8,
    tools: true,
    autoCompact: false,
    contextLimit: 32_000,
    temperature: 0,
    permissionMode: 'yolo',
    rules: defaultRules(),
    yes: true,
    allowOutsideWrites: false,
    json: false,
    provider: 'mock',
    model: 'mock',
  }
}

function makeSpec(workspace, verify, task = '写出 out.txt，内容包含 ok') {
  const parsed = parseRunSpec(
    { id: 'team-case', task, verify, budget: { maxSteps: 6, maxRepairRounds: 0, maxStalls: 9, maxWallMs: 0 } },
    { workspace, provider: 'mock', model: 'mock', mode: 'yolo', sandbox: 'standard', temperature: 0 },
  )
  if (!parsed.ok) throw new Error(parsed.error)
  return parsed.spec
}

/** 按脚本返回 tool_call / 文本的假模型；记录收到的 user 消息。 */
function scriptedChat(steps) {
  let index = 0
  const prompts = []
  const chat = async (opts) => {
    const messages = opts.messages
    const lastUser = [...messages].reverse().find((item) => item.role === 'user')
    if (lastUser) prompts.push(String(lastUser.content))
    const step = steps[index]
    index += 1
    if (!step) return { content: '完成', toolCalls: [], finishReason: 'stop' }
    if (step.tool) {
      return {
        content: '',
        toolCalls: [{ id: `call_${index}`, type: 'function', function: { name: step.tool, arguments: JSON.stringify(step.args ?? {}) } }],
        finishReason: 'tool_calls',
      }
    }
    return { content: step.text ?? '完成', toolCalls: [], finishReason: 'stop' }
  }
  chat.prompts = prompts
  return chat
}

const writeCall = (path, content) => ({ tool: 'write_file', args: { path, content } })
const verifyOk = [{ id: 'V1', command: 'node check.mjs', level: 'L1' }]

// ============ 1. 顺利通过：执行 → 干净副本验收 → 团队通过 ============
{
  const ws = join(root, 'happy')
  await mkdir(ws, { recursive: true })
  await writeFile(join(ws, 'check.mjs'), "import { readFileSync } from 'node:fs'\nconst text = readFileSync('out.txt', 'utf8')\nif (!text.includes('ok')) process.exit(1)\nconsole.log('ok')\n", 'utf8')
  const spec = makeSpec(ws, verifyOk)
  const executor = scriptedChat([writeCall('out.txt', 'ok happy'), { text: '写好了' }])
  const verifier = scriptedChat([{ text: '{"pass":true,"reasons":["对题"],"risks":[]}' }])
  const report = await runTeam({
    config: makeConfig(ws),
    spec,
    rounds: 2,
    chat: { executor, verifier },
  })
  check('团队通过', report.status === 'passed' && report.rounds.length === 1, JSON.stringify(report.reason))
  check('报告 JSON/MD 落盘', existsSync(report.reportJson) && existsSync(report.reportMd))
  const text = await readFile(report.reportMd, 'utf8')
  check('报告写清硬门禁与验收结论', text.includes('硬门禁') && text.includes('通过'), text.slice(0, 400))
  const round = report.rounds[0]
  check('硬门禁在干净副本上通过', round.verifier.verifyPassed === true && round.verifier.verifyEvidence.length >= 1, JSON.stringify(round.verifier.verifyReason))
  check('验收工作区是独立副本', round.verifier.workspace !== ws && round.verifier.workspace.includes('verify-r1'), round.verifier.workspace)
  check('干净副本里有执行结果', existsSync(join(round.verifier.workspace, 'out.txt')))
  check('干净副本没有执行者的 Run 记录', !existsSync(join(round.verifier.workspace, '.mini-harness', 'runs', `${spec.id}-r1`)))
  check('干净副本有自己的验收 Run', existsSync(join(round.verifier.workspace, '.mini-harness', 'runs', `${spec.id}-verify-r1`, 'result.json')))
  check('验收 agent 看到了任务原文', verifier.prompts.some((prompt) => prompt.includes('写出 out.txt')), JSON.stringify(verifier.prompts.slice(0, 1)))
  check('验收 agent 看到了证据', verifier.prompts.some((prompt) => prompt.includes('验收命令的真实结果')), '')
  check('执行 Run 记录在目标工作区', Boolean(report.board[0].runId) && existsSync(join(ws, '.mini-harness', 'runs', report.board[0].runId, 'result.json')))
}

// ============ 2. 硬门禁失败：验收 agent 说通过也不算 ============
{
  const ws = join(root, 'hard-fail')
  await mkdir(ws, { recursive: true })
  await writeFile(join(ws, 'check.mjs'), "console.log('fail')\nprocess.exit(1)\n", 'utf8')
  const spec = makeSpec(ws, verifyOk, '这个任务永远过不了')
  const executor = scriptedChat([{ text: '我改好了' }])
  const verifier = scriptedChat([{ text: '{"pass":true,"reasons":["看起来没问题"],"risks":[]}' }])
  const report = await runTeam({ config: makeConfig(ws), spec, rounds: 1, chat: { executor, verifier } })
  check('硬门禁失败时团队失败', report.status === 'failed', report.reason)
  check('失败原因提到硬门禁', report.rounds[0].reasons.some((reason) => reason.includes('硬门禁')), JSON.stringify(report.rounds[0].reasons))
  check('验收 agent 不能推翻硬门禁', report.rounds[0].verifier.modelPass === true && report.rounds[0].verdict === 'reject')
}

// ============ 3. 验收驳回 → 带反馈重做 → 第二轮通过 ============
{
  const ws = join(root, 'veto')
  await mkdir(ws, { recursive: true })
  await writeFile(join(ws, 'check.mjs'), "import { readFileSync } from 'node:fs'\nconst text = readFileSync('out.txt', 'utf8')\nif (!text.includes('ok')) process.exit(1)\nconsole.log('ok')\n", 'utf8')
  const spec = makeSpec(ws, verifyOk)
  const executor = scriptedChat([writeCall('out.txt', 'ok v1'), { text: '第一版' }, writeCall('out.txt', 'ok v2'), { text: '第二版' }])
  const verifier = scriptedChat([
    { text: '{"pass":false,"reasons":["只写了最小实现，漏了边界处理"],"risks":["边界"]}' },
    { text: '{"pass":true,"reasons":["这次补上了"],"risks":[]}' },
  ])
  const report = await runTeam({ config: makeConfig(ws), spec, rounds: 2, chat: { executor, verifier } })
  check('驳回后重做并通过', report.status === 'passed' && report.rounds.length === 2, report.reason)
  check('第一轮被驳回并记录原因', report.rounds[0].verdict === 'reject' && report.rounds[0].reasons.some((reason) => reason.includes('边界')), JSON.stringify(report.rounds[0].reasons))
  check('第二轮执行者收到了驳回反馈', executor.prompts.some((prompt) => prompt.includes('上一轮验收反馈') && prompt.includes('边界')), JSON.stringify(executor.prompts.map((prompt) => prompt.slice(0, 60))))
  check('第二轮验收通过', report.rounds[1].verdict === 'pass')
}

// ============ 4. 轮次耗尽：一直驳回 ============
{
  const ws = join(root, 'exhaust')
  await mkdir(ws, { recursive: true })
  await writeFile(join(ws, 'check.mjs'), "import { readFileSync } from 'node:fs'\nconst text = readFileSync('out.txt', 'utf8')\nif (!text.includes('ok')) process.exit(1)\nconsole.log('ok')\n", 'utf8')
  const spec = makeSpec(ws, verifyOk)
  const executor = scriptedChat([writeCall('out.txt', 'ok 1'), { text: 'v1' }, writeCall('out.txt', 'ok 2'), { text: 'v2' }])
  const verifier = scriptedChat([{ text: '{"pass":false,"reasons":["还是不对"],"risks":[]}' }, { text: '{"pass":false,"reasons":["仍然不对"],"risks":[]}' }])
  const report = await runTeam({ config: makeConfig(ws), spec, rounds: 2, chat: { executor, verifier } })
  check('轮次耗尽后失败', report.status === 'failed' && report.rounds.length === 2, report.reason)
  check('报告记录了每轮驳回原因', report.rounds.every((round) => round.reasons.length > 0))
}

// ============ 5. 没配置验收模型：只看硬门禁 ============
{
  const ws = join(root, 'no-verifier')
  await mkdir(ws, { recursive: true })
  await writeFile(join(ws, 'check.mjs'), "import { readFileSync } from 'node:fs'\nconst text = readFileSync('out.txt', 'utf8')\nif (!text.includes('ok')) process.exit(1)\nconsole.log('ok')\n", 'utf8')
  const spec = makeSpec(ws, verifyOk)
  const executor = scriptedChat([writeCall('out.txt', 'ok nv'), { text: '好了' }])
  const report = await runTeam({ config: makeConfig(ws), spec, rounds: 1, chat: { executor } })
  check('无验收模型时硬门禁决定结果', report.status === 'passed' && report.rounds[0].verifier.modelPass === null, report.reason)
}

// ============ 6. 验收结论解析 ============
{
  const ok = parseVerifierVerdict('```json\n{"pass": true, "reasons": ["好"], "risks": []}\n```')
  check('解析带代码块的 JSON', ok.pass === true && ok.reasons[0] === '好', JSON.stringify(ok))
  const bad = parseVerifierVerdict('我觉得可以')
  check('没有 JSON 按失败处理', bad.pass === false && bad.reasons.length > 0, JSON.stringify(bad))
  const noPass = parseVerifierVerdict('{"reasons":["缺结论"]}')
  check('缺 pass 字段按失败处理', noPass.pass === false, JSON.stringify(noPass))
  const empty = parseVerifierVerdict('{"pass":false}')
  check('驳回没给理由时有兜底', empty.pass === false && empty.reasons.length === 1, JSON.stringify(empty))
  const text = formatTeamReport({
    version: 1,
    task: 't',
    specId: 's',
    status: 'failed',
    reason: 'r',
    plan: { summary: '', subtasks: [], acceptance: [], source: 'fallback' },
    board: [],
    rounds: [],
    wallMs: 1000,
    executorSteps: 0,
    verifierSteps: 0,
    reportDir: '',
    planJson: '',
    boardJson: '',
    reportJson: '',
    reportMd: '',
  })
  check('空报告也能渲染', text.includes('未通过') && text.includes('轮次：0'), text)
}

// ============ 7. 规划 agent：拆子任务 → 逐个执行 → 任务板 ============
{
  const ws = join(root, 'planned')
  await mkdir(ws, { recursive: true })
  await writeFile(
    join(ws, 'check.mjs'),
    "import { existsSync } from 'node:fs'\nif (!existsSync('a.txt') || !existsSync('b.txt')) process.exit(1)\nconsole.log('both-ok')\n",
    'utf8',
  )
  const spec = makeSpec(ws, [{ id: 'V1', command: 'node check.mjs', level: 'L1' }], '分别写 a.txt 和 b.txt')
  const planner = scriptedChat([
    {
      text: '{"summary":"两个文件分开写","subtasks":[{"id":"1","title":"写 a","task":"写 a.txt","verify":[]},{"id":"2","title":"写 b","task":"写 b.txt","verify":[]}],"acceptance":["a.txt 和 b.txt 都存在"]}',
    },
  ])
  const executor = scriptedChat([writeCall('a.txt', 'aaa'), { text: 'a 好了' }, writeCall('b.txt', 'bbb'), { text: 'b 好了' }])
  const verifier = scriptedChat([{ text: '{"pass":true,"reasons":["两个子任务都做了"],"risks":[]}' }])
  const report = await runTeam({ config: makeConfig(ws), spec, rounds: 1, plan: true, chat: { planner, executor, verifier } })
  check('规划后团队通过', report.status === 'passed' && report.rounds.length === 1, report.reason)
  check('规划来源是 planner', report.plan.source === 'planner' && report.plan.subtasks.length === 2, JSON.stringify(report.plan))
  check('plan.json / board.json 落盘', existsSync(report.planJson) && existsSync(report.boardJson))
  check('任务板两项都通过', report.board.length === 2 && report.board.every((entry) => entry.status === 'passed'), JSON.stringify(report.board))
  check('每个子任务各自一个 Run', report.board.every((entry) => entry.runId && entry.runId.includes('-s')), JSON.stringify(report.board.map((entry) => entry.runId)))
  check('报告里有任务板表格', (await readFile(report.reportMd, 'utf8')).includes('## 任务板'))
  check('执行者收到子任务说明', executor.prompts.some((prompt) => prompt.includes('当前子任务') && prompt.includes('写 a.txt')), JSON.stringify(executor.prompts.map((prompt) => prompt.slice(0, 50))))
  check('验收 agent 看到任务板', verifier.prompts.some((prompt) => prompt.includes('任务板') && prompt.includes('写 a')), JSON.stringify(verifier.prompts.slice(0, 1).map((prompt) => prompt.slice(0, 200))))
  check('子任务 Run 记录都在目标工作区', report.board.filter((entry) => entry.runId).every((entry) => existsSync(join(ws, '.mini-harness', 'runs', entry.runId, 'result.json'))))
}

// ============ 8. 规划输出不可解析：退化成单任务，不卡死 ============
{
  const ws = join(root, 'plan-bad')
  await mkdir(ws, { recursive: true })
  await writeFile(join(ws, 'check.mjs'), "console.log('ok')\n", 'utf8')
  const spec = makeSpec(ws, [{ id: 'V1', command: 'node check.mjs', level: 'L1' }], '随便写点东西')
  const planner = scriptedChat([{ text: '我觉得应该分两步，但我不给 JSON' }])
  const executor = scriptedChat([{ text: '完成' }])
  const verifier = scriptedChat([{ text: '{"pass":true,"reasons":["ok"],"risks":[]}' }])
  const report = await runTeam({ config: makeConfig(ws), spec, rounds: 1, plan: true, chat: { planner, executor, verifier } })
  check('规划失败退化成单任务', report.plan.source === 'fallback' && report.plan.subtasks.length === 1, JSON.stringify(report.plan))
  check('退化后仍能通过', report.status === 'passed', report.reason)
}

// ============ 8b. 验收 agent 先回废话、纠正后给 JSON ============
{
  const ws = join(root, 'verifier-retry')
  await mkdir(ws, { recursive: true })
  await writeFile(join(ws, 'check.mjs'), "console.log('ok')\n", 'utf8')
  const spec = makeSpec(ws, [{ id: 'V1', command: 'node check.mjs', level: 'L1' }], '看结构')
  const executor = scriptedChat([{ text: '完成' }])
  const verifier = scriptedChat([{ text: '我觉得没问题，可以过。' }, { text: '{"pass":true,"reasons":["纠正后通过"],"risks":[]}' }])
  const report = await runTeam({ config: makeConfig(ws), spec, rounds: 1, chat: { executor, verifier } })
  check('验收回废话时给一次纠正机会', report.status === 'passed' && report.rounds[0].verifier.reasons[0] === '纠正后通过', report.reason)
  check('纠正后模型步数记账', report.rounds[0].verifier.modelSteps >= 2, String(report.rounds[0].verifier.modelSteps))
}

// ============ 9. mock provider 默认不调验收模型 ============
{
  const ws = join(root, 'mock-no-review')
  await mkdir(ws, { recursive: true })
  await writeFile(join(ws, 'check.mjs'), "console.log('ok')\n", 'utf8')
  const spec = makeSpec(ws, [{ id: 'V1', command: 'node check.mjs', level: 'L1' }], '看结构')
  const report = await runTeam({ config: makeConfig(ws), spec, rounds: 1 })
  check('mock 默认跳过模型复核', report.status === 'passed' && report.rounds[0].verifier.modelPass === null, report.reason)
}

await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => undefined)
const failed = checks.filter((item) => !item.ok)
console.log(`\n${checks.length - failed.length}/${checks.length} 通过`)
process.exitCode = failed.length ? 1 : 0
