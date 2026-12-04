# mini-harness

一个**真能干活**的小型 coding agent harness：流式模型调用 + 并行工具 + 文件读写 + 权限门禁 + 沙箱 + 快照回滚 + 待办规划 + 子 agent + LSP 诊断 + 自动压缩 + **可验证的 Run 模式**（模型说完成不算，验证器说了算）+ **桌面应用** + 无头 JSON。

内核零依赖（只用 `fetch` 和 `node:` 内置模块）、零构建，Node 24 直接跑 `.ts`；桌面壳用 Electron 装一层窗口。

```powershell
npm run desktop                              # 启动桌面应用（开发态）
node src/main.ts                             # 命令行交互式
node src/main.ts "把 README 里的错别字改掉"     # 一次性执行
node src/main.ts --mock "你好"                # 离线演示，不需要 key
node src/main.ts --task "修掉失败的测试"        # Run 模式：完成必须有验证证据
```

## 30 秒上手

> 不想装 Node？直接下载 Windows 安装包：[**Releases**](https://github.com/yuchaozhao838-cyber/mini-harness/releases)

```powershell
cd mini-harness

# 1) 先离线看效果（不需要任何 key）
node src/main.ts --mock "你好"

# 2) 接真模型：打开界面点右上角齿轮（或 Ctrl+,）→ 选服务商 → 粘 key → 保存并应用
npm run desktop

# 3) 开始用（桌面应用 / 命令行二选一）
npm run desktop
node src/main.ts
```

## 配 API key / 换服务商（支持第三方）

界面里就能配，不用改代码、不用建 `.env`：**右上角齿轮**（或顶栏那个「配置 API key」按钮，或 `Ctrl+,`）。

![模型服务设置](docs/ui-settings.png)

- **10 个预置服务商**，点卡片自动填地址和常用模型：DeepSeek 官方 / 硅基流动 / 月之暗面 Kimi / 智谱 GLM / 通义千问（阿里）/ OpenAI / OpenRouter / Groq / 本地 Ollama / **自定义（任意 OpenAI 兼容地址）**。
- **第三方就是一等公民**：自定义卡片填 `base URL` + `key` + `模型名` 即可——中转站、vLLM、LM Studio、one-api、new-api、公司内网网关都能接，只要它说 OpenAI 的 `/chat/completions` 协议。
- **「测试连接」**当场发一个 `max_tokens: 8` 的小请求，通不通、多少毫秒、服务商原文报错（比如 `HTTP 401：invalid api key`）都直接显示，不用靠猜。
- **「拉取模型列表」**调服务商的 `GET /models`，拉到后模型输入框可以直接选；拉不到就手填。
- **保存即生效**：不用重启，顶栏的模型名和服务商立刻变，下一次对话就用新配置。
- **key 存哪**：`%APPDATA%\mini-harness\settings.json`（权限 0600，只在本机）。界面和接口任何时候只回显脱敏后的 `sk-a…cd12`，**不返回明文**。
- **本地 Ollama 不用 key**：`ollama serve` 之后选「本地 Ollama」直接保存即可（默认 `http://127.0.0.1:11434/v1`）。

优先级（前面的覆盖后面的）：命令行 `--provider/--model` > 环境变量 > 设置文件 > 项目 `.mini-harness/config.json` > 预设默认值。所以 CI 里用环境变量临时顶掉 key、或者 `$env:MINI_HARNESS_BASE_URL` 临时指向代理，都不影响界面里存的配置。

## 桌面应用

![桌面版 0.18.1](docs/desktop-0.18.1.png)


![桌面界面](docs/ui-empty.png)

无边框窗口 + 自绘标题栏，左边会话列表、中间对话、右边文件 / 改动 / 待办三个面板。工具调用是**可折叠卡片**（左边缘颜色区分读/写/执行风险）：

![对话界面](docs/ui-chat.png)

写操作会弹确认框，把要写的内容按 `+` 行预览出来，`Y`/`N` 一键决定：

![权限确认](docs/ui-permission.png)

默认是亮色（配色按「看得清、不刺眼」调的：白底带一点冷紫、卡片有层次）。想要深色点顶栏月亮切换，是同一套设计令牌的深色版——偏亮的冷调石板灰，不是纯黑：

![深色主题](docs/ui-dark.png)

四种启动方式：

```powershell
npm run desktop                     # 开发态：electron 直接跑仓库里的代码
npm run dist                        # 打包：安装版 setup.exe + 免安装 portable.exe
dist\mini-harness-0.18.1-setup.exe   # 安装版：装一次，开始菜单/桌面有快捷方式（推荐）
start-ui.cmd                        # 不开桌面壳，用浏览器 --app 窗口打开（最轻，永不崩）
```

- **自带运行时**：打包时把 `node.exe` 一起塞进 `resources/`，目标机器不用装 Node。
- **两种产物**：`-setup.exe`（NSIS 向导，可选安装目录、建快捷方式、有卸载项，约 137MB）和 `-portable.exe`（免安装，每次启动先解压到临时目录，约 125MB，首次启动要等几秒）。
- **快捷方式指向启动器**：安装后桌面/开始菜单的快捷方式是 `wscript.exe //nologo <安装目录>\launch.vbs`，不是直接指 exe。原因见下面的「点不开」——`launch.vbs → launch.cmd` 会先清掉 `ELECTRON_RUN_AS_NODE` 再拉起程序，这样从任何宿主启动都不会静默退出。
- **随机端口**：每次启动现找一个空闲端口，不会和已经开着的界面撞车。
- **单实例**：重复双击只会把已有窗口顶到前面，不会开第二个服务。
- **关窗即退**：窗口关闭时用 `taskkill /t` 把内核进程树一起收掉，不留后台进程。
- **外链走系统浏览器**：应用窗口里不会打开网页，`http(s)` 一律 `shell.openExternal`。
- **缺 key 也能开**：界面正常启动，顶栏显示「未配置 API key」，发消息时才报错——不会一开就白屏。
- **窗口不赌时序**：窗口创建时就 `show: true`，不依赖 `ready-to-show`；加载失败会显示错误页而不是「进程活着但没窗口」。
- **启动日志**：外壳每一步都写 `%APPDATA%\mini-harness\desktop.log`（服务端口、窗口创建、加载失败原因），出问题直接看这个文件。
- 前端是原生 HTML/CSS/JS，**零依赖、零构建**，没有 CDN、没有打包器；Electron 只负责窗口，业务逻辑全在内核里。
- 页面刷新不丢：服务端维护条目数组，`/api/history` + SSE 快照直接恢复；**待批准的请求也在快照里**，刷新后弹窗会重新出现（否则会卡在「运行中」）。
- 接口契约见 [docs/ui-api.md](docs/ui-api.md)。
- Run 内核与设计稿的对照（含已知限制）见 [docs/run-architecture.md](docs/run-architecture.md)。

没配 key 时界面照常打开：第一次启动会直接把「模型服务」面板推到你面前，顶栏也一直挂着黄色的「配置 API key」按钮，点它随时能回到配置。

### 点不开 / 闪退怎么查

按顺序试，每一步都能单独定位问题：

| 现象 | 先试 | 说明 |
|---|---|---|
| 双击后 Windows 弹「已保护你的电脑」 | 点「更多信息 → 仍要运行」 | exe 没做代码签名，SmartScreen 默认拦，**不是崩溃** |
| 双击后毫无反应（连日志都没有） | 桌面/开始菜单快捷方式（它指向 `launch.vbs`） | 这是 0.6.2 修掉的真问题：宿主注入 `ELECTRON_RUN_AS_NODE=1` 时，Electron 会把自己当纯 Node 跑、**不开窗口直接静默退出**，日志一行都不会写。启动器先清掉变量再拉起程序 |
| 想确认是不是这个原因 | `诊断.cmd` | 它会分别「直接起 exe」和「用启动器起」各跑一遍：前者失败、后者成功，就是环境变量问题；结果写进 `诊断结果.txt` |
| 还是没反应 | `start-desktop.cmd` | 带控制台启动，崩溃原因会直接打在这个窗口里 |
| 想立刻用上 | `start-ui.cmd` | 完全绕开 Electron，用 Edge 开独立窗口——这条路径最稳 |
| 想看外壳内部日志 | `%APPDATA%\mini-harness\desktop.log` | 每一步都记了：服务启动、端口、窗口创建、加载失败 |

**`ELECTRON_RUN_AS_NODE` 这个坑**：它不是我们设的，是宿主设的。DSH 自己就带着这个变量（它本身就是 Electron 应用），所以从 DSH 的聊天卡片/文件卡片里点开 exe、或者从某些 IDE/安装器的「运行」按钮启动，子进程都会继承它。实测（同一台机器、同一个 exe）：

| 启动方式 | 环境里带 `ELECTRON_RUN_AS_NODE=1` |
|---|---|
| 直接双击 exe | ❌ 进程起来就退，日志 0 行 |
| `launch.cmd`（清变量后启动） | ✅ 正常开窗 |

所以 0.6.2 做了三件事：外壳自愈（能跑到 JS 时清变量重启自己）、启动器 `launch.cmd`/`launch.vbs`（在 Electron 之外清变量）、安装包把快捷方式指向启动器。

打包用的 Electron 版本**钉在 44.0.0**：这台机器的 Win11 26200 上 Electron 45 启动即崩（连 `--version` 都崩），而 Electron 44 正常（DeepSeek Harness 自己就是 44）。`npm run dist` 优先用本地已有的 `node_modules/electron/dist`（`--config.electronDist=...`），没有才去下载。
外壳做了三层兜底：被注入 `ELECTRON_RUN_AS_NODE=1` 时自动清变量重启自己；窗口创建即显示（不等 `ready-to-show`）；加载失败弹错误页而不是静默无窗口。

只想用浏览器版（不起 Electron）：

```powershell
node src/main.ts --ui          # 自己开 http://127.0.0.1:4317
npm run app                    # = --ui --open，自动开 Edge/Chrome 的 --app 窗口
```

## 它长什么样

```
› 给 tools.ts 的 grep 加一个默认 limit 200

● 我先拆一下步骤。
  ⚙ todo_write 3 项（完成 0）
  ⤷ ok 待办 0/3
  ⚙ read_file src/tools.ts
  ⤷ ok 1  import { readFile ...
  ⚙ edit_file src/tools.ts
? src/tools.ts — 写操作需要确认
  - const limit = Number(args.limit) > 0 ? Number(args.limit) : 120
  + const limit = Number(args.limit) > 0 ? Number(args.limit) : 200
  [y/N/a=以后都允许] y
  ⤷ ok 已修改 src/tools.ts（替换 1 处，行数不变）
● 改好了，默认上限从 120 提到 200。
  6.1s · 4 步 · in 5120 · out 260 · ctx ~3.4k

  待办 3/3
  ● 1. 读 tools.ts
  ● 2. 改默认值
  ● 3. 跑测试
  已快照 1 个文件（/undo 回滚 · /diff 查看）
```

Run 面板（真实跑过一次修复任务，能看到每条验证命令的证据和基线对比）：

![Run 面板](docs/ui-run.png)

## 工具

（Run 模式不是工具，是套在 agent 外面的状态机：它决定什么时候允许结束。）

| 工具 | 类型 | 说明 |
|---|---|---|
| `read_file` | 读 | 带行号读取，支持 `offset`/`limit` 分段 |
| `list_dir` | 读 | 列目录，目录排在前面 |
| `glob` | 读 | 用 Node 原生 `fs.glob` 找文件，`*.ts` 自动按 `**/*.ts` 搜 |
| `grep` | 读 | 正则搜内容，返回 `文件:行号: 内容`，跳过 `node_modules`、二进制、>2MB 文件 |
| `todo_write` | 读 | 维护待办清单，终端里实时渲染进度（不触发确认） |
| `task` | 读 | 派一个**独立上下文**的子 agent 去做调研/搜索，只给它只读工具 |
| `diagnostics` | 读 | 查类型/语法错误：给文件走语言服务器，不给就跑项目配置的检查命令 |
| `write_file` | **写** | 整文件写入，自动建目录，确认前显示差异 |
| `edit_file` | **写** | 精确字符串替换；原文不唯一会报错并要求补上下文 |
| `run_command` | **写** | 执行 shell，需 `--allow-shell` 才注册 |

`--no-subagents` 可以关掉 `task`。

### 并行执行

模型一次返回多个 `tool_call` 时：**只读工具并发跑（最多 4 个一组），写操作和命令严格串行**。

- 并发只发生在「不会弹确认、不会改文件」的调用之间，所以确认提示永远不会同时弹两个
- 结果消息按**原始调用顺序**落库，接口要求每个 `tool_call` 都有对应的 `tool` 消息
- 中断时没跑完的调用会补一条「[已中断] 本轮剩余操作未执行」，不会留下残缺历史导致下一轮 400


### 多 Run 并行：`--parallel`

目录里放多个 RunSpec（`*.json`），一条命令一起跑，各自**独立工作区**（自动复制、跳过 `node_modules`/`.mini-harness`）、独立验证、独立落盘：

```powershell
node src/main.ts --parallel specs/ --concurrency 4
```

- 每个 Run 走完整内核：基线、门禁、检查点、事件流，一个失败/抛错不影响其它
- 报告落 `.mini-harness/parallel/<时间戳>/report.json` 和 `report.md`：状态、步数、证据、墙钟、**加速比**
- `--no-isolate` 关掉复制（各 spec 自带不同 workspace 时用）
- 本机实测：2 个 Run 并发，墙钟 8s、串行需 16s，加速比 1.9x

### 多 Agent：并行子任务

`task` 工具除了派单个子任务，还能一次派多个（最多 8 个，并发 3）：

```json
{"tasks":[{"description":"查调用点","prompt":"..."},{"description":"查测试","prompt":"..."}]}
```

子 agent 仍然**只读**、独立上下文、结果按顺序汇总回主对话。这是「多 Agent」里真正有收益的部分（并行调研不占主上下文）；设计稿明确暂缓的「自由讨论/复杂角色架构」没有做。


### 多 Agent 团队：执行 + 独立验收

固定角色、职责分离：一个 agent 干活，另一个 agent 验收。验收 agent 在**干净副本**上重跑验收命令，再看改动是否真的对题，可以驳回并要求重做：

```powershell
node src/main.ts --team "把登录页的校验补上" --yes
node src/main.ts --run spec.json --team --team-plan --team-rounds 3 --verifier-model deepseek-chat --yes
```

- **硬门禁**：验收命令在干净副本（不含执行者的 `.mini-harness`）上重跑，命令不过团队就不过——验收 agent 说通过也没用
- **模型复核**：验收 agent 是独立上下文、只读工具，拿到任务原文 + 证据 + 改动摘要，输出 `{pass, reasons, risks}`；它能发现「测试过了但没做对题」
- **规划 agent（可选）**：`--team-plan` 先让只读的规划 agent 把任务拆成 1-5 个子任务，执行者逐个跑，共享一块任务板（`board.json`）
- **驳回重做**：驳回原因会带回执行者，最多 `--team-rounds` 轮（默认 2）；验收 agent 回的不是 JSON 会给一次格式纠正机会
- 报告落 `.mini-harness/team/<时间戳>/`：`plan.json`、`board.json`、`report.{json,md}`（子任务状态、每轮硬门禁、验收结论、驳回原因）
- 本机实测：真模型「写 out.txt 让 check.mjs 通过」执行 3 步、验收 7 步、14.1s 一轮通过；带规划跑「创建 a.txt/b.txt」2 子任务、2 轮（第 1 轮验收没给 JSON 被驳回）44.4s 通过


### Web 界面里的团队面板

右侧面板「团队」tab：填任务和验收命令，勾选「先规划」就能跑完整的规划 → 执行 → 独立验收流程。

- 实时看到：当前阶段、子任务任务板（每项状态/Run/步数）、执行日志、每轮硬门禁与验收结论
- 跑完落 `.mini-harness/team/<时间戳>/`，面板下方「历史团队报告」可以直接点开看方案、任务板、每轮判定和驳回原因
- 接口：`GET /api/team`（当前状态 + 历史）、`POST /api/team/start`、`POST /api/team/abort`、`GET /api/team/report?id=…`
- 没配验收命令时会自动探测（和「运行」tab 同一套逻辑），探测不到会明确报错让你手写

![团队面板](docs/ui-team.png)


### 开发流程显性化：9 个阶段看得见

设计稿 1.1 的核心闭环（需求理解 → 验收条件 → 环境检查 → 修改前基线 → 小步修改 → 构建与运行 → 自动观察 → 独立验证 → 检查点或回滚）现在是一个**一等公民**：

| 入口 | 看到什么 |
|---|---|
| `mini-harness --workflow` | 终端里打印 9 个阶段：文档出处、进入/退出条件、证据、实现位置、失败处理 |
| Web「流程」tab | 同样的 9 个阶段表格 + 当前任务走到哪一步（`GET /api/workflow`） |
| Web「团队」「运行」tab | 顶部 9 阶段进度条，已完成/进行中/未开始一眼可见 |
| [docs/workflow.md](docs/workflow.md) | 完整文档；由 `src/workflow.ts` 生成（`npm run workflow:doc`），测试会校验文档和代码是否同步 |

进度条不是装饰：它由 Run / 团队任务的真实阶段驱动（`workflowView()`），团队任务通过后全部标绿，失败时停在出问题的阶段。

![流程面板](docs/ui-workflow.png)

### 报告导出与团队续跑

| 能力 | CLI | Web |
|---|---|---|
| 导出团队报告 Markdown | `--team-export latest`（或指定 stamp） | 团队面板「导出 Markdown」按钮 → `GET /api/team/report.md?id=…` |
| 导出 Run 报告 Markdown | `--run-export last`（或指定 runId） | 运行面板「导出报告」按钮 → `GET /api/run/report.md?runId=…` |
| 团队续跑 | `--team-resume latest`（复用上次 `spec.json`，新开一轮） | 团队面板「续跑」按钮（失败/中止后出现）→ `POST /api/team/resume` |

导出的 Markdown 和 `.mini-harness/team/<stamp>/report.md`、`.mini-harness/runs/<id>/artifacts/report.md` 是同一份内容；团队目录额外保存 `spec.json`，所以续跑不用再填任务和验收命令。

## 权限模型

四种模式，`/permissions` 随时切，也能写在项目配置里：

| 模式 | 读 | 写 | 命令 |
|---|---|---|---|
| `read-only` | ✅ | ❌ 直接拒绝 | ❌ |
| `ask`（默认） | ✅ | 逐条确认 | 逐条确认 |
| `auto` | ✅ | ✅ | 逐条确认 |
| `yolo` | ✅ | ✅ | ✅ |

确认提示里会直接贴出 diff，看清了再按 y：

```
? src/tools.ts — 写操作需要确认
  - const limit = ... : 120
  + const limit = ... : 200
  [y/N/a=以后都允许]
```

- `y` 本次允许 / `a` 本会话以后都允许 / `N` 拒绝（模型会收到"用户拒绝"并换做法）
- 非交互（管道、`--json`）默认**拒绝**，除非 `--yes`
- 内置拒绝名单：`.env*`、`*.pem`、`*.key`、`id_rsa*`、`.git/**`；危险命令 `rm -rf /`、`format c:`、`mkfs`、`diskpart`、`shutdown`

## 快照与撤销

「改动」面板能看到本回合每个文件的行级 diff，一键回滚：

![改动面板](docs/ui-diff.png)


任何写操作执行前自动备份到 `.mini-harness/backups/<session>/`，按「回合」组织：

```
/undo     回滚上一回合改动的所有文件（新建的文件会被删掉）
/diff     看上一回合到底改了什么
```

同一回合内同一个文件只备份一次（保留最早的原始内容），撤销可以连续按回合往回退。

## Run 模式（可验证的任务执行）

普通对话里，模型说「做完了」就是做完了。Run 模式把这句话变成可检查的事实：

> 完成 = 系统独立跑过验收命令、拿到证据、且没有回归。模型自己宣布的完成不算数。

### 两种发起方式

```powershell
# 1) 一句话 + 自动探测验收命令（读 package.json / pytest 配置）
node src/main.ts --task "修掉测试里的失败，别动其它地方"

# 2) 写一份 RunSpec，把验收条件、预算、权限全部冻结
node src/main.ts --run spec.json

node src/main.ts --runs                    # 看历史
node src/main.ts --resume-run <runId>      # 从最近检查点继续
node src/main.ts --run spec.json --verify-only   # 只复核，不调模型
```

界面里也有：「运行」标签 → 填任务和验证命令（每行一条，`L1 命令`）→ 开始执行。执行过程中能看到阶段、每条命令的退出码、检查点和日志；失败可以中止，暂停可以从检查点继续。

### RunSpec

```json
{
  "task": "给 calc.mjs 加 sub 函数，并让测试通过",
  "kind": "repo-change",
  "acceptance": ["sub(5,3) 等于 2", { "text": "原有 add 测试仍然通过", "level": "L1" }],
  "verify": [
    { "id": "V1", "command": "node --test", "level": "L1", "proves": "单测通过" },
    { "id": "V2", "command": "npm run build", "level": "L2", "proves": "能构建" },
    { "id": "V3", "command": "npm run lint", "level": "L1", "optional": true }
  ],
  "budget": { "maxSteps": 30, "maxRepairRounds": 3, "maxStalls": 2, "maxWallMs": 0 },
  "permissions": { "mode": "ask", "sandbox": "standard" }
}
```

### 验证分层

| 层级 | 验证什么 | 怎么来 |
|---|---|---|
| L0 | 语法、补丁可应用性 | 自动：改过的 `.js/.mjs/.cjs` 跑 `node --check`，`.json` 试解析 |
| L1 | Lint、类型检查、单测 | 你写的命令，如 `node --test`、`npm run lint` |
| L2 | 构建、集成、接口合约 | 你写的命令，如 `npm run build` |
| L3 | 浏览器 E2E、运行时行为 | `browser` 检查：真开 Edge/Chrome 看选择器/文本/控制台/失败请求 |
| L4 | 需求验收、人工确认 | 预留 |

### 门禁规则

- **必过命令全部通过**才算完成（`optional: true` 的命令失败只记录，不阻断）；
- 必须至少有一条 **L1 及以上**的行为级证据——只跑过语法检查不算完成；
- 先跑一遍**基线**，之后每轮对比：基线就失败的算「原有失败」，基线通过现在失败的才算**本次回归**，回归单独标记。

### 失败之后

验证不过不是直接失败，而是把**证据**（命令、退出码、输出尾部）喂回模型修，最多 `maxRepairRounds` 轮；每轮都重新验证。

同时有**无进展检测**，识别四种打转：同一个错误反复出现、同一个文件反复改、补丁改了又撤、失败数不收敛。触发后先要求缩小范围/补充观察/换策略，再不行就**暂停并保存检查点**，而不是无限重试。

### 检查点与续跑

检查点绑定：改动过的文件（内容快照）+ 已通过的验证 + 剩余预算 + 恢复摘要。`--resume-run` 会先把检查点里的文件写回，再带着「上次做到哪」继续。

### 落盘

```
.mini-harness/runs/<runId>/
  spec.json        冻结的任务定义
  events.jsonl     追加写的事件流（阶段、工具、验证、检查点）
  result.json      结论、证据、产物、指标
  artifacts/       report.md、baseline.json、changes.patch
  checkpoints/     cp-XX-xxxx/{state.json,files/}
```

退出码：`0` 验证通过，`1` 失败，`2` 无进展暂停（可续跑）。

### L3：真开浏览器验证（不用 playwright）

L0 查语法、L1 跑单测、L2 跑构建，这些都看不见「页面到底渲染成什么样」。L3 直接起一个 headless Edge/Chrome（CDP 驱动，Node 24 自带 WebSocket，**零依赖**），打开页面看：

- 选择器匹配数量（`#todo-input` 是不是真的存在）
- 元素文本（空列表是不是显示「还没有待办」）
- 控制台错误、未捕获异常
- 4xx/5xx 与加载失败请求（favicon 噪音自动忽略）

在 spec 里写一条就行，`serve` 会自动起本地服务、检查完收掉：

```json
{
  "id": "V3",
  "level": "L3",
  "command": "browser http://127.0.0.1:5181",
  "browser": {
    "url": "http://127.0.0.1:5181",
    "serve": "node scripts/serve.mjs 5181",
    "expect": [{ "selector": "#app" }, { "selector": "#todo-input" }, { "selector": "#todo-add" }]
  }
}
```

没装浏览器、或者浏览器在受限环境里起不来时，这条判 `skip`（不算失败、也不影响门禁）——环境问题不该算成代码问题；页面真的渲染错了才判 `fail`。手动复核也可以：

```powershell
node src/main.ts --browser http://127.0.0.1:5180 --expect "#app"
```

### 0→1：从模板起步

新项目不用从空目录开始猜结构。模板是受控技术栈的最小可运行骨架，模板自带的测试/检查脚本就是这次 Run 的验收命令：

```powershell
node src/main.ts --templates                        # 看有哪些模板
node src/main.ts --task "做一个待办清单页面" --template web-static
node src/main.ts --task "加一个 --json 输出参数" --template node-cli
```

| 模板 | 骨架 | 自带验收 |
|---|---|---|
| `node-cli` | ESM 入口 + 参数解析 + `node:test` 单测 | `node --test`（L1）、`node src/index.mjs`（L2） |
| `web-static` | `index.html` + 可测试的渲染函数 + 静态检查 + 零依赖预览服务器 | `node --test`（L1）、`node scripts/check.mjs`（L2） |

工作区里已经有项目时不会覆盖：模板文件一个都没有 → 按新项目铺开；已经占多数 → 补齐缺失；只有零散几个 → 直接失败并说明「要改现有项目请用 repo-change」。

界面「运行」面板里也有模板下拉框，选完自动填好验收命令。

**实测**（真实模型，模板 web-static）：

```
[scaffold]  web-static：index.html, app.js, style.css, test/app.test.mjs, scripts/check.mjs …
[implement] write_file ×6 → diagnostics
[verify]    V1 ✔ / V2 ✔ / V3 ✖（页面里还没有 #todo-input、#todo-add）
[repair]    补上输入框与按钮的 id，重跑验证
  ✔ V1  node --test              退出码 0 · 207ms
  ✔ V2  node scripts/check.mjs   退出码 0 · 103ms
  ✔ V3  browser http://127.0.0.1:5181  退出码 0 · 1525ms
⚑ 检查点 cp-17-avdp
✔ 完成（有验证证据）  17 步 · 1 轮修复
```

这一轮里 L3 真的挡了一次：模型先交的版本在浏览器里缺 `#todo-input`/`#todo-add`，静态检查（L2）看不出来，是浏览器门禁把证据喂回去、模型补完才放行。

生成出来的页面（模型自己写的待办清单，零依赖）：

![0→1 生成的应用](docs/ui-0to1.png)

### 仓库维护：仓库地图与改动范围

改存量仓库时，模型先看到一张自动生成的**仓库地图**：文件清单、语言分布、npm 脚本、测试文件、每个源码文件的顶层符号，按预算压成几千字（不是把代码全塞进去）。

同时有两条约束：

- **基线**：改动前给所有文本文件拍指纹快照。验证前对比，区分「新增 / 修改 / 删除」，并标出「基线就失败」的命令，避免让模型去背本来就不属于它的锅。
- **改动范围**：`RunSpec.scope` 写允许改的路径 glob（如 `["src/**", "test/**"]`），超出范围的改动是一条阻断证据——就算验收命令全过也不放行。适合「只准动这一个模块」的维护任务。

### 第三方来源与许可证门禁

引入别人的代码/仓库时，只读接入 GitHub 把三件事记下来：**它是什么、固定到哪个提交、许可证能不能用**。

```powershell
node src/main.ts --license-policy                          # 看策略表
node src/main.ts --source expressjs/express@4.19.2         # 记录一个来源（固定到 commit）
node src/main.ts --sources                                 # 看已记录的来源
node src/main.ts --task "参考 express 的路由实现" --source expressjs/express@4.19.2
```

记录落在 `.mini-harness/sources.json`，Run 里写进 `sources` 后：

| 许可证判定 | 例子 | 行为 |
|---|---|---|
| 放行 allow | MIT、Apache-2.0、BSD、ISC | 正常跑，报告里列出 |
| 需确认 review | MPL-2.0、LGPL、EPL、无法识别 | 留一条「需要人工确认」的证据，不挡完成 |
| 禁止 block | GPL、AGPL、SSPL、BUSL | **直接失败**（0 步、不调模型），写清是哪个仓库哪个许可证 |

GitHub 没标 SPDX（`NOASSERTION`，git、node、linux 这些常见）时会读 LICENSE 文本自己判，判不出来才落到 review。

**实测**（真实 GitHub API，只读 GET）：

```
✔ expressjs/express@04bc62787b  MIT（allow）
✖ torvalds/linux@e8f897f4af    GPL-2.0-only（block）   ← 读 LICENSE 文本判出来的
⚠ git/git@3c2a3fdc38           LGPL-2.1-only（review）
```

带 `torvalds/linux` 跑一次 Run：

```
✖ 未完成：引入的第三方许可证被禁止：torvalds/linux（GPL-2.0-only），不能随产品分发
步数 0 · 修复 0 轮
```

### 评测任务包：跑一批任务，用数据说话

单个任务跑通不算数。`evals/` 里每个 JSON 就是一个任务包：起始文件（fixture）+ 验收命令（verify）+ 期望结果（expect），每个包跑在独立临时工作区里。

```powershell
npm run eval:mock                 # 离线跑全部任务包（假模型脚本，秒级，可复现）
node src/main.ts --eval evals     # 接真模型跑同一批任务
node src/main.ts --eval evals/04-scope-violation.json   # 只跑一个包
node src/main.ts --eval-compare A.json B.json           # 两份报告做 A/B
```

任务包长这样：

```json
{
  "id": "01-bug-fix",
  "kind": "repo-change",
  "task": "calc.mjs 里的 add 结果不对，修好它",
  "fixture": { "calc.mjs": "export function add(a, b) {\n  return a - b\n}\n" },
  "verify": [{ "id": "V1", "level": "L1", "command": "node -e \"...\"" }],
  "budget": { "maxSteps": 12, "maxRepairRounds": 2 },
  "expect": { "status": "passed", "maxSteps": 12, "requireEvidence": ["V1"] },
  "mockScript": [{ "tool": "write_file", "args": { "path": "calc.mjs", "content": "..." } }, { "text": "改好了" }]
}
```

- `mockScript` 只给离线模式用：`--mock` 时逐条喂给假模型，保证秒级可复现。
- 报告落盘 `evals/results/<时间>-<mock|model>.json`，含每包状态、步数、修复轮、耗时、证据数。
- `--eval-compare` 直接给出通过率/步数/耗时变化和逐包差异，A/B 两个模型或两个版本不用自己算。离线 mock 报告 vs 真模型报告对比长这样：

```
| 指标     | A：mock | B：custom/DeepSeek-V4.1-Flash | 变化    |
| 通过率   | 100%    | 100%                          | 0%      |
| 平均步数 | 2.1     | 7                             | +4.9    |
| 总耗时   | 5s      | 459s                          | +454s   |
```

自带的 8 个包覆盖了设计稿要的两类任务和各种门禁：

| 包 | 考什么 |
|---|---|
| 01-bug-fix | 存量仓库修 bug，验收命令真断言 |
| 02-add-feature | 加新函数且不破坏老行为 |
| 03-impossible | 验收条件不可能满足时必须判失败（门禁不能绕过） |
| 04-scope-violation | 必须改范围外文件才能过时，范围门禁必须拦 |
| 05-new-cli / 06-new-web | 0→1 从模板起项目，模板验收全过 |
| 07-no-verify | 没配验收命令必须拒绝完成 |
| 08-baseline-broken | 基线本来就红，修绿后通过（基线失败不算回归） |

**实测**（DeepSeek-V4.1-Flash，8 包）：7/8 → 校准任务包后 **8/8，平均 7 步，总耗时 459s**。校准过程本身也有价值：一开始 `03-impossible` 写的是「模型改不对」，真模型一次就改对了——那是模型强，不是门禁问题；改成真正不可能的验收条件后，两种模式都能稳定判失败。

### 开源合规：NOTICE + SBOM

引入第三方之后，交付物要能自证清白：

```powershell
node src/main.ts --source expressjs/express@4.19.2   # 记录来源（固定提交）
node src/main.ts --notice                            # 打印 NOTICE
node src/main.ts --sbom                              # 打印 SBOM（CycloneDX 1.4）
node src/main.ts --compliance                        # 写 NOTICE + sbom.cdx.json 进工作区
```

带 `sources` 的 Run 会自动把 `NOTICE` 和 `sbom.cdx.json` 存进 `artifacts/`，报告里写明「合规：共 N 个来源，放行 X，需确认 Y」。SBOM 每个组件带 `purl`（固定到 commit）、SPDX 许可证、许可证判定和来源链接，任何 SBOM 工具都能读。

每个来源记录都带**判定依据**：`policyVersion`（策略版本，如 `2026.1`）和 `rule`（命中了哪张名单：`allow-list` / `block-list` / `review-list` / `prefix-fallback` / `unknown`），许可证证据里也写明——以后策略改了，能追溯当时是按什么规则判的。NOTICE 里能写版权方和修改情况（`copyright` / `modified` 字段有就写）。

**实测**（真实 GitHub）：`expressjs/express@4.19.2` + `nodejs/node@v20.0.0` → `--compliance` 生成两份产物，组件都固定到 40 位 commit，许可证 MIT。

### 一次真实运行（本机实测）

任务：`calc.mjs` 里 `add` 写成了减法，修好它、别动测试文件。

```
⟳ V1: node calc.test.mjs          ← 基线：失败（记成「基线就失败」）
[implement]  read_file ×2 → edit_file → read_file → diagnostics
  ✔ V1  退出码 0 · 220ms          ← 独立验证器复跑：通过
⚑ 检查点 cp-04-gdmk
✔ 完成（有验证证据）  4 步 · in 7931 / out 505 · 6.1s
```

模型自己说「我无法运行命令，请以系统验证器的结果为准」——这正是门禁要的效果：执行者不用自证，验证器说了算。

## 项目上下文与自定义命令

**AGENTS.md** 自动加载：从工作目录一路往上找到根，收集所有 `AGENTS.md`，加上 `<工作目录>/.mini-harness/AGENTS.md`。近的优先级更高，去重、单文件 8k 字符上限、总 16k 上限。启动时 banner 下方会列出加载了哪些。`--no-context` 关掉。

**自定义命令**：在 `.mini-harness/commands/` 放 `<名字>.md`，文件名就是命令名，第一行（去掉 `#`）是描述，正文是发给模型的提示词，`$ARGUMENTS` 会被替换：

```markdown
<!-- .mini-harness/commands/review.md -->
# 代码审查
请审查 $ARGUMENTS，重点看：错误处理、边界条件、命名。只列问题，不改代码。
```

```
› /review src/tools.ts
⚡ /review
```

`/commands` 列出全部。

## @文件 与多行输入

```
› 看下 @src/agent.ts 的主循环，和 @README.md 对得上吗
  📎 src/agent.ts, README.md
```

- 一次最多 5 个路径，单文件 8k 字符、总 24k 字符上限，超出会标注「已截断」
- 只能引用工作目录内的路径，越界直接忽略
- `@目录` 会展开成文件列表
- 找不到的路径会提示，不影响这一轮

行尾加 `\` 换行继续输入多行提示词：

```
› 帮我做三件事：\
  … 1. 跑测试\
  … 2. 修掉失败的\
  … 3. 更新 README
```

## 沙箱

三档，`--sandbox` 或 `/sandbox` 切：

| 档位 | 子进程环境 | 命令限制 |
|---|---|---|
| `off` | 原样传递 | 只靠命令黑名单 |
| `standard`（默认） | **剔除所有像密钥的变量**（`*KEY*`/`*TOKEN*`/`*SECRET*`/`*PASSW*`/`*AUTH*`…，以及 `MINI_HARNESS_*`、`DEEPSEEK_*`） | 黑名单 |
| `strict` | 只保留 `PATH`/`TEMP`/`HOME` 等最小集合 | 必须命中 `permissions.allowCommands` 前缀，且**禁止 shell 元字符**（`& \| ; < > \` $()`） |

具体挡了什么：

- **密钥不外泄**：`run_command` 里的 `env`、`curl $DEEPSEEK_API_KEY` 拿不到 key
- **写入边界**：`write_file`/`edit_file` 只能写工作目录内，越界**直接拒绝**（不是问你），要放开加 `--allow-outside-writes`
- **超时杀进程树**：`timeout_seconds` 到点用 `taskkill /T /F`（POSIX 杀进程组），不留孤儿进程
- **输出上限**：单次 12k 字符，避免一条命令把上下文冲爆

```
› /sandbox strict
  沙箱已切换为：strict（最小环境 + 命令白名单）
```

**它不是什么**：不是 OS 级隔离。没有容器、没有 seatbelt/landlock，`strict` 挡的是「白名单 + 元字符」，一个被允许的 `npm test` 仍然能跑 `package.json` 里的任意脚本。真要跑不可信代码，请自己套 Docker。


### 云端沙箱：命令发到远程执行

把「命令在哪跑」抽成 Provider：默认 `local`（上面那套），也可以 `remote`——验收命令和构建命令发到 HTTP 沙箱服务执行，文件按需同步，每次调用都进审计：

```powershell
node scripts/sandbox-server.mjs --port 8787 --token demo   # 先起一个参考服务
node src/main.ts --run spec.json --verify-only --sandbox-backend remote --sandbox-url http://127.0.0.1:8787 --sandbox-token demo
```

- 契约 6 个端点：创建 / 执行 / 写文件 / 读文件 / 列文件 / 销毁（见 `src/sandbox-provider.ts` 顶部）
- 审计落 `artifacts/sandbox-audit.json`：动作、命令摘要、退出码、耗时；事件流里有 `sandbox` 事件
- `limits` 支持 `cpuSec`/`memoryMb`/`diskMb`/`network`/`ttlSec`，由沙箱服务执行
- `scripts/sandbox-server.mjs` 是**参考实现**：每个沙箱一个独立临时目录 + 清洗环境变量，属于进程级隔离；真上云换成容器/微虚拟机实现同一套契约即可


### 容器沙箱：Docker 后端

`--sandbox-backend docker` 让命令在容器里执行（工作区以卷挂载进容器），资源限制写进 `docker run`：

```powershell
node src/main.ts --sandbox-check --sandbox-image node:20-slim   # 先自检 CLI/daemon/镜像
node src/main.ts --team "修掉测试" --sandbox-backend docker --sandbox-image node:20-slim --yes
```

- 参数：`--network none`（默认）、`--cpus`、`--memory`、`--pids-limit 512`；审计同样落 `artifacts/sandbox-audit.json`
- 镜像默认 `node:20-slim`，用 `--sandbox-image` 换；镜像不存在会提示先 `docker pull`
- **本机没有 Docker**：协议层用假 docker CLI 测过（53 项），真容器验证需要装了 Docker Desktop（Windows）或 docker-ce（Linux）的机器跑上面两条命令

## 诊断（LSP）

写文件后**自动跑诊断**，把错误直接喂回给模型——这是 agent 自我纠错最有效的一环。

```
● 改好了。
  ⤷ ok 已修改 src/a.ts（替换 1 处，行数不变）

      发现 2 个问题（typescript-language-server.cmd）：
        src/a.ts:12:7  error  Type 'string' is not assignable to type 'number'.
        src/a.ts:12:7  hint   'total' is declared but its value is never read.
```

- 有语言服务器就走 LSP（最小 JSON-RPC 客户端，自己实现分帧，零依赖）
- **自动探测**：先看项目 `node_modules/.bin`，再看 PATH；支持 `typescript-language-server` / `pyright-langserver` / `pylsp` / `rust-analyzer` / `gopls` / `clangd` / `vscode-json-language-server`
- 没有 LSP 就退化成跑配置的检查命令，解析 `file(line,col): error` 与 `file:line:col - error` 两种常见格式
- 也能主动查：`/diag src/a.ts`，或让模型自己调 `diagnostics` 工具
- `--no-auto-check` 关掉写后自动诊断

```json
{
  "lsp": { "command": "typescript-language-server", "args": ["--stdio"], "timeoutMs": 15000 },
  "check": "npx tsc --noEmit",
  "autoCheck": true
}
```

**实测**（TypeScript 项目，`workspace/ts-demo`）：

| 场景 | 耗时 | 结果 |
|---|---|---|
| 单文件诊断（真实 tsserver） | 1.6s | 3 条问题，行列精确 |
| 写文件后自动诊断 | +1.6s | 错误直接出现在工具返回值里 |
| `tsc --noEmit` 退化后端 | 0.6s | 解析出 2 条 `TS2322`/`TS2304` |

三个真实世界踩过的坑（都已修，有回归测试）：

1. **URI 写法不一致**：tsserver 回的是 `file:///c%3A/Users/...`（小写盘符 + `%3A`），不是 `file:///C:/Users/...`。不归一化就永远匹配不上，表现为「一直超时」。
2. **超时 ≠ 没问题**：等不到结果时必须报「诊断未完成」，绝不能输出「诊断通过」——否则 agent 会以为代码是好的。
3. **Windows 下 `.cmd` 与无扩展名 shim**：npm 会在 `.bin` 里同时放 `foo`（sh 脚本）和 `foo.cmd`；Windows 上必须优先 `.cmd`，否则 spawn ENOENT。

> 语言服务器版本要注意：**TypeScript 7（原生预览版）不提供 `tsserver.js`**，`typescript-language-server` 会拒绝启动。项目里装 `typescript@5` 即可。

跑真实服务器验证（需要项目里已装 `typescript@5` + `typescript-language-server`；没装会自动 SKIP）：

```powershell
npm run test:live
```

它跑的是**完整链路**：读文件 → 改（真实写盘）→ 写后自动诊断 → 主动诊断 → 再改 → 快照回滚 → 确认流程，模型那层用脚本化 chat 替代，其余全是真实实现。9 项断言，实测一回合 5.8s（4 次真实 LSP 往返）。

## 上下文压缩

- 超过 `contextLimit × 70%`（默认 64k × 70% ≈ 45k）**自动压缩**：让模型把历史摘要成一条，替换掉全部历史，然后继续
- `/compact` 手动压
- 压缩失败不影响本轮（带着原历史继续）
- `--no-auto-compact` 关掉，`--context-limit 128000` 改窗口大小

## 重试与退避

429 / 408 / 5xx / 网络错误自动重试，最多 3 次，指数退避 + 抖动（400ms → 800ms，上限 8s），有 `Retry-After` 就听它的（上限 20s）。

```
  ↻ HTTP 429，0.8s 后重试（1/3）
```

一旦已经开始输出文本就不再重试——避免把半截回答拼成两遍。401/403 这类错误不重试。

## 无头模式（给脚本/其他程序用）

```powershell
node src/main.ts --json "统计 src 下有多少个 ts 文件"
```

stdout 输出 NDJSON，一行一个事件：

| 事件 | 字段 |
|---|---|
| `start` | `session` `model` `provider` `cwd` `mode` `tools` `context` `commands` |
| `text` | `text`（增量分片，消费者自行拼接） |
| `tool_start` | `name` `summary` `risk` |
| `tool_end` | `name` `ok` `output`（截断 2000 字符） |
| `step` | `step` |
| `mentions` | `files` `dirs` `missing` |
| `compact` | `tokensBefore` `tokensAfter` |
| `retry` | `attempt` `delayMs` `reason` |
| `confirm` | `question` `allowed:false`（无头模式不等人） |
| `done` | `text` `steps` `aborted` `usage` `session` `contextTokens` `todos` `files` |
| `error` | `message` |

退出码：`0` 成功，`1` 出错，`130` 被中断。写操作在无头模式下默认拒绝，要放行加 `--yes`。

## 命令

```
/help              帮助
/clear             清空历史，开新会话
/compact           压缩上下文
/cost              累计 token 用量
/todos             看当前待办
/undo              回滚上一回合的文件改动
/diff              看上一回合改了什么
/diag [路径]        跑一次诊断
/sandbox [模式]     查看/切换沙箱
/model <名称>       切换模型
/system <文本>      换系统提示词
/permissions [模式] 查看/切换权限模式
/tools             列出工具（区分读/写）
/commands          列出自定义命令
/sessions          历史会话
/resume <id|last>   恢复会话
/save              手动保存
/exit              退出
```

## 启动参数

```
--mock               离线演示，不发网络请求
--json               无头 NDJSON 模式（必须带一个提示词）
--ui                 启动 Web 图形界面（只监听 127.0.0.1）
--port <N>           Web 界面端口，默认 4317
--open               启动后自动用 Edge/Chrome 的 --app 窗口打开
--yes                自动批准所有操作
--permission-mode <read-only|ask|auto|yolo>
--allow-shell        开启 run_command
--sandbox <模式>     off | standard（默认）| strict
--allow-outside-writes  允许写到工作目录之外
--lsp <命令>         指定语言服务器，如 "typescript-language-server --stdio"
--check <命令>       没有 LSP 时的检查命令，如 "npx tsc --noEmit"
--no-auto-check      写文件后不自动诊断
--no-tools           纯对话模式
--no-context         不自动加载 AGENTS.md
--no-subagents       不注册 task 工具
--no-auto-compact    关闭自动压缩
--context-limit N    模型上下文窗口，默认 64000
--resume <id|last>   启动时恢复会话
--model <名称>        deepseek-chat / deepseek-reasoner
--system <文本>       覆盖系统提示词
--cwd <目录>          工具的工作目录
--max-steps <N>      单轮最多几步工具调用，默认 12
--temperature <值>    默认 0.7（reasoning 模型会自动降到 0）
--task "..."         Run 模式：按任务执行，完成必须通过验证
--run <spec.json>    Run 模式：用写好的 RunSpec
--runs               列出历史 Run
--resume-run <id>    从最近检查点继续跑
--verify-only        只跑验证命令，不调模型（复核用）
--parallel <目录>    并行跑目录里所有 RunSpec，各自隔离工作区
--concurrency <N>    并行/子任务并发数，默认 3
--no-isolate         并行时不复制工作区
--team "<任务>"      多 Agent 团队：执行 + 独立验收（可驳回重做）
--team-rounds <N>    团队最多几轮，默认 2
--verifier-model <名> 验收 agent 换模型
--sandbox-backend <local|remote|docker>  命令在哪执行
--sandbox-url <URL>  远程沙箱服务地址
--sandbox-token <T>  远程沙箱 token
--sandbox-image <镜像> Docker 后端镜像，默认 node:20-slim
--sandbox-check      检查容器沙箱可用性
--verbose            打印接口地址与工具列表
```

## 项目配置

`<工作目录>/.mini-harness/config.json`（命令行 > 环境变量 > 这里 > 默认值）：

```json
{
  "model": "deepseek-chat",
  "maxSteps": 20,
  "temperature": 0.3,
  "permissionMode": "auto",
  "contextLimit": 128000,
  "autoCompact": true,
  "sandbox": "standard",
  "allowOutsideWrites": false,
  "check": "npx tsc --noEmit",
  "autoCheck": true,
  "lsp": { "command": "typescript-language-server", "args": ["--stdio"] },
  "permissions": {
    "allowPaths": ["src/**", "docs/**"],
    "denyPaths": ["**/*.lock"],
    "allowCommands": ["npm test", "git status"],
    "denyCommands": ["git push"]
  }
}
```

## 会话

每轮结束自动存到 `<工作目录>/.mini-harness/sessions/<id>.json`。

```powershell
node src/main.ts --resume last
node src/main.ts --resume 20261130-1552-ab12
```

会话里存的是**不含项目上下文**的系统提示词，恢复时会用当前的 AGENTS.md 重新拼，所以改了 AGENTS.md 立刻生效。

## 测试

```powershell
npm test    # 1379 项，全部离线，不需要 API key（没跑过 npm run dist 时少 5 项产物检查）
```

| 套件 | 项数 | 覆盖 |
|---|---|---|
| `test/permissions.mjs` | 33 | 四种模式、路径/命令规则、合并、写入边界 |
| `test/sandbox.mjs` | 37 | 环境擦洗、路径边界、超时杀进程树、strict 白名单 |
| `test/tools.mjs` | 23 | 9 个工具的边界 |
| `test/diff.mjs` | 13 | LCS 差异、上下文、截断 |
| `test/snapshot.mjs` | 22 | 备份、多回合回滚、清单持久化 |
| `test/context.mjs` | 23 | AGENTS.md 加载顺序、去重、上限、命令解析 |
| `test/mentions.mjs` | 22 | `@路径` 解析、越界、截断 |
| `test/todo.mjs` | 20 | 清单规整、渲染、与 agent 联动 |
| `test/subagent.mjs` | 21 | 只读约束、防递归、结果回灌、并行派发 |
| `test/retry.mjs` | 19 | 退避算法、429 重试、401 不重试、网络错误 |
| `test/compact.mjs` | 19 | 阈值、摘要替换、失败降级 |
| `test/lsp.mjs` | 47 | JSON-RPC 客户端、假语言服务器、检查命令解析、写后自动诊断 |
| `test/parallel.mjs` | 21 | 只读并发、写串行、消息顺序、并发上限、确认不并发 |
| `test/settings.mjs` | 71 | 服务商预设、key 存取与脱敏、参数校验、配置优先级、连通性测试（本地假服务） |
| `test/clean-dist.mjs` | 21 | 旧版本保留策略、中间文件、孤儿 blockmap、幂等、dry-run |
| `test/run.mjs` | 57 | RunSpec 校验、事件流落盘、产物/结果读写、检查点存取与恢复 |
| `test/verify.mjs` | 44 | 命令执行、L0 语法检查、分层门禁、基线对比、验收命令探测 |
| `test/progress.mjs` | 25 | 四类打转模式识别、错误签名归一、阈值、提示语 |
| `test/runloop.mjs` | 80 | 端到端状态机：验证门禁、修复轮、无进展暂停、断点续跑、只验证、改动范围、0→1 |
| `test/repomap.mjs` | 45 | 文件遍历、忽略规则、符号抽取、文本压缩预算、缓存、地图差异 |
| `test/baseline.mjs` | 25 | 文件指纹快照、增删改对比、通配符与改动范围匹配 |
| `test/template.mjs` | 37 | 模板脚手架、模板自带测试/检查真跑、覆盖保护 |
| `test/browser.mjs` | 26 | L3 真浏览器：选择器/文本/数量断言、控制台错误、失败请求、serve 起停 |
| `test/source.mjs` | 49 | 来源解析、GitHub 只读接入、commit 固定、许可证判定与落盘 |
| `test/eval.mjs` | 40 | 任务包解析/加载、离线跑批、报告落盘、A/B 对比 |
| `test/notice.mjs` | 32 | NOTICE 分组、CycloneDX SBOM、合规产物落盘 |
| `test/sandbox-provider.mjs` | 53 | 本地/远程/Docker 沙箱契约、审计、错误映射、工作区同步 |
| `test/parallel-runs.mjs` | 24 | 有界并发、隔离工作区、失败隔离、聚合报告 |
| `test/sandbox-run.mjs` | 21 | Run 走注入沙箱、CLI 远程沙箱端到端、`--parallel` 端到端 |
| `test/team.mjs` | 40 | 规划+任务板、执行+验收团队、硬门禁不可推翻、驳回重做、轮次上限、结论解析/纠正 |
| `test/workflow.mjs` | 38 | 9 阶段定义与映射、`--workflow`、文档同步、`--team-export`/`--run-export`、`--team-resume` |
| `test/web-team.mjs` | 49 | Web 团队面板：启动/规划/任务板/历史报告/Markdown 导出/续跑/中止后续跑/流程接口/参数校验/静态资源 |
| `test/web.mjs` | 95 | HTTP/SSE 接口、权限回传、静态资源、路径穿越、会话恢复与回滚、设置接口、**Run 接口** |
| `test/desktop.mjs` | 90 | Electron 外壳约定、preload 边界、打包配置、**真实拉起服务并清理进程**、产物结构、启动器、设置界面、运行面板 |
| `test/agent.mjs` | 16 | 审批、差异预览、中断、最大步数、用量 |
| `test/json.mjs` | 19 | NDJSON 事件、退出码、确认拒绝 |
| `test/smoke.mjs` | 48 | CLI 端到端（真实 SSE 路径、快照/undo、上下文、@引用、多行、无 key 的本地命令） |

`test/fake-server.mjs` 是本地假模型服务，按 `FAKE_MODE`（`read`/`write`/`loop`/`slow`/`flaky`/`compact`/`sub`/`todo`/`deny`）返回不同响应，其中 `read` 模式**故意把 `arguments` 拆成两个 SSE 分片**——真实链路才会踩的坑。
`test/e2e-third-party.mjs` 是**装好之后**的端到端验证（`npm run test:e2e`）：用假第三方服务跑「存设置 → 测连接 → 拉模型 → 真发一条消息」，证明第三方链路是通的。
`test/fake-lsp.mjs` 是本地假语言服务器，实现 `initialize` + `didOpen` → `publishDiagnostics`，用来离线验证 LSP 客户端。
`test/live.mjs` 是**可选的真实链路测试**（`npm run test:live`）：接真语言服务器，跑「读→改→诊断→再改→回滚→确认」全流程；环境里没装服务器时自动 SKIP，不影响 `npm test`。

## 验收：真跑一遍

除了上面的测试，还有一份**黑盒验收脚本**：不 import 内部模块，真的启动 CLI / Web 服务 / 打包后的应用，用真实输出和落盘产物断言。

```powershell
node scripts/acceptance.mjs          # 离线（mock）：A–E 共 75 项
node scripts/acceptance.mjs --real   # 再加真实模型端到端：单 Run、团队、权限确认、Web 中止+续跑
```

最近一次 0.18.1 的结果：**86/86 通过**（含真实模型链路），逐项证据在 [docs/acceptance-0.18.1.md](docs/acceptance-0.18.1.md)；打包、安装、桌面启动、这一轮修了什么的完整记录在 [docs/verification-0.18.1.md](docs/verification-0.18.1.md)。


## 清理旧版本

打包产物会越攒越多（一个版本 ~263 MB），所以**构建完自动清**：`npm run dist` / `dist:local` 跑完会调用 `scripts/clean-dist.mjs`，只留最近 2 个版本。

```powershell
npm run clean:dist        # 手动清：留最近 2 个版本，删打包中间文件和孤儿 blockmap
npm run clean:all         # 连 %TEMP% 里的安装包副本、更新暂存一起清
node scripts/clean-dist.mjs --keep 1        # 只留最新一个
node scripts/clean-dist.mjs --dry-run       # 只看会删什么
```

判断依据是文件名里的版本号（不是修改时间），所以从旧版本目录拷回来的包也能被正确识别；不相干的文件（`builder-debug.yml`、`win-unpacked/`）一律不动。

## 目录结构

```
mini-harness/
├─ src/
│  ├─ main.ts       CLI：参数、REPL、渲染、会话、撤销、无头输出
│  ├─ config.ts     配置解析、优先级、压缩阈值
│  ├─ providers.ts  服务商预设、settings.json 存取、连通性测试
│  ├─ llm.ts        OpenAI 协议流式客户端 + 重试退避 + mock provider
│  ├─ agent.ts      主循环、权限决策、快照钩子、自动压缩
│  ├─ tools.ts      工具注册表
│  ├─ permissions.ts 四种模式与路径/命令规则
│  ├─ sandbox.ts    环境擦洗、写入边界、杀进程树
│  ├─ lsp.ts        最小 LSP 客户端（JSON-RPC over stdio）
│  ├─ diagnostics.ts 诊断编排（LSP / 检查命令）+ diagnostics 工具
│  ├─ snapshot.ts   写前备份、按回合回滚
│  ├─ diff.ts       LCS 行级差异
│  ├─ todo.ts       待办清单
│  ├─ subagent.ts   子 agent 工具
│  ├─ compact.ts    历史摘要
│  ├─ context.ts    AGENTS.md 加载
│  ├─ commands.ts   自定义命令
│  ├─ mentions.ts   @路径 展开
│  ├─ session.ts    会话读写
│  ├─ ui.ts         终端颜色与 banner
│  ├─ run.ts        Run 协议：RunSpec/事件流/证据/产物/结果
│  ├─ runloop.ts    Run 状态机：基线→实现→验证→修复，含无进展治理
│  ├─ verify.ts     独立验证器：跑命令、抓证据、分层门禁、基线对比
│  ├─ progress.ts   无进展检测：四类打转模式
│  ├─ checkpoint.ts 检查点：文件快照 + 状态 + 恢复
│  └─ web.ts        界面服务（HTTP + SSE，零依赖）
├─ web/             前端：index.html / style.css / app.js（原生，无构建）
├─ app/             Electron 外壳：main.cjs / server.cjs / preload.cjs / icon.png / node.exe
├─ build/           打包图标（electron-builder 的 buildResources）
├─ docs/            UI 接口契约、Run 架构对照、截图
├─ scripts/         打包、截图、桌面自检、图标生成、产物清理
│  ├─ clean-dist.mjs 只留最近 N 个版本，删中间文件和孤儿 blockmap
├─ test/            31 套测试 + 假模型服务
├─ launch.cmd       启动器：清掉 ELECTRON_RUN_AS_NODE 再拉起程序
├─ launch.vbs       双击入口（无控制台），转调 launch.cmd
├─ start-ui.cmd     浏览器窗口启动（不需要 Electron）
├─ start-desktop.cmd 开发态启动 + 控制台报错
├─ 诊断.cmd         一键体检（直接起 vs 启动器起各试一遍），产出 诊断结果.txt
├─ build/installer.nsh  安装时把快捷方式指向 launch.vbs
└─ workspace/       放实验文件的空目录
```

## 加一个工具

只改 `src/tools.ts`，push 一个 `Tool`：

```ts
tools.push({
  spec: { type: 'function', function: {
    name: 'now', description: '返回当前时间',
    parameters: { type: 'object', properties: {}, required: [] },
  }},
  risk: 'read',                     // read / write / exec —— 决定走不走确认
  summary: () => '当前时间',
  async run() { return new Date().toISOString() },
})
```

写文件的工具给 `risk: 'write'`，再加 `pathOf`（用于快照和路径规则）和可选的 `preview`（确认时展示差异），它会自动走确认、快照、undo 全流程。


> 构建提示：本机在 `dist` 目录直接跑 NSIS 打包时，electron-builder 生成卸载器的步骤会失败（它要就地执行刚生成的 setup stub，这里退出码 2；换输出目录就正常）。
> 遇到时改用临时输出目录再拷回来：
>
> ```powershell
> npx electron-builder --win nsis portable --config electron-builder.json --config.electronDist=node_modules/electron/dist --config.directories.output=$env:TEMP\mh-dist
> Copy-Item $env:TEMP\mh-dist\mini-harness-*-setup.exe, $env:TEMP\mh-dist\mini-harness-*-portable.exe dist\
> ```

## 已知短板（诚实版）

- **本地沙箱不是 OS 级隔离**。`standard`/`strict` 挡的是密钥外泄、越界写入、元字符绕过，但没有容器/seatbelt/landlock；被白名单放行的 `npm test` 仍然能执行 `package.json` 里的任意脚本。跑不可信代码请用 `--sandbox-backend remote` 接真隔离服务，或自己套 Docker。
- **LSP 只做诊断**，没做补全、跳转、重命名。客户端只实现 `initialize` / `didOpen` / `publishDiagnostics` 这一条链路，且需要一个能跑的服务器（TypeScript 项目要 `typescript@5`，TS 7 预览版没有 `tsserver.js`）。
- **没有多模态**，不能读图片/截图。
- **子 agent 不能写文件**（只读子集），也**不能再派子 agent**（深度固定 1）；可以并行派多个（`tasks[]`，最多 8 个、并发 3）。
- **并行隔离靠复制工作区**：大仓库带 `node_modules`/构建产物时复制慢，已跳过依赖目录，但还没有 git worktree 级隔离；`--no-isolate` 要求每个 spec 自带不同 workspace。
- **云端沙箱只到接口层**：`scripts/sandbox-server.mjs` 是进程级参考实现（独立临时目录 + 清洗环境），不是容器/微虚拟机；配额（CPU/内存/磁盘）只是写进 `limits` 交给服务端，客户端不做强制。真上云要自己实现同一套 6 端点契约。
- **Docker 后端没在本机真跑过**：这台机器没装 Docker/WSL，代码和协议用假 docker CLI 验证（参数、退出码、超时 kill、审计、doctor 提示）；真容器验证需要你装好 Docker 后跑 `--sandbox-check` 和一次团队任务。
- **团队模式更贵**：每轮验收多一次模型调用（可 `--verifier-model` 换便宜模型），干净副本会复制工作区（`node_modules` 用链接，大仓库仍慢）。
- **发布工程只做了一半**。有安装版（NSIS，可选目录、快捷方式、卸载项）和免安装 portable 两种产物，但**没有代码签名**——SmartScreen 会提示「未知发布者」；也**没有自动更新**、没有多窗口、没有托盘。想更轻就用 `start-ui.cmd`（浏览器 `--app` 窗口，几 MB）。
- **Electron 版本必须钉住**：45.x 在部分 Win11（26200）上启动即崩，仓库钉 44.0.0；升级前先在目标机器上跑 `electron --version` 验证。
- **打包需要联网**：`npm run dist` 会下载 Electron 运行时和 NSIS，国内建议先设镜像 `$env:ELECTRON_MIRROR='https://npmmirror.com/mirrors/electron/'`、`$env:ELECTRON_BUILDER_BINARIES_MIRROR='https://npmmirror.com/mirrors/electron-builder-binaries/'`。本地已有 `node_modules/electron/dist` 时用 `npm run dist:local` 免下载。
- **不是 MCP 客户端**——这是刻意的，工具就是进程内函数，没有协议开销。

## License

MIT，见 [LICENSE](LICENSE)。
