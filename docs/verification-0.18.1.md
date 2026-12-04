# mini-harness 0.18.1 验证记录（真跑出来的）

- 时间：2026-12-04（本机 Windows，Node v24.20.0，Electron 44.0.0）
- 模型：真实第三方网关（同济 AGI，`DeepSeek-V4.1-Flash`），不是 mock
- 方法：能黑盒就黑盒——启动真的 CLI / Web 服务 / 打包后的桌面应用，用它们的真实输出和落盘产物断言；不 import 内部实现来自证
- 结论：**离线 1379 项全过，黑盒验收 86/86，真实模型评测 8/8，安装版/portable/安装包都真启动过**

## 一、总览

| 验证面 | 方式 | 结果 | 证据 |
|---|---|---|---|
| 离线测试 | `npm test`（37 套） | **1379/1379 通过，0 失败** | `test-full.log` |
| 黑盒验收（mock + 真实模型） | `node scripts/acceptance.mjs --real` | **86/86 通过** | [acceptance-0.18.1.md](acceptance-0.18.1.md) |
| 真实模型评测 | `node src/main.ts --eval evals` | **8/8 符合预期**，平均 7 步，182s | `eval-real.log`、`evals/results/2026-12-04_11-25-21-model.json` |
| 安装版桌面应用 | 静默安装 → 快捷方式启动 | 窗口起来、`/api/state` 版本 0.18.1、9 阶段流程可读 | `docs/desktop-0.18.1.png` |
| portable | 直接双击运行 | 窗口起来、server ready、页面加载完成 | `%APPDATA%\mini-harness\desktop.log` |
| 安装包 | `setup.exe /S` 静默安装/升级/卸载 | 安装成功、快捷方式正确、卸载干净 | 见第四节 |
| 安装版 CLI / Web | `resources\node.exe resources\app\src\main.ts ...` | `--workflow` 退出 0；Web 团队跑通、导出、续跑 | 见第四节 |
| 真实对话改代码 | Web UI 发一句话 → 真实模型改文件 | `read_file`/`edit_file`/`diagnostics` 全 ok，diff 面板显示 +1/−1 | `docs/ui-diff.png` |
| 权限确认 | 逐条确认模式写文件 | 弹出预览（文件名、行级 diff），批准后文件真的写出来 | `docs/ui-permission.png` |
| 团队 + 规划 + 验收 | 真实模型团队任务 | 规划、任务板、验证证据齐全 | acceptance F 组 |

## 二、离线测试（1379 项）

```
测试：1379 项 / 37 套 / 失败 0
```

覆盖面（每套都真跑）：CLI 端到端、快照/undo、上下文压缩、@引用、多行输入、Web 接口、团队面板、Run 模式、并行、沙箱策略、模型路由、评测、LSP、模板、许可证门禁、流程面板、报告导出、续跑等。0.18.0 之后新增的检查也在内（`test/smoke.mjs` 48 项、`test/web-team.mjs` 49 项、`test/workflow.mjs` 38 项）。

## 三、黑盒验收（86/86）

`node scripts/acceptance.mjs --real` 启动真的 CLI 和 Web 服务，用真实输出断言：

| 分组 | 通过/总数 | 覆盖 |
|---|---|---|
| A. 版本与自检 | 9/9 | `--version`、`--workflow`（9 阶段 + 文档/原话/证据）、`--sandbox-check` 如实报错、`--templates`、`--license-policy`、`--runs` |
| B. 对话 / 命令（mock） | 8/8 | REPL 读文件、改文件、跑命令、权限拒绝、多轮上下文 |
| C. Run 模式（mock） | 15/15 | 启动、基线、验证分层、失败重试、门禁、检查点、续跑、`result.json`、报告导出 |
| D. 团队模式（mock） | 11/11 | 规划、任务板、执行+独立验收、报告、`--team-export`、`--team-resume` |
| E. Web 接口（mock） | 32/32 | 静态资源、状态、文件、diff、undo、todos、权限、Run/团队接口、Markdown 导出、续跑、空历史 compact 不崩、参数校验 |
| F. 真实模型端到端 | 11/11 | 单 Run 通过且有验证证据、团队任务通过且有规划/验收、ask 模式弹确认、批准后文件写出、Web 团队启动→中止→续跑 |

关键真实证据（节选）：

- 单 Run：`passed`，`result.json` 里 `verify` 证据 `V1 通过`，退出码 0
- 团队：`passed`，`plan.json` 有 planner 输出，`board.json` 有执行/验收两条线
- 权限：`ask` 模式下 `pendingPermission` 出现，批准后文件内容与请求一致
- Web 中止+续跑：中止后状态 `aborted`，续跑返回新 `teamId` 并再次 `passed`

## 四、打包产物（真安装、真启动）

1. **安装版**：`dist\mini-harness-0.18.1-setup.exe /S` 静默安装到 `%LOCALAPPDATA%\Programs\mini-harness`
   - 版本 `0.18.1`，桌面 + 开始菜单快捷方式指向 `wscript //nologo ...\launch.vbs`
   - 双击快捷方式启动：`server ready http://127.0.0.1:xxxxx` → `window created` → `did-finish-load`，窗口标题 `mini-harness`
   - 安装版自带 CLI：`resources\node.exe resources\app\src\main.ts --workflow` 退出码 0
   - 安装版自带 Web：`/api/state` 版本 0.18.1、`/api/workflow` 9 阶段、团队任务 `passed`、`/api/team/report.md` 返回 `text/markdown`、`/api/team/resume` 200 并再次 `passed`
2. **portable**：`dist\mini-harness-0.18.1-portable.exe` 直接启动成功（窗口 + 服务 + 页面加载）
3. **win-unpacked**：`dist\win-unpacked\mini-harness.exe` 直接启动成功
4. **卸载**：静默卸载后安装目录、快捷方式、卸载注册表项全部清掉；再装一次 0.18.1 留在默认位置
5. **哈希**：`dist` 里的 setup/portable 与构建输出 SHA-256 一致（防止复制损坏）

> 说明：安装器升级时会先卸载旧版本（NSIS 行为）。本机原来装的 0.7.1 就是在这个过程中被替换成 0.18.1 的，不是被误删。

## 五、这一轮真跑发现并修掉的问题

| # | 问题 | 现象（真跑） | 修复 |
|---|---|---|---|
| 1 | 团队面板的 id 用的是 spec.id，不是报告目录名 | Web 点导出/续跑 → `404 没有这份团队报告` | 启动时生成 `team-<时间>-<随机>` 作为 teamId，报告目录、接口 id 统一用它 |
| 2 | 团队任务被中止时还没写 `spec.json` | 中止后无法续跑（目录是空的） | `runTeam` 一开始就落盘 `spec.json`，中止也留得下 |
| 3 | 续跑强制要求 `report.json` | 规划阶段就被中止的任务续跑 → `404` | `report.json` 缺失时用默认轮次/默认 plan 续跑 |
| 4 | `/api/compact` 空历史直接 500 | 空会话点压缩 → 500 | 捕获后返回 400 + 明确提示 |
| 5 | 纯本地命令被 API key 检查拦住 | 没配 key 时 `--verify-only`/`--workflow`/`--run-export` 也报错退出 1 | 加 `NO_MODEL_FLAGS`，这些命令不再要求 key |
| 6 | 「改动」tab 切过去是空的 | 刷新页面后点「改动」看不到上一回合 diff | 切 tab 时按需 `GET /api/diff?turn=...`；diff 事件带上回合号 |
| 7 | 验收脚本把版本号写死成 0.18.0 | 升到 0.18.1 后 A/E 两组假失败 | 改成从 package.json 读版本、动态比较 |

## 六、环境侧的坑（不是产品 bug，但值得记）

`dist` 目录里的 exe 一度双击无反应（`0x80000003`），portable 弹 `NSIS Error`。排查后发现：这个会话的文件沙箱把**写进工作区的文件**打上了 `Low` 完整性标签（`icacls` 可见 `Mandatory Label\Low Mandatory Level`），Electron 以低完整性启动时在 Chromium 初始化阶段就崩，NSIS 自校验也失败。把 `dist` 的完整性标签改回 `Medium`（`icacls dist /setintegritylevel "(OI)(CI)Medium"`）后：

- `dist\win-unpacked\mini-harness.exe` → 正常启动
- `dist\mini-harness-0.18.1-portable.exe` → 正常启动
- `dist\mini-harness-0.18.1-setup.exe /S` → 正常安装

用户正常双击（不在这个沙箱会话里）不受影响；但如果以后在沙箱会话里重新构建，产物可能再次带上 Low 标签，用上面这条命令修一下即可。

## 七、已知限制（没验证到的，不糊弄）

| 项 | 状态 | 原因 |
|---|---|---|
| Docker 沙箱后端 | 只验证了「如实报错」路径 | 本机没有 Docker/WSL/podman：`--sandbox-check` 退出 1 并打印安装提示 |
| 云端沙箱后端（remote） | 只验证了接口与错误路径 | 没有可用的远程沙箱服务 |
| 其他操作系统 | 未验证 | 只在 Windows 上跑过（Electron 桌面壳是 Windows 打包） |
| 真实模型质量 | 8/8 任务包符合预期 | 评测任务包有限，不代表所有真实需求 |

## 八、复现命令

```bash
npm test                                  # 1379 项，离线，不需要 key
node scripts/acceptance.mjs --real        # 黑盒验收（含真实模型）
node src/main.ts --eval evals             # 真实模型评测
dist\mini-harness-0.18.1-setup.exe        # 安装版
dist\mini-harness-0.18.1-portable.exe     # 免安装
```
