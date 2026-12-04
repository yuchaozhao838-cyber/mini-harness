// 并行编排（多 Run）：有界并发、隔离工作区、失败隔离、聚合报告。
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseRunSpec } from '../src/run.ts'
import { defaultRules } from '../src/permissions.ts'
import {
  formatParallelReport,
  isolateWorkspace,
  loadParallelSpecs,
  runParallel,
  runPool,
} from '../src/parallel.ts'

const checks = []
function check(name, ok, detail = '') {
  checks.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? `\n      ${String(detail).slice(0, 500)}` : ''}`)
}

const root = await mkdtemp(join(tmpdir(), 'mh-parallel-'))
const base = join(root, 'base')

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

const defaults = (workspace) => ({
  workspace,
  provider: 'mock',
  model: 'mock',
  mode: 'yolo',
  sandbox: 'standard',
  temperature: 0,
})

function makeSpec(id, verify, workspace, extra = {}) {
  const parsed = parseRunSpec(
    { id, task: `任务 ${id}`, verify, budget: { maxSteps: 6, maxRepairRounds: 0, maxStalls: 9, maxWallMs: 0 }, ...extra },
    defaults(workspace),
  )
  if (!parsed.ok) throw new Error(parsed.error)
  return parsed.spec
}

/** 按脚本返回 tool_call / 文本的假模型。 */
function scriptedChat(steps) {
  let index = 0
  return async () => {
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
}

const writeCall = (path, content) => ({ tool: 'write_file', args: { path, content } })

// ============ 1. 有界并发 ============
{
  let active = 0
  let maxActive = 0
  const order = []
  const results = await runPool(
    [1, 2, 3, 4, 5],
    async (item) => {
      active += 1
      maxActive = Math.max(maxActive, active)
      await new Promise((done) => setTimeout(done, 40))
      active -= 1
      order.push(item)
      return item * 2
    },
    2,
  )
  check('结果按输入顺序返回', results.join(',') === '2,4,6,8,10', JSON.stringify(results))
  check('并发数不超过上限', maxActive <= 2 && maxActive >= 2, String(maxActive))
  check('每个任务都跑到', order.length === 5)

  const empty = await runPool([], async () => 1, 3)
  check('空列表直接返回', Array.isArray(empty) && empty.length === 0)
  const serial = await runPool([1, 2], async (item) => item, 0)
  check('并发 0 兜底成串行', serial.join(',') === '1,2')
}

// ============ 2. 隔离工作区 ============
{
  await mkdir(join(base, 'src'), { recursive: true })
  await mkdir(join(base, 'node_modules', 'pkg'), { recursive: true })
  await mkdir(join(base, '.mini-harness', 'runs'), { recursive: true })
  await writeFile(join(base, 'src', 'a.mjs'), 'export const a = 1\n', 'utf8')
  await writeFile(join(base, 'package.json'), '{}\n', 'utf8')
  await writeFile(join(base, 'node_modules', 'pkg', 'i.js'), 'x', 'utf8')
  await writeFile(join(base, '.mini-harness', 'runs', 'x.json'), '{}', 'utf8')

  const isolated = await isolateWorkspace(base, 'run-1', join(root, 'iso'))
  check('隔离目录在指定位置', isolated === join(root, 'iso', 'run-1'))
  check('隔离目录复制了源文件', existsSync(join(isolated, 'src', 'a.mjs')))
  check('隔离目录跳过 node_modules', !existsSync(join(isolated, 'node_modules')))
  check('隔离目录跳过 .mini-harness', !existsSync(join(isolated, '.mini-harness')))
  await writeFile(join(isolated, 'src', 'a.mjs'), 'export const a = 2\n', 'utf8')
  check('改隔离目录不影响原工作区', (await readFile(join(base, 'src', 'a.mjs'), 'utf8')).includes('= 1'))
}

// ============ 3. 加载多个 RunSpec ============
{
  const specsDir = join(root, 'specs')
  await mkdir(specsDir, { recursive: true })
  await writeFile(join(specsDir, 'a.json'), JSON.stringify({ id: 'a', task: '任务 A', verify: [{ id: 'V1', command: 'node -e "0"', level: 'L1' }] }), 'utf8')
  await writeFile(join(specsDir, 'b.json'), JSON.stringify({ spec: { id: 'b', task: '任务 B', verify: [{ id: 'V1', command: 'node -e "0"', level: 'L1' }] } }), 'utf8')
  await writeFile(join(specsDir, 'bad.json'), '{ 坏 json', 'utf8')
  let error = null
  try {
    await loadParallelSpecs(specsDir, defaults(base))
  } catch (caught) {
    error = caught
  }
  check('坏 JSON 会抛错（不静默跳过）', error !== null, String(error))
}

// ============ 4. 并行跑多个 Run（隔离 + 聚合） ============
{
  const verify = [{ id: 'V1', command: 'node check.mjs', level: 'L1' }]
  await writeFile(join(base, 'check.mjs'), "import { readFileSync } from 'node:fs'\nconst text = readFileSync('out.txt', 'utf8')\nif (!text.includes('ok')) process.exit(1)\nconsole.log('ok')\n", 'utf8')
  const specs = [
    makeSpec('p1', verify, base),
    makeSpec('p2', verify, base),
    makeSpec('p3', verify, base),
  ]
  const chats = new Map([
    ['p1', scriptedChat([writeCall('out.txt', 'ok 1'), { text: '好了' }])],
    ['p2', scriptedChat([writeCall('out.txt', 'ok 2'), { text: '好了' }])],
    ['p3', scriptedChat([writeCall('out.txt', 'ok 3'), { text: '好了' }])],
  ])
  const report = await runParallel(specs, {
    config: makeConfig(base),
    concurrency: 3,
    chatFor: (spec) => chats.get(spec.id),
  })
  check('三个 Run 全部通过', report.summary.passed === 3 && report.summary.total === 3, JSON.stringify(report.summary))
  check('默认开隔离（工作区有重叠）', report.isolate === true)
  check('每个 Run 工作区不同', new Set(report.runs.map((run) => run.workspace)).size === 3, JSON.stringify(report.runs.map((run) => run.workspace)))
  check('原工作区没被写脏', !existsSync(join(base, 'out.txt')))
  check('报告有加速比', report.summary.speedup > 0)
  check('报告文件落盘', existsSync(join(base, '.mini-harness', 'parallel')))

  const text = formatParallelReport(report)
  check('报告有表格与并发信息', text.includes('| Run | 状态 |') && text.includes('并发：3'), text.slice(0, 300))
  check('报告有结果统计', text.includes('通过 3/3'), text.slice(0, 300))
}

// ============ 5. 失败隔离：一个失败不影响其它 ============
{
  const ws = join(root, 'mixed')
  await mkdir(ws, { recursive: true })
  await writeFile(join(ws, 'check.mjs'), "if (process.env.NEVER) process.exit(1)\nconsole.log('ok')\n", 'utf8')
  const okVerify = [{ id: 'V1', command: 'node check.mjs', level: 'L1' }]
  const badVerify = [{ id: 'V1', command: 'node -e "process.exit(2)"', level: 'L1' }]
  const specs = [
    makeSpec('m1', okVerify, ws),
    makeSpec('m2', badVerify, ws),
    makeSpec('m3', okVerify, ws),
  ]
  const chats = new Map([
    ['m1', scriptedChat([{ text: '不用改' }])],
    ['m2', scriptedChat([{ text: '改不动' }])],
    ['m3', scriptedChat([{ text: '不用改' }])],
  ])
  const report = await runParallel(specs, {
    config: makeConfig(ws),
    concurrency: 2,
    chatFor: (spec) => chats.get(spec.id),
  })
  check('失败隔离：两个通过一个失败', report.summary.passed === 2 && report.summary.failed === 1, JSON.stringify(report.summary))
  const failed = report.runs.find((run) => run.runId === 'm2')
  check('失败 Run 记录了原因与证据', failed.status === 'failed' && failed.evidence.fail >= 1, JSON.stringify(failed))
  check('失败不影响其它 Run 的步数统计', report.runs.filter((run) => run.runId !== 'm2').every((run) => run.steps >= 1))
}

// ============ 6. 抛错隔离：一个 Run 崩了不影响整批 ============
{
  const ws = join(root, 'crash')
  await mkdir(ws, { recursive: true })
  await writeFile(join(ws, 'check.mjs'), "console.log('ok')\n", 'utf8')
  const specs = [makeSpec('c1', [{ id: 'V1', command: 'node check.mjs', level: 'L1' }], ws), makeSpec('c2', [{ id: 'V1', command: 'node check.mjs', level: 'L1' }], ws)]
  const chats = new Map([
    ['c1', scriptedChat([{ text: '不用改' }])],
    [
      'c2',
      async () => {
        throw new Error('模型服务挂了')
      },
    ],
  ])
  const report = await runParallel(specs, {
    config: makeConfig(ws),
    concurrency: 2,
    chatFor: (spec) => chats.get(spec.id),
  })
  check('抛错的 Run 标成 error 或 failed', report.runs.find((run) => run.runId === 'c2').status !== 'passed', JSON.stringify(report.runs.map((run) => `${run.runId}:${run.status}`)))
  check('整批仍然跑完', report.summary.total === 2 && report.runs.length === 2)
}

await rm(root, { recursive: true, force: true })
const failed = checks.filter((item) => !item.ok)
console.log(`\n${checks.length - failed.length}/${checks.length} 通过`)
process.exitCode = failed.length ? 1 : 0
