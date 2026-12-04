// 开发流程显性化：9 阶段定义、阶段映射、CLI --workflow、文档同步、报告导出、团队续跑
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  WORKFLOW_STAGES,
  formatWorkflowGuide,
  formatWorkflowMarkdown,
  stageOfRunPhase,
  stageOfTeamPhase,
  workflowView,
} from '../src/workflow.ts'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const ws = join(root, 'test', 'tmp-workflow')

const checks = []
function check(name, ok, detail = '') {
  checks.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? `\n      ${String(detail).slice(0, 500)}` : ''}`)
}

await rm(ws, { recursive: true, force: true })
await mkdir(ws, { recursive: true })
await writeFile(join(ws, 'check.mjs'), "console.log('workflow-ok')\n")
await writeFile(join(ws, 'package.json'), `${JSON.stringify({ name: 'tmp-workflow', private: true, scripts: { test: 'node check.mjs' } }, null, 2)}\n`)

const stageNames = ['需求理解', '验收条件', '环境检查', '修改前基线', '小步修改', '构建与运行', '自动观察', '独立验证', '检查点或回滚']

// 1. 定义本身
check('9 个阶段', WORKFLOW_STAGES.length === 9, String(WORKFLOW_STAGES.length))
check('阶段顺序和设计稿 1.1 一致', WORKFLOW_STAGES.map((stage) => stage.name).join('→') === stageNames.join('→'), WORKFLOW_STAGES.map((stage) => stage.name).join('→'))
check('阶段 id 唯一', new Set(WORKFLOW_STAGES.map((stage) => stage.id)).size === 9)
check(
  '每个阶段都有进入/退出/证据/实现/失败处理',
  WORKFLOW_STAGES.every(
    (stage) => stage.entry && stage.exit && stage.evidence.length > 0 && stage.implementation.length > 0 && stage.retry && stage.docRef && stage.docQuote,
  ),
)

// 2. 阶段映射
check('Run prepare → 需求理解', stageOfRunPhase('prepare') === 'intent')
check('Run baseline → 修改前基线', stageOfRunPhase('baseline') === 'baseline')
check('Run implement → 小步修改', stageOfRunPhase('implement') === 'edit')
check('Run verify → 构建与运行', stageOfRunPhase('verify') === 'build')
check('Run checkpoint → 检查点', stageOfRunPhase('checkpoint') === 'checkpoint')
check('团队规划 → 需求理解', stageOfTeamPhase('规划 agent 拆任务') === 'intent')
check('团队执行 → 小步修改', stageOfTeamPhase('第 1 轮：执行子任务 1/1') === 'edit')
check('团队验收 → 独立验证', stageOfTeamPhase('第 1 轮：验收 agent 复核（干净副本）') === 'verify')
check('团队 done → 检查点', stageOfTeamPhase('done') === 'checkpoint')

// 3. 进度视图
const empty = workflowView({})
check('没跑过时全部 pending', empty.source === null && empty.stages.every((stage) => stage.status === 'pending'))
const mid = workflowView({ run: { phase: 'implement', status: 'running' } })
check('执行中：前面 done、当前 current', mid.source === 'run' && mid.current === 'edit' && mid.stages[3].status === 'done' && mid.stages[4].status === 'current' && mid.stages[8].status === 'pending')
const passed = workflowView({ team: { phase: 'done', status: 'passed' } })
check('团队通过后全部 done', passed.stages.every((stage) => stage.status === 'done') && passed.current === null)
const failed = workflowView({ team: { phase: '验收', status: 'failed' } })
check('失败时不再标 current', failed.current === null && failed.stages[7].status === 'current')

// 4. 文档生成与同步
const guide = formatWorkflowGuide()
check('终端说明包含 9 个阶段名', stageNames.every((name) => guide.includes(name)))
check('终端说明包含 9 个阶段', guide.includes('9 个阶段'))
const markdown = formatWorkflowMarkdown()
check('Markdown 包含阶段表格', markdown.includes('| # | 阶段 | 文档出处 |') && stageNames.every((name) => markdown.includes(name)))
check('Markdown 包含状态机约束', markdown.includes('状态机约束（设计稿 5.1）'))
const docPath = join(root, 'docs', 'workflow.md')
check('docs/workflow.md 已存在', existsSync(docPath))
const docText = existsSync(docPath) ? await readFile(docPath, 'utf8') : ''
check('docs/workflow.md 和代码同步', docText === markdown, '跑 npm run workflow:doc 重新生成')
const checkResult = spawnSync(process.execPath, [join(root, 'scripts', 'gen-workflow-doc.mjs'), '--check'], { encoding: 'utf8' })
check('生成脚本 --check 通过', checkResult.status === 0, checkResult.stderr || checkResult.stdout)

// 5. CLI --workflow
const cli = spawnSync(process.execPath, [join(root, 'src', 'main.ts'), '--workflow'], { encoding: 'utf8', cwd: ws })
check('CLI --workflow 退出 0', cli.status === 0, cli.stderr)
check('CLI --workflow 输出阶段名', stageNames.every((name) => cli.stdout.includes(name)), cli.stdout.slice(0, 300))
check('CLI --workflow 输出证据/实现', cli.stdout.includes('证据：') && cli.stdout.includes('实现：'))

// 6. 团队跑一次（mock），产出 spec.json / report.md
const teamRun = spawnSync(process.execPath, [join(root, 'src', 'main.ts'), '--team', '看一下项目结构', '--mock', '--yes', '--cwd', ws], {
  encoding: 'utf8',
  cwd: ws,
})
check('mock 团队任务退出 0', teamRun.status === 0, teamRun.stderr || teamRun.stdout.slice(-400))
const teamDir = join(ws, '.mini-harness', 'team')
const stamps = existsSync(teamDir) ? (await readdir(teamDir)).sort() : []
check('团队报告目录已生成', stamps.length === 1, JSON.stringify(stamps))
const stamp = stamps[0]
const specJson = stamp ? JSON.parse(await readFile(join(teamDir, stamp, 'spec.json'), 'utf8')) : null
check('团队目录写了 spec.json', Boolean(specJson) && Boolean(specJson.task) && Array.isArray(specJson.verify))
check('report.md 已生成', stamp ? existsSync(join(teamDir, stamp, 'report.md')) : false)

// 7. CLI 导出团队报告 / Run 报告
const teamExport = spawnSync(process.execPath, [join(root, 'src', 'main.ts'), '--team-export', 'latest', '--cwd', ws], { encoding: 'utf8', cwd: ws })
const exportedTeam = join(ws, `mini-harness-team-${stamp}.md`)
check('--team-export 退出 0', teamExport.status === 0, teamExport.stderr)
check('--team-export 写出 Markdown', existsSync(exportedTeam))
check('导出的团队 Markdown 有任务板', existsSync(exportedTeam) && (await readFile(exportedTeam, 'utf8')).includes('任务板'))

const runExport = spawnSync(process.execPath, [join(root, 'src', 'main.ts'), '--run-export', 'last', '--cwd', ws], { encoding: 'utf8', cwd: ws })
check('--run-export 退出 0', runExport.status === 0, runExport.stderr)
const runFiles = (await readdir(ws)).filter((name) => name.startsWith('mini-harness-run-'))
check('--run-export 写出 Markdown', runFiles.length === 1, JSON.stringify(runFiles))

// 8. CLI 续跑
const resumeRun = spawnSync(process.execPath, [join(root, 'src', 'main.ts'), '--team', '续跑', '--team-resume', 'latest', '--mock', '--yes', '--cwd', ws], {
  encoding: 'utf8',
  cwd: ws,
})
check('--team-resume 退出 0', resumeRun.status === 0, resumeRun.stderr || resumeRun.stdout.slice(-400))
check('续跑后有两份团队报告', existsSync(teamDir) && (await readdir(teamDir)).length === 2, JSON.stringify(existsSync(teamDir) ? await readdir(teamDir) : []))

await rm(ws, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => undefined)

const failedChecks = checks.filter((item) => !item.ok)
console.log(`\n${checks.length - failedChecks.length}/${checks.length} 通过`)
process.exitCode = failedChecks.length ? 1 : 0
