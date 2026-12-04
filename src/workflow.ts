// 开发流程显性化：把设计稿 1.1 的核心闭环拆成 9 个阶段，每个阶段都有
// 文档出处、进入/退出条件、证据、实现位置和失败处理。CLI `--workflow`、
// Web「流程」tab、docs/workflow.md 都从这份定义生成，避免三处各写一套。
import { RUN_PHASES, type RunPhase } from './run.ts'

export interface WorkflowStage {
  /** 稳定 id，前后端和测试都用它 */
  id: string
  /** 阶段名（中文，和设计稿 1.1 一致） */
  name: string
  /** 设计稿里的出处 */
  docRef: string
  /** 设计稿原话（尽量短） */
  docQuote: string
  /** 进入条件 */
  entry: string
  /** 退出条件 */
  exit: string
  /** 必须留下的证据 */
  evidence: string[]
  /** 产品里的实现位置 */
  implementation: string[]
  /** 失败/不通过时怎么办 */
  retry: string
}

/** 设计稿 1.1：需求理解 → 验收条件 → 环境检查 → 修改前基线 → 小步修改 →
 *  构建与运行 → 自动观察 → 独立验证 → 检查点或回滚。 */
export const WORKFLOW_STAGES: WorkflowStage[] = [
  {
    id: 'intent',
    name: '需求理解',
    docRef: '1.1 核心闭环 / 4.3 统一数据流',
    docQuote: '需求理解 → 验收条件 → …；本地控制面提交 RunSpec：任务、仓库或模板、模型配置、权限与预算。',
    entry: '用户给出任务（CLI 参数、Web 任务框或 spec.json）',
    exit: '任务文本非空，能落成 RunSpec（工作区、模型、权限、预算确定）',
    evidence: ['RunSpec（.mini-harness/runs/<id>/spec.json 或 .mini-harness/team/<stamp>/spec.json）'],
    implementation: [
      'src/run.ts parseRunSpec()：任务 → RunSpec 校验',
      'CLI：--team "<任务>" / --run spec.json',
      'Web：团队 / 运行 tab 的任务框',
    ],
    retry: '任务为空或 spec 不合法 → 直接报错，不进入执行',
  },
  {
    id: 'acceptance',
    name: '验收条件',
    docRef: '5.3 分层验证与独立验收 / 6.2 存量仓库的变更保护',
    docQuote: '执行者与验证者分离；验证结果必须包含命令、退出码、必要日志、测试报告或截图等证据。',
    entry: 'RunSpec 已确定',
    exit: '至少 1 条可执行验收命令（L0-L4 分层），且不依赖隐藏用例',
    evidence: ['RunSpec.verify 命令清单', '模板自带的验收命令'],
    implementation: [
      'src/runloop.ts suggestVerifyCommands()：从 package.json / 测试目录自动探测',
      'src/template.ts templateVerify()：新应用模板自带验收命令',
      'Web / CLI：verify 里可以显式写 L0-L4 命令',
    ],
    retry: '探测不到验收命令 → 明确报错，要求手写 verify，不允许“无验收”开跑',
  },
  {
    id: 'env',
    name: '环境检查',
    docRef: '5.5 沙箱安全与执行性能',
    docQuote: '每个任务独立隔离，默认无宿主机权限；网络、密钥和外部副作用按任务最小授权。',
    entry: '验收条件已确定',
    exit: '沙箱后端可用（local / remote / docker），权限模式确定',
    evidence: ['artifacts/sandbox-audit.json（后端、限制、策略）'],
    implementation: [
      'src/sandbox-provider.ts createSandbox()：local / remote / docker 三种后端',
      '--sandbox-backend / --sandbox-url / --sandbox-image',
      '--sandbox-check：Docker CLI、daemon、镜像自检',
      '权限模式：ask / yolo / read-only 等（src/permissions.ts）',
    ],
    retry: '沙箱起不来或 docker 不可用 → 报错退出，不降级成“无隔离”静默执行',
  },
  {
    id: 'baseline',
    name: '修改前基线',
    docRef: '5.3 分层验证与独立验收 / 1.2 可恢复状态机',
    docQuote: '区分已有失败、本次引入的回归、环境故障和 flaky test，避免错误归因。',
    entry: '沙箱和验收命令就绪',
    exit: '每条验收命令都记录了基线退出码（允许基线就失败，但要标记出来）',
    evidence: ['artifacts/baseline.json', 'evidence[].baseline'],
    implementation: [
      'src/baseline.ts：修改前先跑一遍验收命令',
      'src/runloop.ts：把 baseline 结论写进每条证据',
    ],
    retry: '基线失败 → 标成 failed-before，最终报告里单独说明，不算本次回归',
  },
  {
    id: 'edit',
    name: '小步修改',
    docRef: '5.1 确定性状态机与无进展治理 / 5.2 上下文编译器',
    docQuote: '每个阶段都应定义允许的工具、进入与退出条件、最大尝试次数、必须保存的证据、审批要求和预算。',
    entry: '基线记录完成',
    exit: '模型停止调用工具，或步数/预算用尽',
    evidence: ['events.jsonl（每一步工具调用）', 'artifacts/changes.json', '写前快照（可 /undo）'],
    implementation: [
      'src/agent.ts：工具循环（读、写、跑命令、待办）',
      'src/permissions.ts：写操作按模式确认/拒绝',
      'src/progress.ts：无进展检测（同错误反复、同文件反复改）',
      '预算：maxSteps / 上下文压缩',
    ],
    retry: '无进展 → 先缩小问题、补观察、换策略；再不行回检查点（--resume）',
  },
  {
    id: 'build',
    name: '构建与运行',
    docRef: '1.1 核心闭环 / 5.3 分层验证',
    docQuote: '构建与运行 → 自动观察；验证结果必须包含命令、退出码、必要日志。',
    entry: '执行 agent 结束一轮',
    exit: '所有验收命令都跑过，退出码和日志已记录',
    evidence: ['evidence[]：命令、退出码、耗时、输出片段'],
    implementation: [
      'src/verify.ts：按 L0-L4 跑验收命令（语法/单测/构建/浏览器/人工）',
      'src/runloop.ts：把结果写进 RunResult.evidence',
    ],
    retry: '命令失败 → 进入修复轮（repair），带失败输出重试',
  },
  {
    id: 'observe',
    name: '自动观察',
    docRef: '1.2 运行时可观测 / 6.1 新应用的浏览器闭环',
    docQuote: '统一采集构建、测试、浏览器、网络、日志和后台进程状态。',
    entry: '构建与运行完成',
    exit: '失败输出、诊断、浏览器观察都进了上下文',
    evidence: ['浏览器截图 / observation', '诊断结果', 'stderr 片段'],
    implementation: [
      'src/browser.ts：页面结构、控制台错误、失败请求、截图',
      'src/diagnostics.ts：语言服务/类型诊断',
      '--browser-check：单独跑一次浏览器检查',
    ],
    retry: '观察不到（浏览器起不来等）→ 记录为 skip，不伪造通过',
  },
  {
    id: 'verify',
    name: '独立验证',
    docRef: '5.3 分层验证与独立验收 / 7.3 防止评测失真',
    docQuote: '执行 Agent 与隐藏验收测试隔离，最终使用独立验证器和干净工作区复核。',
    entry: '本轮执行结束',
    exit: '硬门禁全过 且 验收 agent 给出通过结论',
    evidence: ['干净副本上的 verifyOnly 结果', 'report.json（每轮判定与理由）'],
    implementation: [
      'src/runloop.ts verifyOnly()：在干净副本上重跑验收（硬门禁，不可被模型推翻）',
      'src/team.ts：验收 agent 只读、独立上下文、独立模型可选（--verifier-model）',
      'verdict = 硬门禁 AND 模型复核',
    ],
    retry: '驳回 → 把理由作为反馈进入下一轮重做（最多 --team-rounds 轮）',
  },
  {
    id: 'checkpoint',
    name: '检查点或回滚',
    docRef: '5.4 检查点、恢复与回滚',
    docQuote: '检查点应同时绑定工作区快照、任务状态、已通过验证、环境版本和后续恢复摘要。',
    entry: '独立验证给出结论',
    exit: '通过 → 保存检查点并出报告；不通过 → 回滚或带着反馈重做',
    evidence: ['checkpoints/（快照 + 恢复摘要）', 'artifacts/changes.patch', 'report.md / report.json'],
    implementation: [
      'src/checkpoint.ts：快照、恢复、断点续跑',
      '/undo 回滚某回合改动，/resume 从检查点继续',
      '--team-resume <stamp> / Web「续跑」：基于上次报告继续',
      '导出：report.md（团队与 Run 都有）',
    ],
    retry: '失败且轮次用尽 → 报告里写清失败原因和已尝试路径，交给人工',
  },
]

/** Run 内核阶段 → 流程阶段。 */
const RUN_PHASE_STAGE: Record<RunPhase, string> = {
  prepare: 'intent',
  baseline: 'baseline',
  implement: 'edit',
  verify: 'build',
  repair: 'edit',
  checkpoint: 'checkpoint',
  done: 'checkpoint',
}

/** 团队阶段（中文描述）→ 流程阶段。 */
export function stageOfTeamPhase(phase: string | undefined | null): string {
  const text = String(phase ?? '')
  if (!text) return 'intent'
  if (text.includes('规划')) return 'intent'
  if (text.includes('准备') || text.includes('prepare')) return 'acceptance'
  if (text.includes('执行') || text.includes('重做')) return 'edit'
  if (text.includes('验收') || text.includes('复核')) return 'verify'
  if (text.includes('done') || text.includes('通过') || text.includes('报告')) return 'checkpoint'
  return 'intent'
}

export function stageOfRunPhase(phase: RunPhase | string | undefined | null): string {
  const key = String(phase ?? '') as RunPhase
  if (RUN_PHASES.includes(key)) return RUN_PHASE_STAGE[key]
  return 'intent'
}

export type StageStatus = 'done' | 'current' | 'pending'

export interface WorkflowStageView {
  id: string
  name: string
  status: StageStatus
}

export interface WorkflowView {
  stages: WorkflowStageView[]
  current: string | null
  /** 当前进度来自哪里：还没跑过就是 null */
  source: 'run' | 'team' | null
}

/**
 * 根据当前 Run / 团队状态算出 9 个阶段的进度。
 * 规则：当前阶段之前的都算 done，当前阶段 current，之后的 pending；
 * 任务通过后所有阶段都算 done。
 */
export function workflowView(input: {
  run?: { phase?: string; status?: string } | null
  team?: { phase?: string; status?: string } | null
}): WorkflowView {
  const team = input.team
  const run = input.run
  const source: 'run' | 'team' | null = team ? 'team' : run ? 'run' : null
  if (!source) return { stages: WORKFLOW_STAGES.map((stage) => ({ id: stage.id, name: stage.name, status: 'pending' })), current: null, source: null }

  const finished = (team ? team.status : run?.status) === 'passed'
  const failed = ['failed', 'aborted'].includes(String(team ? team.status : run?.status))
  const currentId = team ? stageOfTeamPhase(team.phase) : stageOfRunPhase(run?.phase)
  const currentIndex = WORKFLOW_STAGES.findIndex((stage) => stage.id === currentId)

  const stages: WorkflowStageView[] = WORKFLOW_STAGES.map((stage, index) => {
    if (finished) return { id: stage.id, name: stage.name, status: 'done' }
    if (index < currentIndex) return { id: stage.id, name: stage.name, status: 'done' }
    if (index === currentIndex) return { id: stage.id, name: stage.name, status: 'current' }
    return { id: stage.id, name: stage.name, status: 'pending' }
  })
  // 失败的团队任务：当前阶段标成 current，后面保持 pending，别假装还在跑
  return { stages, current: failed || finished ? null : currentId, source }
}

/** CLI `--workflow` 用的纯文本说明。 */
export function formatWorkflowGuide(): string {
  const lines: string[] = []
  lines.push('  开发流程（设计稿 1.1 核心闭环，产品里的 9 个阶段）')
  lines.push('')
  lines.push('  需求理解 → 验收条件 → 环境检查 → 修改前基线 → 小步修改')
  lines.push('  → 构建与运行 → 自动观察 → 独立验证 → 检查点或回滚')
  lines.push('')
  for (const [index, stage] of WORKFLOW_STAGES.entries()) {
    lines.push(`  ${index + 1}. ${stage.name}  [${stage.id}]`)
    lines.push(`     文档：${stage.docRef}`)
    lines.push(`     进入：${stage.entry}`)
    lines.push(`     退出：${stage.exit}`)
    lines.push(`     证据：${stage.evidence.join('；')}`)
    lines.push(`     实现：${stage.implementation.join('；')}`)
    lines.push(`     失败：${stage.retry}`)
    lines.push('')
  }
  lines.push('  在 Web 里看：右侧「流程」tab 会按当前 Run / 团队任务高亮阶段；')
  lines.push('  「团队」tab 顶部也有一条 9 阶段进度条。')
  lines.push('  文档：docs/workflow.md（由 src/workflow.ts 生成，测试会校验是否同步）。')
  return lines.join('\n')
}

/** 生成 docs/workflow.md。 */
export function formatWorkflowMarkdown(): string {
  const lines: string[] = []
  lines.push('# 开发流程：设计稿 1.1 的 9 个阶段怎么落地')
  lines.push('')
  lines.push('> 这份文档由 `src/workflow.ts` 生成（`npm run workflow:doc`），测试会校验文档和代码是否同步。')
  lines.push('> 设计稿出处：`Vibe_Coding_Harness_设计规划_讨论稿.docx` 1.1 核心闭环、5.1 状态机、5.3 分层验证、5.4 检查点、5.5 沙箱。')
  lines.push('')
  lines.push('## 一句话流程')
  lines.push('')
  lines.push('```')
  lines.push('需求理解 → 验收条件 → 环境检查 → 修改前基线 → 小步修改 → 构建与运行 → 自动观察 → 独立验证 → 检查点或回滚')
  lines.push('```')
  lines.push('')
  lines.push('## 9 个阶段')
  lines.push('')
  lines.push('| # | 阶段 | 文档出处 | 进入条件 | 退出条件 | 证据 |')
  lines.push('|---|---|---|---|---|---|')
  for (const [index, stage] of WORKFLOW_STAGES.entries()) {
    lines.push(`| ${index + 1} | ${stage.name} | ${stage.docRef} | ${stage.entry} | ${stage.exit} | ${stage.evidence.join('<br>')} |`)
  }
  lines.push('')
  lines.push('## 每个阶段的产品实现')
  lines.push('')
  for (const [index, stage] of WORKFLOW_STAGES.entries()) {
    lines.push(`### ${index + 1}. ${stage.name}`)
    lines.push('')
    lines.push(`- 文档原话：${stage.docQuote}`)
    lines.push(`- 实现：`)
    for (const item of stage.implementation) lines.push(`  - ${item}`)
    lines.push(`- 证据：${stage.evidence.join('；')}`)
    lines.push(`- 失败/重试：${stage.retry}`)
    lines.push('')
  }
  lines.push('## 状态机约束（设计稿 5.1）')
  lines.push('')
  lines.push('| 约束 | 产品里的做法 |')
  lines.push('|---|---|')
  lines.push('| 允许的工具 | 每个 agent 有独立工具集；规划/验收 agent 只读，执行 agent 才写 |')
  lines.push('| 进入与退出条件 | 见上表；完成状态只由验证事件驱动，不由模型自述驱动 |')
  lines.push('| 最大尝试次数 | `--team-rounds`（默认 2）、`maxSteps`、修复轮上限 |')
  lines.push('| 必须保存的证据 | Run 目录 `events.jsonl` / `artifacts/`；团队目录 `plan/board/report` |')
  lines.push('| 审批要求 | 权限模式 ask 时写操作/命令要确认；非 TTY 团队任务必须 `--yes` |')
  lines.push('| 预算 | `maxSteps`、上下文上限、`--team-rounds` |')
  lines.push('')
  lines.push('## 在哪里能看到流程')
  lines.push('')
  lines.push('| 入口 | 看到什么 |')
  lines.push('|---|---|')
  lines.push('| `mini-harness --workflow` | 这份流程的终端版（9 阶段 + 进入/退出/证据/实现） |')
  lines.push('| Web「流程」tab | 9 阶段表格 + 当前任务走到哪一步（`GET /api/workflow`） |')
  lines.push('| Web「团队」tab | 顶部 9 阶段进度条 + 任务板 + 每轮验收结论 |')
  lines.push('| Web「运行」tab | Run 的阶段、验证证据、检查点 |')
  lines.push('| 产物 | `.mini-harness/runs/<id>/`、`.mini-harness/team/<stamp>/` |')
  lines.push('')
  lines.push('## 和团队模式的关系')
  lines.push('')
  lines.push('团队模式把第 8 步「独立验证」做成了显式的两个角色：')
  lines.push('')
  lines.push('- 执行 agent 走完整的 1-8 步；')
  lines.push('- 验收 agent 在**干净副本**上重跑验收命令（硬门禁），再用独立上下文给结论（模型复核）；')
  lines.push('- 硬门禁不可被模型推翻；模型驳回会带着理由进入下一轮重做。')
  lines.push('')
  lines.push('```')
  lines.push('规划（可选）→ 逐子任务执行 → 干净副本硬门禁 → 验收 agent 复核')
  lines.push('   ↑                                      │')
  lines.push('   └──────────── 驳回反馈重做（≤ 轮次上限）──┘')
  lines.push('```')
  lines.push('')
  return lines.join('\n')
}
