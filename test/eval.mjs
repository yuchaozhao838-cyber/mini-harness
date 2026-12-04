// 评测任务包：解析、加载、离线跑批、报告落盘、A/B 对比。
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  compareReports,
  formatEvalReport,
  loadEvalPacks,
  loadEvalReport,
  mockChatFromScript,
  parseEvalPack,
  runEvalPack,
  runEvalSuite,
  saveEvalReport,
} from '../src/eval.ts'
import { defaultRules } from '../src/permissions.ts'

const checks = []
function check(name, ok, detail = '') {
  checks.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? `\n      ${String(detail).slice(0, 500)}` : ''}`)
}

const projectRoot = resolve(import.meta.dirname, '..')
const ws = await mkdtemp(join(tmpdir(), 'mh-eval-'))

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

const basePack = {
  id: 'tiny',
  name: '小任务',
  kind: 'repo-change',
  task: '把 calc.mjs 修好',
  verify: [{ id: 'V1', level: 'L1', command: 'node check.mjs' }],
  expect: { status: 'passed' },
}

// ============ 1. 任务包解析 ============
{
  const ok = parseEvalPack(basePack)
  check('解析最小任务包', ok.ok && ok.value.id === 'tiny' && ok.value.verify.length === 1, JSON.stringify(ok))
  check('解析默认 name=id', ok.ok && ok.value.name === '小任务')
  check('缺 id 报错', !parseEvalPack({ ...basePack, id: '' }).ok)
  check('缺 task 报错', !parseEvalPack({ ...basePack, task: '' }).ok)
  check('kind 非法报错', !parseEvalPack({ ...basePack, kind: 'other' }).ok)
  check('verify 非数组报错', !parseEvalPack({ ...basePack, verify: 'x' }).ok)
  check('level 非法报错', !parseEvalPack({ ...basePack, verify: [{ id: 'V1', command: 'x', level: 'L9' }] }).ok)
  check('verify 缺 command 报错', !parseEvalPack({ ...basePack, verify: [{ id: 'V1', level: 'L1' }] }).ok)
  check('expect.status 非法报错', !parseEvalPack({ ...basePack, expect: { status: 'ok' } }).ok)
  check('fixture 值必须是字符串', !parseEvalPack({ ...basePack, fixture: { 'a.mjs': 1 } }).ok)
  check('mockScript 必须是数组', !parseEvalPack({ ...basePack, mockScript: 'x' }).ok)
  check('budget 只收数字', parseEvalPack({ ...basePack, budget: { maxSteps: 5, maxWallMs: 'x' } }).value.budget.maxSteps === 5)
  check('scope 解析', parseEvalPack({ ...basePack, scope: ['a.mjs'] }).value.scope[0] === 'a.mjs')
}

// ============ 2. 加载真实任务包目录 ============
{
  const loaded = await loadEvalPacks(join(projectRoot, 'evals'))
  check('加载 evals 目录', loaded.packs.length === 8 && loaded.errors.length === 0, JSON.stringify(loaded.errors))
  check('按 id 排序', loaded.packs.map((pack) => pack.id).join(',') === loaded.packs.map((pack) => pack.id).sort().join(','))
  check('任务包都有 expect', loaded.packs.every((pack) => ['passed', 'failed', 'paused'].includes(pack.expect.status)))
  check('覆盖两类任务', loaded.packs.some((pack) => pack.kind === 'new-app') && loaded.packs.some((pack) => pack.kind === 'repo-change'))

  const missing = await loadEvalPacks(join(ws, 'nope'))
  check('目录不存在给错误', missing.packs.length === 0 && missing.errors.length === 1, JSON.stringify(missing.errors))

  const badDir = join(ws, 'bad-packs')
  await mkdtemp(badDir).catch(() => {})
  const { mkdir, writeFile } = await import('node:fs/promises')
  await mkdir(badDir, { recursive: true })
  await writeFile(join(badDir, 'broken.json'), '{ not json', 'utf8')
  const bad = await loadEvalPacks(badDir)
  check('坏 JSON 记错误不崩', bad.packs.length === 0 && bad.errors.length === 1 && bad.errors[0].includes('不是合法 JSON'), JSON.stringify(bad.errors))
}

// ============ 3. 假模型脚本 ============
{
  const chat = mockChatFromScript([
    { tool: 'write_file', args: { path: 'a.mjs', content: 'x' } },
    { text: '好了' },
  ])
  const first = await chat({ messages: [] })
  check('脚本第一步出工具调用', first.toolCalls.length === 1 && first.toolCalls[0].function.name === 'write_file')
  check('工具参数原样传', JSON.parse(first.toolCalls[0].function.arguments).path === 'a.mjs')
  const second = await chat({ messages: [] })
  check('脚本第二步是文本', second.toolCalls.length === 0 && second.content === '好了')
  const third = await chat({ messages: [] })
  check('脚本跑完给收尾文本', third.toolCalls.length === 0 && third.content.includes('结束'))
}

// ============ 4. 跑一个任务包（离线） ============
{
  const pack = parseEvalPack({
    ...basePack,
    fixture: {
      'calc.mjs': 'export function add(a, b) {\n  return a - b\n}\n',
      'check.mjs': "import { add } from './calc.mjs'\nif (add(2, 3) !== 5) process.exit(1)\nconsole.log('ok')\n",
    },
    mockScript: [{ tool: 'write_file', args: { path: 'calc.mjs', content: 'export function add(a, b) {\n  return a + b\n}\n' } }, { text: '改好了' }],
  }).value
  const result = await runEvalPack(pack, { config: makeConfig(ws), workDir: join(ws, 'work'), mock: true })
  check('离线跑通任务包', result.matched && result.actual === 'passed', JSON.stringify(result))
  check('记录步数与证据', result.metrics.steps >= 1 && result.evidence.pass >= 1, JSON.stringify(result.metrics))
  check('临时工作区被收掉', !existsSync(join(ws, 'work', `${pack.id}-*`)))

  // 期望与实际不符 → matched=false + 说清差异
  const wrongExpect = { ...pack, expect: { status: 'failed' } }
  const mismatch = await runEvalPack(wrongExpect, { config: makeConfig(ws), workDir: join(ws, 'work2'), mock: true })
  check('期望不符要标出来', !mismatch.matched && mismatch.mismatches[0].includes('期望 failed'), JSON.stringify(mismatch.mismatches))

  // 步数上限
  const tooTight = { ...pack, expect: { status: 'passed', maxSteps: 0 } }
  const tight = await runEvalPack(tooTight, { config: makeConfig(ws), workDir: join(ws, 'work3'), mock: true })
  check('步数超限要标出来', !tight.matched && tight.mismatches.some((item) => item.includes('步数')), JSON.stringify(tight.mismatches))
}

// ============ 5. 批量跑 + 报告 ============
{
  const okPack = parseEvalPack({
    ...basePack,
    fixture: { 'calc.mjs': 'export function add(a, b) {\n  return a - b\n}\n' },
    verify: [{ id: 'V1', level: 'L1', command: 'node -e "process.exit(0)"' }],
    mockScript: [{ text: '不用改' }],
  }).value
  const failPack = parseEvalPack({
    ...basePack,
    id: 'tiny-fail',
    fixture: { 'calc.mjs': 'export function add(a, b) {\n  return a - b\n}\n' },
    verify: [{ id: 'V1', level: 'L1', command: 'node -e "process.exit(1)"' }],
    budget: { maxSteps: 4, maxRepairRounds: 0, maxStalls: 3, maxWallMs: 0 },
    expect: { status: 'failed' },
    mockScript: [{ text: '改不动' }],
  }).value
  const report = await runEvalSuite([okPack, failPack], { config: makeConfig(ws), workDir: join(ws, 'suite'), mock: true })
  check('批量跑两个包', report.packs.length === 2 && report.summary.total === 2)
  check('通过率统计', report.summary.matched === 2 && report.summary.passRate === 100, JSON.stringify(report.summary))
  check('报告记录模式', report.mode === 'mock')

  const text = formatEvalReport(report)
  check('报告有表格头', text.includes('| 任务包 | 期望 | 实际 | 结果 |'), text.slice(0, 200))
  check('报告有通过率', text.includes('通过：2/2（100%）'), text.slice(0, 300))

  const saved = await saveEvalReport(report, join(ws, 'results'))
  check('报告落盘', existsSync(saved), saved)
  const loaded = await loadEvalReport(saved)
  check('报告能读回来', loaded.summary.matched === 2 && loaded.packs.length === 2)
  check('落盘文件名带时间与模式', /mock\.json$/.test(saved), saved)
}

// ============ 6. A/B 对比 ============
{
  const mk = (mode, model, packs) => ({
    version: 1,
    startedAt: '2026-01-01T00:00:00.000Z',
    finishedAt: '2026-01-01T00:01:00.000Z',
    mode,
    model,
    packs,
    summary: {
      total: packs.length,
      matched: packs.filter((pack) => pack.matched).length,
      passRate: Math.round((packs.filter((pack) => pack.matched).length / packs.length) * 1000) / 10,
      avgSteps: Math.round((packs.reduce((sum, pack) => sum + pack.metrics.steps, 0) / packs.length) * 10) / 10,
      totalWallMs: packs.reduce((sum, pack) => sum + pack.metrics.wallMs, 0),
    },
  })
  const packA = { packId: 'p1', name: 'p1', expected: 'passed', actual: 'passed', matched: true, reason: '', mismatches: [], metrics: { steps: 3, repairRounds: 0, wallMs: 1000, tokensIn: 0, tokensOut: 0 }, evidence: { pass: 1, fail: 0, skip: 0, total: 1 }, runId: 'r1' }
  const packB = { ...packA, packId: 'p2', name: 'p2', actual: 'failed', matched: false, metrics: { ...packA.metrics, steps: 6 } }
  const a = mk('mock', { provider: 'mock', model: 'mock' }, [packA])
  const b = mk('model', { provider: 'p', model: 'm' }, [{ ...packA, matched: true, metrics: { ...packA.metrics, steps: 5 } }])
  const same = compareReports(a, a)
  check('同一份报告对比说一致', same.includes('逐包结果一致'), same)
  const diff = compareReports(a, b)
  check('A/B 对比有通过率行', diff.includes('| 通过率 |'), diff.slice(0, 300))
  check('A/B 对比有逐包差异', diff.includes('步数 3 → 5'), diff)
  const bFail = compareReports(a, mk('model', { provider: 'p', model: 'm' }, [{ ...packB, packId: 'p1', name: 'p1' }]))
  check('A/B 能看出 A 过 B 败', bFail.includes('A 过 B 败'), bFail)
}

await rm(ws, { recursive: true, force: true })
const failed = checks.filter((item) => !item.ok)
console.log(`\n${checks.length - failed.length}/${checks.length} 通过`)
process.exitCode = failed.length ? 1 : 0
