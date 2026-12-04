# mini-harness Web UI 接口契约

本地单用户应用。服务只监听 `127.0.0.1`，所有接口都是同源的普通 HTTP + SSE，**没有鉴权**（本机单用户场景）。

## 静态资源

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/` | `web/index.html` |
| GET | `/app.js`、`/style.css` | `web/` 下的静态文件（只允许白名单扩展名，禁止路径穿越） |

## 状态

### `GET /api/state`

```json
{
  "version": "0.18.1",
  "workspace": "C:\\proj",
  "session": "20261130-183827-pqci",
  "model": "deepseek-chat",
  "provider": "deepseek",
  "permissionMode": "ask",
  "sandbox": "standard",
  "tools": [{ "name": "read_file", "risk": "read", "summary": "…" }],
  "diag": "typescript-language-server.cmd",
  "todos": [{ "content": "…", "status": "in_progress" }],
  "totals": { "prompt": 1200, "completion": 300, "turns": 2 },
  "contextTokens": 4200,
  "contextLimit": 64000,
  "busy": false,
  "modes": ["read-only", "ask", "auto", "yolo"],
  "providerName": "DeepSeek 官方",
  "hasKey": true,
  "keyMask": "sk-a…cd12",
  "pendingPermission": null
}
```

`hasKey` 为 `false` 时前端在顶栏显示可点的「配置 API key」按钮——界面照样能用（`--ui` 不强制要求 key），只有真正发消息才会报错。

`keyMask` 是脱敏后的 key（`sk-a…cd12`），**接口任何时候都不返回明文 key**。

`pendingPermission` 在有人等批准时是 `{ "id": "p1", "question": "…" }`。**前端必须在快照里恢复它**：页面刷新/后打开时如果只依赖 SSE 的 `permission` 事件，就会漏掉这次请求，工具永远卡在「运行中」。


`run` 字段是当前 Run 的快照（没跑过为 `null`）：

```json
{
  "id": "20261202-153036-x5v7",
  "task": "给 calc.mjs 加 sub 函数",
  "status": "running",
  "phase": "verify",
  "steps": 6,
  "repairRounds": 1,
  "stalls": 0,
  "evidence": [
    { "commandId": "V1", "command": "node --test", "level": "L1", "verdict": "fail",
      "exitCode": 1, "durationMs": 812, "outputTail": "…", "baseline": "passed-before", "at": "…" }
  ],
  "gate": { "passed": false, "blocking": ["V1"], "regressions": ["V1"] },
  "checkpoints": ["checkpoints/cp-06-ab12"],
  "log": ["15:30:36  阶段 baseline", "…"],
  "startedAt": "…",
  "endedAt": "…",
  "reason": "验证通过"
}
```

## Run 事件（SSE）

Run 期间通过 `/api/events` 推送 `{ "type": "run", "run": {…} }`，内容与上面的快照一致（每次阶段变化、证据更新、检查点、日志都推一次）。

## 桌面壳（Electron）

`app/main.cjs` 负责：找空闲端口 → 拉起 `node src/main.ts --ui --port N` → 等 `/api/state` 就绪 → 开无边框窗口加载该地址。所以**桌面版和浏览器版走的是同一套接口**，前端只多认一个 preload 注入的对象：

```js
window.harnessDesktop = {
  isDesktop: true,
  platform: 'win32',
  minimize(),          // 最小化
  toggleMaximize(),    // 最大化/还原，返回当前是否最大化
  close(),             // 关窗（主进程会一起收掉内核进程）
  state(),             // { maximized, platform }
  info(),              // { version, electron, node, packaged, root, webDir }
  onMaximizeChange(fn) // 订阅最大化状态变化
}
```

页面检测到 `window.harnessDesktop` 才显示自绘标题栏和「桌面版」标记；浏览器里这套元素保持隐藏，不依赖任何 Electron API。

### `GET /api/history`

```json
{ "items": [ /* 见「UI 条目」 */ ] }
```

用于刷新页面后恢复对话。服务端维护一份 `items` 数组，和 SSE 推送的是同一套结构。

## 模型服务设置

界面上点齿轮（或顶栏「配置 API key」、或 `Ctrl+,`）打开的就是这一组接口。设置存在用户目录：
Windows 是 `%APPDATA%\mini-harness\settings.json`，其它系统是 `~/.config/mini-harness/settings.json`（权限 0600）。
**不写进项目目录**，所以换项目不用重配。

### `GET /api/settings`

```json
{
  "view": {
    "provider": "deepseek",
    "providerName": "DeepSeek 官方",
    "baseUrl": "https://api.deepseek.com",
    "model": "deepseek-chat",
    "hasKey": true,
    "keyMask": "sk-a…cd12",
    "keySource": "settings",
    "file": "C:\\Users\\me\\AppData\\Roaming\\mini-harness\\settings.json"
  },
  "presets": [
    { "id": "deepseek", "name": "DeepSeek 官方", "baseUrl": "https://api.deepseek.com", "models": ["deepseek-chat"], "needsKey": true, "keyUrl": "https://platform.deepseek.com/api_keys", "hint": "便宜、中文好" }
  ],
  "state": { }
}
```

`presets` 是内核里的服务商预设表（DeepSeek / 硅基流动 / Kimi / 智谱 / 通义千问 / OpenAI / OpenRouter / Groq / 本地 Ollama / 自定义），前端直接渲染成卡片，不硬编码。
`keySource` 是 `settings`（设置文件）、`env`（环境变量）或 `none`。

### `POST /api/settings`

```json
{ "provider": "siliconflow", "baseUrl": "https://api.siliconflow.cn/v1", "model": "deepseek-ai/DeepSeek-V3", "apiKey": "sk-…", "clearKey": false }
```

- `apiKey` 留空 = 沿用已存的；`clearKey: true` = 明确清空。
- `baseUrl` 留空 = 用预设地址；`provider: "custom"` 时必须填，且必须 `http(s)://`。
- `needsKey` 为真的服务商没 key 会返回 **400**，错误里带申请地址。
- 成功返回 `{ ok, view, presets, state }`，并且**运行中的会话立刻生效**（不用重启），同时通过 SSE 广播一份新快照。

### `POST /api/settings/test`

用当前表单值真发一次最小请求（`max_tokens: 8`、非流式、20s 超时）：

```json
{ "ok": true, "latencyMs": 412, "model": "deepseek-chat", "reply": "pong" }
```

失败时 `ok: false`，`error` 里是服务商原文（例如 `HTTP 401：{"error":{"message":"invalid api key"}}`）——比「连不上」有用得多。

### `POST /api/settings/models`

拉服务商的 `GET {baseUrl}/models`，用于模型下拉框：

```json
{ "models": ["deepseek-chat", "deepseek-reasoner"] }
```

失败时 `models: []` + `error`，前端提示「手填模型名即可」。

### 配置优先级

命令行 > 环境变量 > 设置文件 > 项目 `.mini-harness/config.json` > 预设默认值。也就是说：

```powershell
# 临时用别的 key 跑一次，不动设置文件
$env:DEEPSEEK_API_KEY = "sk-temp"; node src/main.ts "你好"

# 临时换地址（中转站 / 本地 vLLM）
$env:MINI_HARNESS_BASE_URL = "http://127.0.0.1:8000/v1"; node src/main.ts "你好"

# 换服务商
node src/main.ts --provider siliconflow --model deepseek-ai/DeepSeek-V3 "你好"
```

## 事件流

### `GET /api/events`

`text/event-stream`，每条消息 `data: <json>\n\n`，15s 一次 `: ping` 心跳。连上后立刻补发一条 `snapshot`（当前 `items` 全量），之后是增量事件。

| `type` | 字段 | 说明 |
|---|---|---|
| `snapshot` | `items`, `state` | 连接/重连时全量同步 |
| `turn_start` | `turn` | 一轮开始 |
| `text` | `delta` | 助手文本增量（累积渲染） |
| `tool_start` | `id`, `name`, `summary`, `risk` | 工具开始；`id` 是 `tool_call.id`，与 `tool_end` 配对 |
| `tool_end` | `id`, `name`, `ok`, `output` | 工具结束（输出已截断到 12k） |
| `permission` | `id`, `question` | 需要用户批准；`question` 里可能含 `+/-` 差异行 |
| `permission_done` | `id`, `allow` | 批准/拒绝已回传（用于关掉弹窗） |
| `todos` | `items` | 待办清单变化 |
| `diff` | `items: [{rel, diff}]` | 本回合文件改动（回合结束时推） |
| `compact` | `before`, `after` | 自动压缩发生 |
| `retry` | `attempt`, `maxAttempts`, `delayMs`, `reason` | 接口重试 |
| `step` | `step` | 第几步 |
| `turn_end` | `text`, `steps`, `usage`, `totals`, `aborted` | 一轮结束 |
| `run` | `run` | Run 状态快照（阶段/证据/日志） |
| `team` | `team` | 团队状态快照（阶段/任务板/日志）；`team: null` 表示还没跑过 |
| `note` | `text` | 普通提示（例如团队任务通过验收） |
| `error` | `message` | 服务端错误 |

### UI 条目（`items[]`）

服务端把事件折叠成可渲染的条目，前端直接按顺序画：

```json
{ "kind": "user", "text": "…" }
{ "kind": "assistant", "text": "…" }
{ "kind": "tool", "id": "call_1", "name": "edit_file", "summary": "src/a.ts", "risk": "write", "ok": true, "output": "…" }
{ "kind": "note", "text": "已压缩上下文 12000 → 3000 tokens" }
{ "kind": "error", "text": "…" }
```

## 动作

| 方法 | 路径 | 请求体 | 说明 |
|---|---|---|---|
| POST | `/api/message` | `{ "text": "…" }` | 发起一轮；`busy` 时返回 409 |
| POST | `/api/abort` | — | 中断当前轮 |
| POST | `/api/permission` | `{ "id": "…", "allow": true }` | 回传批准结果 |
| POST | `/api/undo` | `{ "turn": 1 }` | 回滚某一回合的文件改动 |
| GET | `/api/diff` | `?turn=1` | 取某回合差异 |
| POST | `/api/compact` | — | 手动压缩上下文 |
| GET | `/api/sessions` | — | 会话列表 `[{id, updatedAt, model, messages, preview}]` |
| POST | `/api/session` | `{ "id": "last" \| "<id>" }` | 切换会话（会重新加载 items） |
| POST | `/api/session/new` | — | 新会话 |
| GET | `/api/files` | `?path=` | 目录列表 `[{name, dir, size}]` |
| GET | `/api/file` | `?path=` | `{path, text, truncated}`（用于点开文件预览） |
| POST | `/api/permission-mode` | `{ "mode": "ask" }` | 切权限模式 |
| POST | `/api/sandbox` | `{ "mode": "strict" }` | 切沙箱档位 |
| GET | `/api/runs` | — | Run 列表 `[{runId,status,task,startedAt,endedAt,phase,reason,steps}]` |
| GET | `/api/run` | — | 当前 Run `{run, busy}`；没跑过时 `run: null` |
| POST | `/api/run/start` | `{ "task": "…", "verify": [{id,command,level,optional?}] }` 或 `{ "spec": {…} }` | 启动一次 Run，返回 `{ok, runId}`；已有一个在跑返回 409 |
| POST | `/api/run/abort` | — | 中止当前 Run |
| POST | `/api/run/resume` | `{ "runId": "…" }` | 从最近检查点继续；找不到返回 404 |
| POST | `/api/run/verify` | `{ "verify": [...], "spec"?: {…} }` | 只跑验证不调模型，返回 `{result}` |
| GET | `/api/team` | — | 当前团队任务 + 历史报告摘要 `{team, busy, reports}`；`team: null` 表示没跑过 |
| POST | `/api/team/start` | `{ "task": "…", "verify": [...], "plan": true, "rounds": 2 }` 或 `{ "spec": {…} }` | 启动团队任务（规划→执行→独立验收），返回 `{ok, teamId}`；已在跑返回 409 |
| POST | `/api/team/abort` | — | 中止当前团队任务；空闲时幂等返回 `{ok:true}` |
| GET | `/api/team/report` | `?id=<stamp>` | 单份团队报告原文（`plan`/`board`/`rounds`/`reason`）；id 越界 400，不存在 404 |
| GET | `/api/team/report.md` | `?id=<stamp>` | 团队报告 Markdown 下载（`text/markdown` + `Content-Disposition`）；id 越界 400，不存在 404 |
| POST | `/api/team/resume` | `{ "id": "<stamp>" }` | 读上次 `spec.json` 新开一轮团队任务，返回 `{ok, teamId}`；已在跑 409，找不到 404 |
| GET | `/api/run/report.md` | `?runId=<id>` | Run 报告 Markdown 下载；runId 越界 400，没有 report.md 404 |
| GET | `/api/workflow` | — | 开发流程：`{stages: [{id,name,docRef,entry,exit,evidence,implementation,retry}], view: {stages:[{id,name,status}], current, source}}` |

## 约定

- 所有响应都是 `application/json; charset=utf-8`，错误返回 `{ "error": "…" }` + 4xx/5xx。
- `id` 是字符串，前端只做透传，不要解析。
- 文本里可能含 HTML，前端**必须先转义再渲染**（模型输出不可信）。
- 前端不假设事件顺序，只按 `id` 配对 `tool_start`/`tool_end`。
