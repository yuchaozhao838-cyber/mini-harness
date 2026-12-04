// Run 协议与落盘测试：spec 校验、事件流、产物、结果、检查点。
import { existsSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  RunStore,
  clipTail,
  defaultBudget,
  formatEvidence,
  listRuns,
  loadRunSpec,
  newRunId,
  parseRunSpec,
  runDir,
  runsDir,
} from '../src/run.ts'
import { CheckpointStore } from '../src/checkpoint.ts'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const ws = join(root, 'test', 'tmp-run')
await rm(ws, { recursive: true, force: true })
await mkdir(ws, { recursive: true })

const checks = []
function check(name, ok, detail = '') {
  checks.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? `\n      ${String(detail).slice(0, 300)}` : ''}`)
}

const defaults = { workspace: ws, provider: 'deepseek', model: 'm', mode: 'ask', sandbox: 'standard' }

// ---------- parseRunSpec ----------
const bad1 = parseRunSpec(null, defaults)
check('非对象被拒绝', bad1.ok === false && bad1.error.includes('JSON 对象'), JSON.stringify(bad1))
const bad2 = parseRunSpec({}, defaults)
check('缺 task 被拒绝', bad2.ok === false && bad2.error.includes('task'), JSON.stringify(bad2))
const bad3 = parseRunSpec({ task: 'x', verify: [{ command: 'npm test', level: 'L9' }] }, defaults)
check('非法验证层级被拒绝', bad3.ok === false && bad3.error.includes('L0/L1/L2/L3/L4'), JSON.stringify(bad3))
const bad4 = parseRunSpec({ task: 'x', verify: [{ level: 'L1' }] }, defaults)
check('验证命令缺 command 被拒绝', bad4.ok === false && bad4.error.includes('缺少 command'), JSON.stringify(bad4))

const min = parseRunSpec({ task: '  修一个 bug  ' }, defaults)
check('最小 spec 可解析', min.ok === true, JSON.stringify(min))
check('task 去空白', min.spec.task === '修一个 bug')
check('没写 acceptance 时用 task 兜底', min.spec.acceptance.length === 1 && min.spec.acceptance[0].text === '修一个 bug')
check('默认预算填好', min.spec.budget.maxSteps === defaultBudget().maxSteps)
check('默认 workspace 用传入值', min.spec.workspace === ws)
check('默认权限用传入值', min.spec.permissions.mode === 'ask' && min.spec.permissions.sandbox === 'standard')
check('run id 有日期前缀', /^\d{8}-\d{6}-[a-z0-9]{4}$/.test(min.spec.id), min.spec.id)

const full = parseRunSpec(
  {
    task: '给计算器加除法',
    kind: 'new-app',
    template: 'vite-react',
    acceptance: ['能算 1/2', { id: 'A9', text: '除零有提示', level: 'L2' }],
    verify: [
      { id: 'T', command: 'node test.mjs', level: 'L1', proves: '单测通过', timeoutMs: 5000 },
      { command: 'npm run lint', level: 'L1', optional: true },
    ],
    budget: { maxSteps: 7, maxRepairRounds: 1, maxStalls: 1, maxWallMs: 60_000 },
    model: { provider: 'custom', model: 'x', temperature: 0 },
    permissions: { mode: 'auto', sandbox: 'strict' },
    seed: 42,
    notes: '注意除零',
  },
  defaults,
)
check('完整 spec 可解析', full.ok === true, JSON.stringify(full))
check('字符串验收条件自动编号', full.spec.acceptance[0].id === 'A1' && full.spec.acceptance[0].text === '能算 1/2')
check('验收条件可带层级', full.spec.acceptance[1].level === 'L2')
check('验证命令默认编号', full.spec.verify[1].id === 'V2')
check('可选标记保留', full.spec.verify[1].optional === true)
check('预算被采用', full.spec.budget.maxSteps === 7 && full.spec.budget.maxWallMs === 60_000)
check('模型与权限被采用', full.spec.model.provider === 'custom' && full.spec.permissions.sandbox === 'strict')
check('种子保留', full.spec.seed === 42)
check('kind 校验', parseRunSpec({ task: 'x', kind: 'nonsense' }, defaults).spec.kind === 'repo-change')

// ---------- loadRunSpec ----------
const specFile = join(ws, 'spec.json')
await writeFile(specFile, JSON.stringify({ spec: { task: '来自文件' } }), 'utf8')
const loaded = await loadRunSpec(specFile, defaults)
check('可从文件读 spec（支持 {spec} 包裹）', loaded.ok === true && loaded.spec.task === '来自文件', JSON.stringify(loaded))
const missing = await loadRunSpec(join(ws, 'nope.json'), defaults)
check('文件不存在给出清晰错误', missing.ok === false && missing.error.includes('读不到'), JSON.stringify(missing))
await writeFile(specFile, '{ bad json', 'utf8')
const brokenJson = await loadRunSpec(specFile, defaults)
check('坏 JSON 给出清晰错误', brokenJson.ok === false && brokenJson.error.includes('不是合法 JSON'), JSON.stringify(brokenJson))

// ---------- RunStore ----------
const spec = full.spec
spec.workspace = ws
const store = new RunStore(ws, spec.id)
check('run 目录按工作区组织', store.dir.startsWith(runsDir(ws)), store.dir)
await store.init(spec)
check('spec.json 落盘', existsSync(store.specPath))
check('events.jsonl 初始化', existsSync(store.eventsPath))
const savedSpec = await store.loadSpec()
check('spec 能读回', savedSpec?.task === '给计算器加除法')

const e1 = await store.append('run_start', { task: spec.task })
const e2 = await store.append('phase', { phase: 'baseline' })
check('事件序号递增', e1.seq === 1 && e2.seq === 2, `${e1.seq},${e2.seq}`)
const events = await store.readEvents()
check('事件能读回', events.length === 2 && events[1].data.phase === 'baseline', JSON.stringify(events))
check('事件带时间戳', typeof events[0].at === 'string' && events[0].at.includes('T'))

const art = await store.saveArtifact('log', 'build.log', 'hello')
check('产物落盘', existsSync(join(store.dir, art.path)))
check('产物记录大小', art.bytes === 5, String(art.bytes))
const evil = await store.saveArtifact('log', '../escape.log', 'x')
check('产物名不能穿越目录', evil.path.startsWith('artifacts/') && !evil.path.includes('/../') && resolve(join(store.dir, evil.path)).startsWith(store.artifactsDir), evil.path)

const result = {
  runId: spec.id,
  status: 'passed',
  phase: 'done',
  startedAt: new Date().toISOString(),
  endedAt: new Date().toISOString(),
  reason: '验证通过',
  metrics: { steps: 3, repairRounds: 0, stalls: 0, promptTokens: 10, completionTokens: 5, wallMs: 1234 },
  acceptance: [{ id: 'A1', text: 'x', met: true, evidenceIds: ['V1'] }],
  evidence: [],
  artifacts: [art],
  checkpoints: [],
}
await store.saveResult(result)
const back = await store.loadResult()
check('结果能读回', back?.status === 'passed' && back.metrics.steps === 3, JSON.stringify(back))

// ---------- listRuns ----------
const older = new RunStore(ws, '20200101-000000-aaaa')
await older.init({ ...spec, id: '20200101-000000-aaaa', createdAt: '2020-01-01T00:00:00.000Z' })
await older.saveResult({ ...result, runId: '20200101-000000-aaaa', status: 'failed', startedAt: '2020-01-01T00:00:00.000Z', reason: 'x' })
const runs = await listRuns(ws)
check('列出多个 run', runs.length === 2, String(runs.length))
check('新 run 排在前面', runs[0].runId === spec.id, JSON.stringify(runs.map((r) => r.runId)))
check('结果状态被带上', runs.find((r) => r.runId === '20200101-000000-aaaa')?.status === 'failed')
check('空工作区返回空数组', (await listRuns(join(ws, 'empty'))).length === 0)

// ---------- 工具函数 ----------
check('newRunId 带时间', /^\d{8}-\d{6}/.test(newRunId(new Date('2026-03-04T05:06:07'))), newRunId(new Date('2026-03-04T05:06:07')))
const long = 'x'.repeat(5000)
check('clipTail 保留尾部', clipTail(long, 100).endsWith('x'.repeat(100)))
check('clipTail 标注省略', clipTail(long, 100).includes('前面省略'))
check('短文本不裁剪', clipTail('abc', 100) === 'abc')
check('runDir 拼接正确', runDir(ws, 'r1') === join(runsDir(ws), 'r1'))

const formatted = formatEvidence([
  {
    commandId: 'V1',
    command: 'npm test',
    level: 'L1',
    verdict: 'fail',
    exitCode: 1,
    durationMs: 12,
    outputTail: 'Error: expected 2 got 3',
    at: new Date().toISOString(),
  },
  {
    commandId: 'V2',
    command: 'npm run build',
    level: 'L2',
    verdict: 'pass',
    exitCode: 0,
    durationMs: 5,
    outputTail: '',
    at: new Date().toISOString(),
  },
])
check('证据文本含失败标记', formatted.includes('[L1] V1：失败') && formatted.includes('Error: expected 2 got 3'), formatted)
check('证据文本含通过标记', formatted.includes('[L2] V2：通过'))
check('空证据有兜底文案', formatEvidence([]).includes('没有验证证据'))

// ---------- CheckpointStore ----------
await writeFile(join(ws, 'a.ts'), 'export const a = 1\n', 'utf8')
await writeFile(join(ws, 'b.txt'), 'hello', 'utf8')
const cpStore = new CheckpointStore(store)
const cp = await cpStore.save({
  phase: 'implement',
  step: 4,
  reason: '阶段完成',
  verified: ['V1'],
  recoverySummary: '做了一半',
  budgetLeft: { steps: 6, repairRounds: 2 },
  changedFiles: ['a.ts', 'b.txt', 'not-exist.ts'],
})
check('检查点写盘', existsSync(join(store.checkpointsDir, cp.id, 'state.json')))
check('只记录存在的文件', cp.files.length === 2, JSON.stringify(cp.files))
check('不存在的文件进 skipped', cp.skipped.some((item) => item.includes('not-exist.ts')), JSON.stringify(cp.skipped))
check('检查点带状态与摘要', cp.phase === 'implement' && cp.recoverySummary === '做了一半')
check('latest 返回最近一个', (await cpStore.latest())?.id === cp.id)
check('list 能列出', (await cpStore.list()).length === 1)

await writeFile(join(ws, 'a.ts'), 'export const a = 999 // 改坏了\n', 'utf8')
await writeFile(join(ws, 'b.txt'), 'broken', 'utf8')
const restored = await cpStore.restore(cp.id)
check('恢复写回文件内容', (await readFile(join(ws, 'a.ts'), 'utf8')).includes('= 1'), await readFile(join(ws, 'a.ts'), 'utf8'))
check('恢复报告文件数', restored.restored.length === 2, JSON.stringify(restored.restored))
check('恢复不存在的检查点返回空', (await cpStore.restore('nope')).restored.length === 0)
check('relOf 是相对路径', cpStore.relOf(cp.id).startsWith('checkpoints/'), cpStore.relOf(cp.id))

// 大文件跳过
const big = join(ws, 'big.bin')
await writeFile(big, Buffer.alloc(3 * 1024 * 1024))
const cp2 = await cpStore.save({
  phase: 'implement',
  step: 5,
  reason: 'x',
  verified: [],
  recoverySummary: '',
  budgetLeft: { steps: 1, repairRounds: 0 },
  changedFiles: ['big.bin'],
})
check('超大文件不塞进检查点', cp2.files.length === 0 && cp2.skipped.some((item) => item.includes('超上限')), JSON.stringify(cp2))

await rm(ws, { recursive: true, force: true })
const failed = checks.filter((c) => !c.ok)
console.log(`\n${checks.length - failed.length}/${checks.length} 通过`)
process.exitCode = failed.length ? 1 : 0
