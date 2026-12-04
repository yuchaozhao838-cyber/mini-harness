// Web 团队面板：团队 API（启动/状态/历史/报告）、面板静态资源、越界防护
import { existsSync } from 'node:fs'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defaultRules } from '../src/permissions.ts'
import { startWeb } from '../src/web.ts'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const ws = join(root, 'test', 'tmp-web-team')

const checks = []
function check(name, ok, detail = '') {
  checks.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? `\n      ${String(detail).slice(0, 500)}` : ''}`)
}

await rm(ws, { recursive: true, force: true })
await mkdir(ws, { recursive: true })
await writeFile(join(ws, 'check.mjs'), "console.log('web-team-ok')\n")

const cfg = {
  provider: 'deepseek',
  apiKey: 'unused',
  url: 'http://127.0.0.1:9/v1/chat/completions',
  model: 'scripted',
  system: '你是一个执行任务的助手。',
  maxSteps: 6,
  tools: true,
  allowShell: false,
  yes: true,
  permissionMode: 'yolo',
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

// 同一个 chat 注入按角色分支：规划要 JSON 计划、验收要 JSON 结论、执行者只回文本
let plannerCalls = 0
let verifierCalls = 0
const chat = async (options) => {
  const system = options.config?.system ?? ''
  if (system.includes('规划 agent')) {
    plannerCalls += 1
    return {
      content: JSON.stringify({
        summary: '两个文件分开写',
        subtasks: [
          { id: '1', title: '写 a', task: '写 a.txt', verify: [] },
          { id: '2', title: '写 b', task: '写 b.txt', verify: [] },
        ],
        acceptance: ['a.txt 和 b.txt 都存在'],
      }),
      toolCalls: [],
      finishReason: 'stop',
    }
  }
  if (system.includes('独立验收')) {
    verifierCalls += 1
    return { content: '{"pass":true,"reasons":["对题"],"risks":[]}', toolCalls: [], finishReason: 'stop' }
  }
  return { content: '完成', toolCalls: [], finishReason: 'stop' }
}

const settingsPath = join(ws, 'settings.json')
const handle = await startWeb({ config: cfg, port: 0, chat, settingsPath })
const base = handle.url

async function get(path) {
  const response = await fetch(`${base}${path}`)
  return { status: response.status, text: await response.text(), headers: response.headers }
}
async function post(path, body) {
  const response = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  })
  const data = await response.json().catch(() => ({}))
  return { status: response.status, data }
}
async function getJson(path) {
  const result = await get(path)
  return { status: result.status, data: JSON.parse(result.text) }
}
async function waitTeam(timeoutMs = 90_000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    const { data } = await getJson('/api/team')
    if (data.team && data.team.status !== 'running') return data
    await new Promise((done) => setTimeout(done, 200))
  }
  throw new Error('等团队任务超时')
}

async function currentTeam() {
  const state = await getJson('/api/team')
  return state.data.team
}

async function waitIdle(timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const state = await getJson('/api/team')
    if (!state.data.busy) return true
    await new Promise((done) => setTimeout(done, 150))
  }
  return false
}

async function waitFor(predicate, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate(await currentTeam())) return true
    await new Promise((done) => setTimeout(done, 200))
  }
  return false
}

try {
  // 1. 初始状态
  const initial = await getJson('/api/team')
  check('初始团队状态为空', initial.status === 200 && initial.data.team === null && Array.isArray(initial.data.reports), JSON.stringify(initial.data))
  check('初始历史为空', initial.data.reports.length === 0)
  const emptyCompact = await post('/api/compact', {})
  check('没有历史时压缩返回 400 而不是 500', emptyCompact.status === 400 && Boolean(emptyCompact.data.error), `${emptyCompact.status} ${JSON.stringify(emptyCompact.data)}`)

  // 2. 开发流程接口
  const workflow0 = await getJson('/api/workflow')
  check('流程接口返回 9 个阶段', workflow0.status === 200 && workflow0.data.stages.length === 9, JSON.stringify(workflow0.data?.stages?.length))
  check('没跑任务时流程全是未开始', workflow0.data.view.source === null && workflow0.data.view.stages.every((stage) => stage.status === 'pending'))
  check('流程阶段带文档出处与证据', workflow0.data.stages.every((stage) => stage.docRef && stage.evidence.length > 0))

  // 3. 启动单任务团队
  const first = await post('/api/team/start', { task: '看一下项目结构', verify: [{ id: 'V1', command: 'node check.mjs', level: 'L1' }] })
  check('启动团队任务返回 200', first.status === 200 && Boolean(first.data.teamId), JSON.stringify(first.data))
  const afterFirst = await waitTeam()
  check('单任务团队通过', afterFirst.team?.status === 'passed', JSON.stringify(afterFirst.team))
  check('任务板记录 1 个子任务', afterFirst.team?.board?.length === 1 && afterFirst.team.board[0].status === 'passed', JSON.stringify(afterFirst.team?.board))
  const workflow1 = await getJson('/api/workflow')
  check('团队通过后流程全部完成', workflow1.data.view.source === 'team' && workflow1.data.view.stages.every((stage) => stage.status === 'done'))

  // 4. 历史 + 报告详情 + Markdown 导出
  const listed = await getJson('/api/team')
  check('历史里能看到报告', listed.data.reports.length >= 1, JSON.stringify(listed.data.reports?.length))
  const reportId = listed.data.reports[0].id
  check('团队状态 id 就是报告目录名', afterFirst.team?.id === reportId && String(reportId).startsWith('team-'), `${afterFirst.team?.id} / ${reportId}`)
  const detail = await getJson(`/api/team/report?id=${encodeURIComponent(reportId)}`)
  check('报告详情能读到', detail.status === 200 && detail.data.status === 'passed' && Array.isArray(detail.data.rounds), JSON.stringify(detail.data?.status))
  check('报告里有任务板与轮次', Array.isArray(detail.data.board) && detail.data.board.length === 1 && detail.data.rounds.length === 1)
  const badId = await getJson('/api/team/report?id=..%2F..%2Fetc')
  check('报告 id 越界被拒', badId.status === 400, String(badId.status))
  const missing = await getJson('/api/team/report?id=nope')
  check('不存在的报告返回 404', missing.status === 404, String(missing.status))
  const teamMd = await get(`/api/team/report.md?id=${encodeURIComponent(reportId)}`)
  check('团队报告 Markdown 可下载', teamMd.status === 200 && String(teamMd.headers.get('content-type')).includes('text/markdown'), teamMd.headers.get('content-type') ?? '')
  check('团队 Markdown 带任务板', teamMd.text.includes('任务板') && teamMd.text.includes('报告'))
  check('Markdown 带附件文件名', String(teamMd.headers.get('content-disposition')).includes(`mini-harness-team-${reportId}.md`), String(teamMd.headers.get('content-disposition')))
  const teamMdMissing = await get('/api/team/report.md?id=nope')
  check('没有 report.md 时返回 404', teamMdMissing.status === 404, String(teamMdMissing.status))
  const firstRunId = detail.data.board?.[0]?.runId ?? listed.data.reports[0]?.board?.[0]?.runId
  const runMd = await get(`/api/run/report.md?runId=${encodeURIComponent(firstRunId ?? '')}`)
  check('Run 报告 Markdown 可下载', runMd.status === 200 && runMd.text.includes('Run') && String(runMd.headers.get('content-type')).includes('text/markdown'), `${runMd.status} ${runMd.text.slice(0, 80)}`)
  const badRunMd = await get('/api/run/report.md?runId=..%2Fevil')
  check('Run 报告 runId 越界被拒', badRunMd.status === 400, String(badRunMd.status))

  // 5. 带规划的团队
  const planned = await post('/api/team/start', {
    task: '分别写 a.txt 和 b.txt',
    verify: [{ id: 'V1', command: 'node check.mjs', level: 'L1' }],
    plan: true,
    rounds: 1,
  })
  check('带规划启动返回 200', planned.status === 200 && Boolean(planned.data.teamId), JSON.stringify(planned.data))
  const afterPlan = await waitTeam()
  check('带规划团队通过', afterPlan.team?.status === 'passed', JSON.stringify(afterPlan.team))
  check('规划出 2 个子任务', afterPlan.team?.subtasks === 2 && afterPlan.team.board.length === 2, JSON.stringify(afterPlan.team?.board))
  check('规划 agent 被调用', plannerCalls >= 1, String(plannerCalls))
  check('验收 agent 被调用', verifierCalls >= 1, String(verifierCalls))
  const planReportId = afterPlan.team?.id
  const plannedList = await getJson('/api/team')
  const plannedReport = plannedList.data.reports.find((item) => item.id !== reportId)
  check('规划报告已落盘', Boolean(plannedReport) && plannedReport.plan?.source === 'planner', JSON.stringify(plannedReport?.plan))
  void planReportId

  // 6. 续跑：基于上次报告再跑一轮（mock 下会直接通过）
  const resume = await post('/api/team/resume', { id: reportId })
  check('续跑接口返回 200', resume.status === 200 && Boolean(resume.data.teamId), JSON.stringify(resume.data))
  const afterResume = await waitTeam()
  check('续跑任务通过', afterResume.team?.status === 'passed', JSON.stringify(afterResume.team))
  check('续跑生成了新报告', afterResume.reports.length >= 3, String(afterResume.reports.length))
  const badResume = await post('/api/team/resume', { id: '..%2Fevil' })
  check('续跑 id 越界被拒', badResume.status === 400, String(badResume.status))
  const missingResume = await post('/api/team/resume', { id: 'nope' })
  check('续跑不存在的报告返回 404', missingResume.status === 404, String(missingResume.status))

  // 中止中的任务：报告目录里已有 spec.json，中止后可以续跑
  const slow = await post('/api/team/start', {
    task: '慢任务',
    verify: [{ id: 'V1', command: 'node -e "setTimeout(()=>process.exit(0),4000)"', level: 'L1' }],
    rounds: 1,
  })
  check('慢任务启动成功', slow.status === 200 && Boolean(slow.data.teamId), JSON.stringify(slow.data))
  await new Promise((done) => setTimeout(done, 700))
  const abortRunning = await post('/api/team/abort', {})
  check('运行中中止返回 ok', abortRunning.status === 200 && abortRunning.data.ok === true, JSON.stringify(abortRunning.data))
  const stopped = await waitTeam()
  check('中止后状态是 aborted/failed', ['aborted', 'failed'].includes(stopped.team?.status), JSON.stringify(stopped.team?.status))
  const slowDir = join(ws, '.mini-harness', 'team', String(stopped.team?.id))
  check('中止的任务也留下了 spec.json', existsSync(join(slowDir, 'spec.json')), slowDir)
  await waitIdle()
  const resumeAborted = await post('/api/team/resume', { id: stopped.team?.id })
  check('中止的任务可以续跑', resumeAborted.status === 200 && Boolean(resumeAborted.data.teamId), JSON.stringify(resumeAborted.data))
  await waitFor(() => currentTeam()?.id === resumeAborted.data.teamId && currentTeam()?.status === 'running')
  const afterResumeAborted = await waitTeam()
  check('中止后续跑能给出结论', ['passed', 'failed'].includes(afterResumeAborted.team?.status), JSON.stringify(afterResumeAborted.team?.status))

  // 7. 参数校验
  const noTask = await post('/api/team/start', { verify: [{ id: 'V1', command: 'node check.mjs', level: 'L1' }] })
  check('缺 task 返回 400', noTask.status === 400 && Boolean(noTask.data.error), JSON.stringify(noTask.data))
  const noVerify = await post('/api/team/start', { task: '写点什么' })
  check('目录没有验收命令时返回 400', noVerify.status === 400 && String(noVerify.data.error).includes('验收命令'), JSON.stringify(noVerify.data))

  // 8. 中止（空闲时是幂等的）
  const abort = await post('/api/team/abort', {})
  check('空闲时中止返回 ok', abort.status === 200 && abort.data.ok === true, JSON.stringify(abort.data))

  // 9. 静态资源里真的有团队/流程面板
  const html = await get('/')
  check('页面有团队 tab', html.text.includes('data-tab="team"') && html.text.includes('tabTeam'), '')
  check('页面有流程 tab', html.text.includes('data-tab="workflow"') && html.text.includes('tabWorkflow'), '')
  check('页面有导出/续跑按钮', html.text.includes('teamExportBtn') && html.text.includes('teamResumeBtn') && html.text.includes('runExportBtn'), '')
  const js = await get('/app.js')
  check('前端有团队渲染逻辑', js.text.includes('renderTeam') && js.text.includes('/api/team/start'), '')
  check('前端有流程与导出逻辑', js.text.includes('renderWorkflow') && js.text.includes('/api/team/report.md') && js.text.includes('/api/team/resume'), '')
  const css = await get('/style.css')
  check('样式里有团队表格', css.text.includes('.team-table'), '')
  check('样式里有流程进度条', css.text.includes('.pipeline') && css.text.includes('.wf-card'), '')
} finally {
  await handle.close()
  await rm(ws, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => undefined)
}

const failed = checks.filter((item) => !item.ok)
console.log(`\n${checks.length - failed.length}/${checks.length} 通过`)
process.exitCode = failed.length ? 1 : 0
