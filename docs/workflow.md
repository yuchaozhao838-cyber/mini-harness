# 开发流程：设计稿 1.1 的 9 个阶段怎么落地

> 这份文档由 `src/workflow.ts` 生成（`npm run workflow:doc`），测试会校验文档和代码是否同步。
> 设计稿出处：`Vibe_Coding_Harness_设计规划_讨论稿.docx` 1.1 核心闭环、5.1 状态机、5.3 分层验证、5.4 检查点、5.5 沙箱。

## 一句话流程

```
需求理解 → 验收条件 → 环境检查 → 修改前基线 → 小步修改 → 构建与运行 → 自动观察 → 独立验证 → 检查点或回滚
```

## 9 个阶段

| # | 阶段 | 文档出处 | 进入条件 | 退出条件 | 证据 |
|---|---|---|---|---|---|
| 1 | 需求理解 | 1.1 核心闭环 / 4.3 统一数据流 | 用户给出任务（CLI 参数、Web 任务框或 spec.json） | 任务文本非空，能落成 RunSpec（工作区、模型、权限、预算确定） | RunSpec（.mini-harness/runs/<id>/spec.json 或 .mini-harness/team/<stamp>/spec.json） |
| 2 | 验收条件 | 5.3 分层验证与独立验收 / 6.2 存量仓库的变更保护 | RunSpec 已确定 | 至少 1 条可执行验收命令（L0-L4 分层），且不依赖隐藏用例 | RunSpec.verify 命令清单<br>模板自带的验收命令 |
| 3 | 环境检查 | 5.5 沙箱安全与执行性能 | 验收条件已确定 | 沙箱后端可用（local / remote / docker），权限模式确定 | artifacts/sandbox-audit.json（后端、限制、策略） |
| 4 | 修改前基线 | 5.3 分层验证与独立验收 / 1.2 可恢复状态机 | 沙箱和验收命令就绪 | 每条验收命令都记录了基线退出码（允许基线就失败，但要标记出来） | artifacts/baseline.json<br>evidence[].baseline |
| 5 | 小步修改 | 5.1 确定性状态机与无进展治理 / 5.2 上下文编译器 | 基线记录完成 | 模型停止调用工具，或步数/预算用尽 | events.jsonl（每一步工具调用）<br>artifacts/changes.json<br>写前快照（可 /undo） |
| 6 | 构建与运行 | 1.1 核心闭环 / 5.3 分层验证 | 执行 agent 结束一轮 | 所有验收命令都跑过，退出码和日志已记录 | evidence[]：命令、退出码、耗时、输出片段 |
| 7 | 自动观察 | 1.2 运行时可观测 / 6.1 新应用的浏览器闭环 | 构建与运行完成 | 失败输出、诊断、浏览器观察都进了上下文 | 浏览器截图 / observation<br>诊断结果<br>stderr 片段 |
| 8 | 独立验证 | 5.3 分层验证与独立验收 / 7.3 防止评测失真 | 本轮执行结束 | 硬门禁全过 且 验收 agent 给出通过结论 | 干净副本上的 verifyOnly 结果<br>report.json（每轮判定与理由） |
| 9 | 检查点或回滚 | 5.4 检查点、恢复与回滚 | 独立验证给出结论 | 通过 → 保存检查点并出报告；不通过 → 回滚或带着反馈重做 | checkpoints/（快照 + 恢复摘要）<br>artifacts/changes.patch<br>report.md / report.json |

## 每个阶段的产品实现

### 1. 需求理解

- 文档原话：需求理解 → 验收条件 → …；本地控制面提交 RunSpec：任务、仓库或模板、模型配置、权限与预算。
- 实现：
  - src/run.ts parseRunSpec()：任务 → RunSpec 校验
  - CLI：--team "<任务>" / --run spec.json
  - Web：团队 / 运行 tab 的任务框
- 证据：RunSpec（.mini-harness/runs/<id>/spec.json 或 .mini-harness/team/<stamp>/spec.json）
- 失败/重试：任务为空或 spec 不合法 → 直接报错，不进入执行

### 2. 验收条件

- 文档原话：执行者与验证者分离；验证结果必须包含命令、退出码、必要日志、测试报告或截图等证据。
- 实现：
  - src/runloop.ts suggestVerifyCommands()：从 package.json / 测试目录自动探测
  - src/template.ts templateVerify()：新应用模板自带验收命令
  - Web / CLI：verify 里可以显式写 L0-L4 命令
- 证据：RunSpec.verify 命令清单；模板自带的验收命令
- 失败/重试：探测不到验收命令 → 明确报错，要求手写 verify，不允许“无验收”开跑

### 3. 环境检查

- 文档原话：每个任务独立隔离，默认无宿主机权限；网络、密钥和外部副作用按任务最小授权。
- 实现：
  - src/sandbox-provider.ts createSandbox()：local / remote / docker 三种后端
  - --sandbox-backend / --sandbox-url / --sandbox-image
  - --sandbox-check：Docker CLI、daemon、镜像自检
  - 权限模式：ask / yolo / read-only 等（src/permissions.ts）
- 证据：artifacts/sandbox-audit.json（后端、限制、策略）
- 失败/重试：沙箱起不来或 docker 不可用 → 报错退出，不降级成“无隔离”静默执行

### 4. 修改前基线

- 文档原话：区分已有失败、本次引入的回归、环境故障和 flaky test，避免错误归因。
- 实现：
  - src/baseline.ts：修改前先跑一遍验收命令
  - src/runloop.ts：把 baseline 结论写进每条证据
- 证据：artifacts/baseline.json；evidence[].baseline
- 失败/重试：基线失败 → 标成 failed-before，最终报告里单独说明，不算本次回归

### 5. 小步修改

- 文档原话：每个阶段都应定义允许的工具、进入与退出条件、最大尝试次数、必须保存的证据、审批要求和预算。
- 实现：
  - src/agent.ts：工具循环（读、写、跑命令、待办）
  - src/permissions.ts：写操作按模式确认/拒绝
  - src/progress.ts：无进展检测（同错误反复、同文件反复改）
  - 预算：maxSteps / 上下文压缩
- 证据：events.jsonl（每一步工具调用）；artifacts/changes.json；写前快照（可 /undo）
- 失败/重试：无进展 → 先缩小问题、补观察、换策略；再不行回检查点（--resume）

### 6. 构建与运行

- 文档原话：构建与运行 → 自动观察；验证结果必须包含命令、退出码、必要日志。
- 实现：
  - src/verify.ts：按 L0-L4 跑验收命令（语法/单测/构建/浏览器/人工）
  - src/runloop.ts：把结果写进 RunResult.evidence
- 证据：evidence[]：命令、退出码、耗时、输出片段
- 失败/重试：命令失败 → 进入修复轮（repair），带失败输出重试

### 7. 自动观察

- 文档原话：统一采集构建、测试、浏览器、网络、日志和后台进程状态。
- 实现：
  - src/browser.ts：页面结构、控制台错误、失败请求、截图
  - src/diagnostics.ts：语言服务/类型诊断
  - --browser-check：单独跑一次浏览器检查
- 证据：浏览器截图 / observation；诊断结果；stderr 片段
- 失败/重试：观察不到（浏览器起不来等）→ 记录为 skip，不伪造通过

### 8. 独立验证

- 文档原话：执行 Agent 与隐藏验收测试隔离，最终使用独立验证器和干净工作区复核。
- 实现：
  - src/runloop.ts verifyOnly()：在干净副本上重跑验收（硬门禁，不可被模型推翻）
  - src/team.ts：验收 agent 只读、独立上下文、独立模型可选（--verifier-model）
  - verdict = 硬门禁 AND 模型复核
- 证据：干净副本上的 verifyOnly 结果；report.json（每轮判定与理由）
- 失败/重试：驳回 → 把理由作为反馈进入下一轮重做（最多 --team-rounds 轮）

### 9. 检查点或回滚

- 文档原话：检查点应同时绑定工作区快照、任务状态、已通过验证、环境版本和后续恢复摘要。
- 实现：
  - src/checkpoint.ts：快照、恢复、断点续跑
  - /undo 回滚某回合改动，/resume 从检查点继续
  - --team-resume <stamp> / Web「续跑」：基于上次报告继续
  - 导出：report.md（团队与 Run 都有）
- 证据：checkpoints/（快照 + 恢复摘要）；artifacts/changes.patch；report.md / report.json
- 失败/重试：失败且轮次用尽 → 报告里写清失败原因和已尝试路径，交给人工

## 状态机约束（设计稿 5.1）

| 约束 | 产品里的做法 |
|---|---|
| 允许的工具 | 每个 agent 有独立工具集；规划/验收 agent 只读，执行 agent 才写 |
| 进入与退出条件 | 见上表；完成状态只由验证事件驱动，不由模型自述驱动 |
| 最大尝试次数 | `--team-rounds`（默认 2）、`maxSteps`、修复轮上限 |
| 必须保存的证据 | Run 目录 `events.jsonl` / `artifacts/`；团队目录 `plan/board/report` |
| 审批要求 | 权限模式 ask 时写操作/命令要确认；非 TTY 团队任务必须 `--yes` |
| 预算 | `maxSteps`、上下文上限、`--team-rounds` |

## 在哪里能看到流程

| 入口 | 看到什么 |
|---|---|
| `mini-harness --workflow` | 这份流程的终端版（9 阶段 + 进入/退出/证据/实现） |
| Web「流程」tab | 9 阶段表格 + 当前任务走到哪一步（`GET /api/workflow`） |
| Web「团队」tab | 顶部 9 阶段进度条 + 任务板 + 每轮验收结论 |
| Web「运行」tab | Run 的阶段、验证证据、检查点 |
| 产物 | `.mini-harness/runs/<id>/`、`.mini-harness/team/<stamp>/` |

## 和团队模式的关系

团队模式把第 8 步「独立验证」做成了显式的两个角色：

- 执行 agent 走完整的 1-8 步；
- 验收 agent 在**干净副本**上重跑验收命令（硬门禁），再用独立上下文给结论（模型复核）；
- 硬门禁不可被模型推翻；模型驳回会带着理由进入下一轮重做。

```
规划（可选）→ 逐子任务执行 → 干净副本硬门禁 → 验收 agent 复核
   ↑                                      │
   └──────────── 驳回反馈重做（≤ 轮次上限）──┘
```
