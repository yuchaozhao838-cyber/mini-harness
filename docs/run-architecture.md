# Run 内核：设计稿落地对照（v0.18.1）

《Vibe Coding Harness 设计规划 V0.3》第一阶段「统一内核」的落地记录。逐条对照设计稿条款 → 代码位置 → 验证方式，方便下一阶段接着做。

## 0. 里程碑进度

| 阶段 | 状态 | 说明 |
|---|---|---|
| 第一阶段：统一内核 | ✅ 完成（v0.8.0） | Run 协议、事件日志、独立验证器与门禁、检查点续跑、无进展检测、UI 运行面板 |
| 第二阶段：双任务闭环 | ✅ 完成（v0.11.0） | 0→1 模板 + L3 真浏览器 ✅、仓库地图 ✅、基线/回归 ✅、改动范围 ✅、GitHub 只读接入 + 固定提交 + 许可证门禁 ✅ |
| 第三阶段：评测与合规 | ✅ 完成（v0.13.0） | 8 个任务包 + 离线/真模型跑批 + A/B 对比 ✅；许可证策略与门禁 ✅；NOTICE + CycloneDX SBOM ✅ |
| 第四阶段：并行与云端 | 🟡 大部分完成（v0.15.0） | 多 Run 并行 ✅、并行子任务 ✅、云端沙箱 Provider（本地/远程/Docker + 审计 + doctor）✅、多 Agent 团队（执行 + 独立验收 + 驳回重做）✅；真容器未在本机验证、配额与计费未做 |

## 1. 设计稿 → 实现

| 设计稿条款 | 实现 | 验证 |
|---|---|---|
| 9.1 统一 RunSpec / Event / Artifact / Result 数据模型 | `src/run.ts`：`RunSpec`、`RunEvent`、`Artifact`、`RunResult`、`RunStore`（`.mini-harness/runs/<id>/` 落盘） | `test/run.mjs` 57 项 |
| 9.1 开发执行与验证分离、不可绕过的完成门禁 | `src/verify.ts`（`gateVerdict`）+ `src/runloop.ts`（模型回合结束必然进验证，通过才算完成） | `test/runloop.mjs` 正常路径 / 修不好路径 |
| 9.1 检查点、回滚、断点续跑 | `src/checkpoint.ts`（文件快照 + 状态 + 恢复摘要）、`--resume-run` | `test/run.mjs` 检查点、`test/runloop.mjs` 续跑 |
| 9.1 无进展检测 | `src/progress.ts`：同错重复 / 同文件反复改 / 补丁改了又撤 / 失败数不收敛 | `test/progress.mjs` 25 项 |
| 5.3 分层验证 L0–L4 | L0 语法（js 系 `node --check`、JSON 解析）、L1–L3 用户命令与真浏览器检查（`src/browser.ts`，CDP 零依赖）、L4 预留 | `test/verify.mjs` 门禁分层、`test/browser.mjs` 26 项 |
| 5.3 区分原有失败 / 本次回归 / flaky | 先跑基线，逐条标记 `failed-before` / `passed-before` / `unknown` | `test/verify.mjs` 基线对比 |
| 5.4 检查点绑定工作区 + 状态 + 已验证项 + 恢复摘要 | `CheckpointState` 全字段 | `test/run.mjs` |
| 5.1 所有完成状态由验证事件驱动 | `status` 只由 `gateVerdict` + `lastReason` 决定，模型的文本不参与判定 | `test/runloop.mjs` |
| 4.3 每次动作形成结构化事件 | `events.jsonl`（`run_start`/`phase`/`baseline`/`turn_start`/`tool_end`/`verify`/`stall`/`checkpoint`/`resume`/`run_end`） | `test/runloop.mjs` 事件序号连续 |
| 2.1 真实开发与评测共用 Run 协议 | `verifyOnly()` + `result.json` 已可被评测器直接读取 | `test/runloop.mjs` 只验证模式 |
| 6 双任务：0→1 模板 | `src/template.ts`：node-cli / web-static 模板 + 脚手架（new/merge/overwrite）+ 模板自带验收命令 | `test/template.mjs` 42 项、`test/runloop.mjs` 0→1 用例 |
| 6 双任务：存量仓库维护 | `src/repomap.ts`（仓库地图 + 上下文编译）、`src/baseline.ts`（文件指纹基线 / 增删改对比 / 改动范围）、`RunSpec.scope` 阻断证据 | `test/repomap.mjs` 45 项、`test/baseline.mjs` 25 项、`test/runloop.mjs` 范围用例 |

## 2. 一次 Run 的时序

```
RunSpec ──► [prepare] 建目录、写 spec.json
              │
              ├─► [scaffold] 0→1：按模板铺骨架（已有项目则 merge 或快速失败）
              │
              ├─► [baseline] 验收命令 + 文件指纹快照 → 区分「本来就有问题」与「本次改动」
              │
              ├─► [implement] agent 干活（工具调用逐条进事件流）
              │        └─ 记录写入文件 → 检查点用
              │
              ├─► [verify] L0 语法 + 验收命令 → 与基线对比 → gateVerdict
              │        ├─ 通过 → [checkpoint] → result.status = passed
              │        └─ 不通过 → progress.observe()
              │                 ├─ 未卡住 → 证据喂回模型 → [repair]
              │                 └─ 卡住   → 保存检查点 → 暂停（可 --resume-run）
              │
              └─► 收尾：report.md / baseline.json / changes.patch / result.json
```

判定完成的三条（缺一不可）：

1. 所有非 `optional` 的验收命令退出码为 0；
2. 至少一条 L1–L3 的行为级证据通过（只跑 L0 不算）；
3. 没有「基线通过、现在失败」的回归。

## 3. 与下一阶段的接口

| 阶段 | 已经留好的口子 |
|---|---|
| M2 双任务闭环 | `RunSpec.kind`（`new-app` / `repo-change`）+ `template`；`verify` 里写 `browser` 就是 L3 真浏览器检查；`RunSpec.sources` 固定提交 + 许可证判定，BLOCK 直接挡完成 |
| M3 评测 / A/B | `src/eval.ts`：任务包（fixture + verify + expect + mockScript）、独立工作区、跑批、报告 JSON、`--eval-compare`；`evals/` 自带 8 个包，离线 mock 与真模型都跑通 |
| M3 合规门禁 | `src/notice.ts`：NOTICE 文本 + CycloneDX 1.4 SBOM（purl 固定 commit、SPDX 许可证、判定属性、`policyVersion` + `rule`）；Run 自动落 `artifacts/NOTICE` 与 `artifacts/sbom.cdx.json`；`--notice` / `--sbom` / `--compliance` |
| M4 并行 | `src/parallel.ts`：`runPool` 有界并发、`isolateWorkspace` 复制工作区（跳过依赖与本地状态）、`runParallel` 聚合报告（`.mini-harness/parallel/<stamp>/report.{json,md}`，含加速比）；CLI `--parallel <目录> --concurrency N`；`task` 工具支持 `tasks[]` 并行派发只读子 agent | `test/parallel-runs.mjs` 24 项、`test/subagent.mjs` 并行用例、`test/sandbox-run.mjs` CLI 端到端 |
| M4 云端沙箱 | `src/sandbox-provider.ts`：`SandboxProvider` 抽象（local/remote/docker）、远程 HTTP 契约、Bearer 鉴权、`limits`、全量审计（`artifacts/sandbox-audit.json` + `sandbox` 事件）；`scripts/sandbox-server.mjs` 参考服务 | `test/sandbox-provider.mjs` 53 项、`test/sandbox-run.mjs` 21 项（含真起参考服务） |
| M4 容器沙箱 | `createDockerSandbox`：docker run/exec/rm + `--network/--cpus/--memory/--pids-limit` + 工作区卷挂载；`checkDocker` 做 CLI/daemon/镜像自检（`--sandbox-check`） | `test/sandbox-provider.mjs` Docker 18 项（假 docker CLI） |
| M4 多 Agent 团队 | `src/team.ts`：planner（只读、拆 1-5 子任务）+ executor（逐子任务完整 Run、共享任务板）+ verifier（只读、独立上下文、干净副本硬门禁 + 模型复核、JSON 纠正重试）、驳回反馈重做、轮次上限、产物 `.mini-harness/team/<stamp>/{plan,board,report}.json|md`；CLI `--team` / `--team-plan` | `test/team.mjs` 40 项；真模型实测：单任务一轮通过（执行 3 步 / 验收 7 步 / 14.1s）、带规划 2 子任务 2 轮通过（44.4s） |
| M4 开发流程显性化 | `src/workflow.ts`：设计稿 1.1 的 9 个阶段（需求理解→验收条件→环境检查→基线→小步修改→构建运行→自动观察→独立验证→检查点/回滚），每阶段带文档出处、进入/退出条件、证据、实现位置、失败处理；CLI `--workflow`、Web「流程」tab、`GET /api/workflow`、`docs/workflow.md`（由代码生成，测试校验同步） | `test/workflow.mjs` 38 项 |
| M4 报告导出与续跑 | `--team-export` / `--run-export`（CLI 写 Markdown 到当前目录）、`GET /api/team/report.md` / `GET /api/run/report.md`（Web 下载，带 Content-Disposition）、`--team-resume` / `POST /api/team/resume`（读上次 spec.json 新开一轮团队任务）；团队目录多写 `spec.json` | `test/workflow.mjs` 含 CLI 导出/续跑；`test/web-team.mjs` 41 项 |
| M4 Web 团队面板 | `src/web.ts` 团队状态 + `/api/team`、`/api/team/start|abort|report`；`web/` 团队 tab（任务表单、轮次/规划开关、任务板表格、实时日志、历史报告与详情）；SSE `team` 事件 | `test/web-team.mjs` 22 项（启动/规划/报告/校验/静态资源） |

## 4. 已知限制（诚实版）

1. **沙箱默认仍是本地的**：环境变量擦洗 + 路径边界 + 进程树清理，不是容器隔离。云端沙箱只做到「接口 + 参考服务」：`scripts/sandbox-server.mjs` 是进程级隔离（每沙箱一个临时目录），不是 OS 级。Docker 后端已实现（容器 + 资源限制 + 卷挂载），但本机没有 Docker，只用假 docker CLI 验证过协议；真容器验证需要在装了 Docker 的机器上跑。配额与计费没有实现，`limits` 只是传给运行时。
2. **并行隔离靠复制工作区**：大仓库（带 `node_modules`/构建产物）复制成本高，目前用跳过目录 + 建议 `--no-isolate` 缓解；没有 git worktree 级隔离。
3. **验收条件（acceptance）不参与门禁判定**：目前只有 `verify` 命令算数，验收条件是写给模型看的。要让 A1/A2 逐条可判定，需要把验收条件编译成命令或断言。
4. **无进展检测是启发式**：四类模式覆盖常见打转，但不识别「语义上没进展但每轮都换了说法」。
5. **上下文编译只做了第一版**：任务说明 + 验收条件 + 验证命令 + 证据回灌，没有按阶段裁剪项目事实与符号。
6. **断点续跑不保留对话历史**：续跑是「恢复文件 + 恢复摘要 + 重新开始」，不是接着原来的消息数组。真正的轨迹恢复要等会话与 Run 绑定。
7. **L0 不检查 TypeScript**：`node --check` 对 `.ts` 不生效（实测语法错误也返回 0），所以 `.ts` 的语法检查交给项目自己的 `tsc`/`eslint`（L1），不在这里假装通过。
8. **非 git 目录下「补丁撤销」检测失效**：`git diff` 拿不到指纹，这一类无进展模式不会触发（其余三类正常）。改动文件列表用基线对比兜底，所以 L0 与检查点不受影响。
9. **浏览器只做「看一眼」**：L3 能验选择器、文本、控制台、失败请求，但还不能点击/输入/断言交互结果（那是 Playwright 级 E2E，留到需要时再加）。没装浏览器、或受限环境里浏览器起不来时这条判 skip；页面渲染错了才判 fail。打包版在**被沙箱接管的进程树**里起 Edge 会被 crashpad/命名管道权限挡住（本会话实测），正常双击启动应用不受影响。
10. **许可证判定是规则表 + 文本匹配**：常见许可证准，冷门/多许可证仓库可能落到 review（需要人看一眼）；不构成法律意见。
11. **评测样本只有 8 个包**：够验证框架与门禁，不足以做模型能力的统计结论；扩充任务包是持续工作（格式已定，加 JSON 即可）。
12. **合规只覆盖「显式记录的来源」**：SBOM 列的是 `sources` 里固定的直接来源，还没扫传递依赖、代码片段、资产；也没有漏洞扫描（安全风险与许可证风险应分开决策，设计稿 10.7 明确要求）。
13. **没有审批流**：BLOCK 直接挡、REVIEW 只留证据等人看；审批人/审批时间/适用范围没有落成结构化记录（设计稿 10.5 的完整 PolicyDecision 还没做全）。
14. **升级/换源不会自动重跑合规**：设计稿 10.4 要求每次升级重新生成声明与 SBOM 并输出差异，目前要手动重跑 `--compliance`。
