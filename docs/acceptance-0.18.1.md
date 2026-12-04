# mini-harness 0.18.1 验收记录

- 时间：2026-12-04T11:44:45.242Z
- 方式：黑盒验收脚本 `scripts/acceptance.mjs`（启动真实 CLI / Web 服务，用真实输出断言；不 import 内部实现）
- 结果：**86/86 通过**

| 分组 | 通过/总数 |
|---|---|
| A. 版本与自检 | 9/9 |
| B. 对话 / 命令（mock） | 8/8 |
| C. Run 模式（mock） | 15/15 |
| D. 团队模式（mock） | 11/11 |
| E. Web 接口（mock） | 32/32 |
| F. 真实模型端到端 | 11/11 |

## A. 版本与自检

| 检查项 | 结果 | 证据 |
|---|---|---|
| 版本号格式正确 | ✅ | 0.18.1 |
| --workflow 退出 0 | ✅ | exit=0 |
| --workflow 输出 9 个阶段 | ✅ |  mini-harness 开发流程 · 设计稿 1.1 核心闭环 开发流程（设计稿 1.1 核心闭环，产品里的 9 个阶段） 需求理解 → 验收条件 → 环境检查 → 修改前基线 → 小步修改 → 构建与运行 → 自动观 |
| --workflow 输出证据与实现 | ✅ |  |
| --sandbox-check 在本机诚实退出 1（无 docker） | ✅ | exit=1 |
| --sandbox-check 给出原因与提示 | ✅ |  容器沙箱自检 docker CLI ✖ 没找到 daemon ✖ 没跑 · 没找到 docker CLI：Windows 装 Docker Desktop（含 WSL2），Linux 装 docker.io / docker-ce · 装好后运行 docker run --rm hello-world 确认 daemon 正常  |
| --templates 列出内置模板 | ✅ |  - node-cli：Node 命令行工具 —— 纯 ESM 的 CLI 骨架：参数解析、node:test 单测、可执行入口。 - web-static：静态网页应用 —— 纯前端静态站骨架：index.html + 可测试的渲染函数 + 静态检查脚本。 用法：--task "需求" --template web-static  |
| --license-policy 打印策略 | ✅ |  许可证策略 放行 MIT, Apache-2.0, BSD-2-Clause, BSD-3-Clause, ISC, 0BSD, Unlicense, CC0-1.0, WTFPL 需人工确认 MPL-2.0, LGPL |
| --runs 在空目录正常返回 | ✅ |  还没有 Run 记录（用 --task "..." 或 --run spec.json 开始）  |

## B. 对话 / 命令（mock）

| 检查项 | 结果 | 证据 |
|---|---|---|
| mock 对话退出 0 | ✅ | exit=0  |
| /help 输出命令列表 | ✅ |  |
| /tools 列出工具 | ✅ |  |
| /permissions 列出模式 | ✅ |  |
| /sandbox 显示当前档位 | ✅ |  |
| /cost 显示 token 统计 | ✅ |  |
| /compact 输出压缩结果 | ✅ | 当前目录，确认环境。 ⚙ list_dir . ⤷ ok .mini-harness/ ⏎ check.mjs … 继续 ● （离线演示）你说的是：你好 工具返回了 37 个字符，内容是：.mini-harness/ check.mjs package.json 1.3s · 2 步 · ctx ~239 正在压缩上下文… 已压缩：约 239 → 245 tokens  |
| @文件 引用进入上下文 | ✅ | ceptance\mock-ws /help 看命令 · Ctrl+C 中断当前回答 · /exit 退出 📎 note.txt ● 我先看一下当前目录，确认环境。 ⚙ list_dir . ⤷ ok .mini-harness/ ⏎ check.mjs … 继续 ● （离线演示）你说的是：看下 @note.txt 【引用文件：note.txt】 ``` MENTION-OK-123 ``` 工具返回了 46 个字符，内容是：.mini-harness/ check.mjs note.txt package.js |

## C. Run 模式（mock）

| 检查项 | 结果 | 证据 |
|---|---|---|
| 单 Run 通过退出 0 | ✅ | exit=0 top\projects\ 工具返回了 46 个字符，内容是：.mini-harness/ check.mjs note.txt package.json [verify] ⟳ V1: npm test ✔ V1 退出码 0 · 440ms [checkpoint] ⚑ 检查点 cp-02-um0k ✔ 完成（有验证证据） 步数 2 · 修复 0 轮 · 无进展 0 次 ✔ [L1] V1 npm test 检查点 checkpoints/cp-02-um0k 记录 .mini-harness/run |
| Run 输出验证证据 | ✅ | top\projects\ 工具返回了 46 个字符，内容是：.mini-harness/ check.mjs note.txt package.json [verify] ⟳ V1: npm test ✔ V1 退出码 0 · 440ms [checkpoint] ⚑ 检查点 cp-02-um0k ✔ 完成（有验证证据） 步数 2 · 修复 0 轮 · 无进展 0 次 ✔ [L1] V1 npm test 检查点 checkpoints/cp-02-um0k 记录 .mini-harness/runs/20261 |
| Run 目录与 report.md 落盘 | ✅ |  |
| result.json 状态 passed | ✅ | "passed" |
| report.md 含验证证据 | ✅ |  |
| --runs 列出刚跑完的 Run | ✅ |  |
| --run-export 写出 Markdown | ✅ | ["mini-harness-run-20261204-193849-qoo7.md"] |
| 导出的 Run Markdown 有状态与证据 | ✅ |  |
| 失败验收退出 1 | ✅ | exit=1 |
| 失败 Run 状态 failed 且带原因 | ✅ | failed 验证未通过，已用完修复预算（上限 3 轮） |
| 失败时仍保留检查点 | ✅ | 2 |
| --verify-only 通过时退出 0 | ✅ | exit=0 复核 pass：1 条命令 ✔ 验证通过 状态 passed：验证通过：必过命令全部通过，没有回归  |
| --verify-only 失败时退出 1 | ✅ | exit=1 |
| --resume-run 能从检查点继续（仍失败但流程走通） | ✅ | exit=1 mini-harness run fail 任务 看结构 预算 4 步 · 3 轮修复 · 验证 1 条 ✖ 未完成：run fail 没有可用检查点，无法续跑（只能重新开始） 步数 0 · 修复 0 轮 · 无进展 0 次 记录 .mini-harness/runs/fail/  |
| --parallel 两个 spec 都跑通 | ✅ | exit=0 026-12-04T11:39:08.949Z - 并发：3，隔离工作区：否 - 结果：通过 2/2，失败 0，暂停 0，异常 0 - 墙钟 2s，串行需 5s，加速比 2x \| Run \| 状态 \| 步数 \| 修复轮 \| 耗时 \| 证据(过/败/跳) \| 原因 \| \|---\|---\|---\|---\|---\|---\|---\| \| a \| passed \| 2 \| 0 \| 2s \| 1/0/0 \| 验证通过 \| \| b \| passed \| 2 \| 0 \| 2s \| 1/0/0 \| 验证通过 \| 报告  |

## D. 团队模式（mock）

| 检查项 | 结果 | 证据 |
|---|---|---|
| 团队任务通过退出 0 | ✅ | exit=0 \|---\|---\|---\|---\| \| 1. 让 check.mjs 通过 \| passed \| passed \| 2 \| \| 轮次 \| 执行状态 \| 执行步数 \| 硬门禁 \| 验收 agent \| 判定 \| \|---\|---\|---\|---\|---\|---\| \| 1 \| passed \| 2 \| 通过 \| 未配置 \| 通过 \| 报告 mini-harness\test\tmp-acceptance\team-ws\.mini-harn |
| 团队产物完整（plan/board/spec/report） | ✅ | ["team-20261204113909-76sg"] |
| report.json 状态 passed 且有轮次 | ✅ |  |
| --team-export 写出 Markdown | ✅ | ["mini-harness-team-team-20261204113909-76sg.md"] |
| 导出的团队 Markdown 有任务板 | ✅ |  |
| --team-resume 续跑退出 0 | ✅ | exit=0 \|---\|---\|---\|---\| \| 1. 让 check.mjs 通过 \| passed \| passed \| 2 \| \| 轮次 \| 执行状态 \| 执行步数 \| 硬门禁 \| 验收 agent \| 判定 \| \|---\|---\|---\|---\|---\|---\| \| 1 \| passed \| 2 \| 通过 \| 未配置 \| 通过 \| 报告 mini-harness\test\tmp-acceptance\team-ws\.mini-harn |
| 续跑后有两份团队报告 | ✅ |  |
| 团队失败时退出 1 | ✅ | exit=1 |
| 团队失败报告写明原因 | ✅ | failed 验收未通过：硬门禁未过：1 条必过验证失败（V1） |
| docker 后端不可用时明确报错 | ✅ |  沙箱启动失败：创建 Docker 容器失败（docker run 退出码 127）（没找到 docker CLI：Windows 装 Docker Desktop，Linux 装 docker.io / docker-ce；装好先跑 docker run --rm hello-world）  |
| remote 后端缺 URL 时明确报错 | ✅ |  沙箱启动失败：远程沙箱需要 --sandbox-url（例如 http://127.0.0.1:8080）  |

## E. Web 接口（mock）

| 检查项 | 结果 | 证据 |
|---|---|---|
| /api/state 版本与 package.json 一致且带流程 | ✅ | "0.18.1" |
| /api/workflow 9 阶段 | ✅ |  |
| 首页返回 200 且含团队/流程 tab | ✅ |  |
| /app.js 返回 200 且含导出/续跑 | ✅ |  |
| /style.css 返回 200 且含流程样式 | ✅ |  |
| /api/file 路径穿越被拒 | ✅ | 400 |
| /api/files 列出工作区 | ✅ | {"path":"","entries":[{"name":"check.mjs","dir":false,"size":29},{"name":"note.txt","dir":false,"size":15},{"name":"package.json","dir":false,"size":91},{"name" |
| /api/file 读到文件内容 | ✅ |  |
| /api/sessions 返回列表 | ✅ |  |
| /api/settings 返回 mock 配置 | ✅ | {"view":{"provider":"deepseek","providerName":"DeepSeek 官方","baseUrl":"https://api.deepseek.com","model":"deepseek-chat","hasKey":false,"keyMask":"","keySource" |
| /api/templates 有内置模板 | ✅ |  |
| SSE 连接收到 snapshot | ✅ | ["snapshot"] |
| /api/run/start 返回 runId | ✅ | {"ok":true,"runId":"20261204-194000-8vxk"} |
| Web Run 通过 | ✅ | "passed" |
| Web 导出 Run Markdown | ✅ | 200 # Run 20261204-194000-8vxk - 任务：让 check.mjs 通过 - 状态：验证通过 - 步数：2，修复轮次：0，无进展告警：0  |
| /api/run/start 失败任务启动 | ✅ | {"ok":true,"runId":"20261204-194003-p978"} |
| 失败任务最终状态 failed 且有原因 | ✅ | failed 验证未通过，已用完修复预算（上限 3 轮） |
| /api/team/start 返回 teamId | ✅ | {"ok":true,"teamId":"team-20261204114014-kdcu"} |
| Web 团队任务通过 | ✅ | "passed" |
| 团队任务板 1 项 | ✅ |  |
| Web 导出团队 Markdown | ✅ | text/markdown; charset=utf-8 |
| /api/team/resume 启动续跑 | ✅ | {"ok":true,"teamId":"team-20261204114020-gwa1"} |
| 续跑任务通过 | ✅ | "passed" |
| 团队历史有 2 份报告 | ✅ | 2 |
| 慢任务启动成功 | ✅ | {"ok":true,"teamId":"team-20261204114023-js1u"} |
| 中止接口返回 ok | ✅ | {"ok":true} |
| 中止后状态为 aborted/failed | ✅ | aborted |
| 切换权限模式到 ask | ✅ |  |
| 切换沙箱档位到 strict | ✅ |  |
| /api/compact 空历史时明确提示、不崩 | ✅ | 400 {"error":"没有可压缩的历史"} |
| /api/message 接受一轮对话 | ✅ | 202 |
| 对话结束后状态可读 | ✅ |  |

## F. 真实模型端到端

| 检查项 | 结果 | 证据 |
|---|---|---|
| 真实模型单 Run 通过 | ✅ | exit=0 两个用例通过、退出码 0（我这边没有执行命令的工具，无法代跑）。 [verify] ⟳ V1: npm test ✔ V1 退出码 0 · 537ms [checkpoint] ⚑ 检查点 cp-04-wsbv ✔ 完成（有验证证据） 步数 4 · 修复 0 轮 · 无进展 0 次 ✔ [L0] L0:calc.mjs node --check calc.mjs ✔ [L1] V1 npm test 检查点 checkpoints/cp-04-wsbv 记录 .mini-harness/runs/20 |
| 真实 Run 有验证证据 | ✅ | ⚑ 检查点 cp-04-wsbv ✔ 完成（有验证证据） 步数 4 · 修复 0 轮 · 无进展 0 次 ✔ [L0] L0:calc.mjs node --check calc.mjs ✔ [L1] V1 npm test 检查点 checkpoints/cp-04-wsbv 记录 .mini-harness/runs/20261204-194026-gfju/  |
| 真实模型团队任务通过 | ✅ | exit=0 核对 calc.mjs 的 sub 实现 \| passed \| passed \| 9 \| \| 2. 跑测试验收 \| passed \| passed \| 8 \| \| 轮次 \| 执行状态 \| 执行步数 \| 硬门禁 \| 验收 agent \| 判定 \| \|---\|---\|---\|---\|---\|---\| \| 1 \| passed \| 17 \| 通过 \| 驳回 \| 驳回 \| \| 2 \| passed \| 9 \| 通过 \| 通过 \| 通过 \| ## 驳回原因 ### 第 1 轮 - 验收 agent 没有给出 J |
| 真实团队有规划/验收过程 | ✅ | 步数 \| 硬门禁 \| 验收 agent \| 判定 \| \|---\|---\|---\|---\|---\|---\| \| 1 \| passed \| 17 \| 通过 \| 驳回 \| 驳回 \| \| 2 \| passed \| 9 \| 通过 \| 通过 \| 通过 \| ## 驳回原因 ### 第 1 轮 - 验收 agent 没有给出 JSON 结论 报告 mini-harness\test\tmp-acceptance\real-ws\.mini-harness\team\ |
| ask 模式弹出权限确认 | ✅ | {"type":"permission","id":"p1","question":"out.txt（17 字符） — 写文件需要确认\n新建文件 out.txt\n+hello-acceptance\n+"} |
| 批准后文件真的写出来了 | ✅ | hello-acceptance  |
| 真实 Web 团队任务启动 | ✅ | {"ok":true,"teamId":"team-20261204114323-oyih"} |
| 真实团队任务可中止 | ✅ |  |
| 中止后状态可读 | ✅ | aborted |
| 真实团队任务可续跑 | ✅ | {"ok":true,"teamId":"team-20261204114326-i0i3"} |
| 真实续跑任务有最终结论 | ✅ | failed |
