// Web UI 服务测试：静态资源、SSE 事件、权限回传、会话/文件接口、越界防护
import { existsSync } from 'node:fs'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defaultRules } from '../src/permissions.ts'
import { startWeb } from '../src/web.ts'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const ws = join(root, 'test', 'tmp-web')

const checks = []
function check(name, ok, detail = '') {
  checks.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? `\n      ${String(detail).slice(0, 400)}` : ''}`)
}

await rm(ws, { recursive: true, force: true })
await mkdir(join(ws, 'src'), { recursive: true })
await writeFile(join(ws, 'src', 'a.ts'), 'export const a = 1\n')
await writeFile(join(ws, 'README.md'), '# demo\n')

const cfg = {
  provider: 'deepseek',
  apiKey: 'unused',
  url: 'http://127.0.0.1:9/v1/chat/completions',
  model: 'scripted',
  system: 's',
  maxSteps: 6,
  tools: true,
  allowShell: false,
  yes: false,
  permissionMode: 'ask',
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

// 脚本化模型：第一轮要写文件（触发权限），第二轮收尾
let calls = 0
const chat = async () => {
  calls++
  if (calls === 1) {
    return {
      content: '我来写个文件。',
      toolCalls: [
        {
          id: 'w1',
          type: 'function',
          function: { name: 'write_file', arguments: JSON.stringify({ path: 'src/new.ts', content: 'export const n = 1\n' }) },
        },
      ],
      finishReason: 'tool_calls',
    }
  }
  return { content: '写好了。', toolCalls: [], finishReason: 'stop' }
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

/** 订阅 SSE，按类型收集事件。 */
function subscribe() {
  const controller = new AbortController()
  const events = []
  const ready = (async () => {
    const response = await fetch(`${base}/api/events`, { signal: controller.signal })
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    ;(async () => {
      try {
        for (;;) {
          const { value, done } = await reader.read()
          if (done) break
          buffer += decoder.decode(value, { stream: true })
          let index
          while ((index = buffer.indexOf('\n\n')) !== -1) {
            const frame = buffer.slice(0, index).trim()
            buffer = buffer.slice(index + 2)
            if (!frame.startsWith('data: ')) continue
            try {
              events.push(JSON.parse(frame.slice(6)))
            } catch {
              /* ignore */
            }
          }
        }
      } catch {
        /* 主动中断 */
      }
    })()
    return events
  })()
  return { events, ready, stop: () => controller.abort() }
}

// 静态资源
{
  const page = await get('/')
  check('首页返回 HTML', page.status === 200 && page.text.includes('mini-harness'), page.text.slice(0, 80))
  check('HTML 是 UTF-8', (page.headers.get('content-type') || '').includes('text/html'))
  const js = await get('/app.js')
  check('app.js 可访问', js.status === 200 && js.text.includes('EventSource'))
  const css = await get('/style.css')
  check('style.css 可访问', css.status === 200 && css.text.includes('--accent'))
  const missing = await get('/nope.js')
  check('不存在的静态文件 404', missing.status === 404)
  const traversal = await get('/../src/main.ts')
  check('阻止路径穿越', traversal.status === 404 || !traversal.text.includes('import'), String(traversal.status))
}

// 状态与历史
{
  const state = await get('/api/state')
  const data = JSON.parse(state.text)
  check('state 带工作目录', data.workspace === ws, data.workspace)
  check('state 带工具列表', Array.isArray(data.tools) && data.tools.length > 0, JSON.stringify(data.tools?.length))
  check('state 里能看到 diagnostics 工具', data.tools.some((t) => t.name === 'diagnostics'), JSON.stringify(data.tools.map((t) => t.name)))
  check('初始不忙', data.busy === false)

  const history = JSON.parse((await get('/api/history')).text)
  check('history 初始为空', Array.isArray(history.items) && history.items.length === 0)
}

// 文件接口
{
  const files = JSON.parse((await get('/api/files?path=')).text)
  check('目录列表含 src', files.entries.some((e) => e.name === 'src' && e.dir), JSON.stringify(files.entries))
  const sub = JSON.parse((await get('/api/files?path=src')).text)
  check('子目录列表正确', sub.entries.some((e) => e.name === 'a.ts'), JSON.stringify(sub.entries))
  const file = JSON.parse((await get('/api/file?path=src/a.ts')).text)
  check('读文件内容', file.text.includes('export const a = 1'), file.text)
  const outside = await get('/api/file?path=../../etc/passwd')
  check('读文件阻止越界', outside.status === 400, String(outside.status))
  const dirAsFile = await get('/api/file?path=src')
  check('对目录请求文件返回 404', dirAsFile.status === 404, String(dirAsFile.status))
}

// 完整一轮：SSE 事件 + 权限回传
{
  const stream = subscribe()
  await new Promise((r) => setTimeout(r, 150))

  const sent = await post('/api/message', { text: '写一个文件' })
  check('发起对话返回 202', sent.status === 202, JSON.stringify(sent.data))

  // 等权限请求
  for (let i = 0; i < 60 && !stream.events.some((e) => e.type === 'permission'); i++) {
    await new Promise((r) => setTimeout(r, 50))
  }
  const permission = stream.events.find((e) => e.type === 'permission')
  check('收到权限请求', Boolean(permission), JSON.stringify(stream.events.map((e) => e.type)))
  check('权限请求带差异预览', Boolean(permission && permission.question.includes('src/new.ts')), permission?.question)

  const busyState = JSON.parse((await get('/api/state')).text)
  check('忙时 state.busy 为 true', busyState.busy === true)
  check(
    '待批准请求出现在 state 里（刷新页面也能恢复弹窗）',
    busyState.pendingPermission?.id === permission.id && String(busyState.pendingPermission?.question).includes('src/new.ts'),
    JSON.stringify(busyState.pendingPermission),
  )

  const conflict = await post('/api/message', { text: '再来一轮' })
  check('忙时拒绝新消息（409）', conflict.status === 409, String(conflict.status))

  await post('/api/permission', { id: permission.id, allow: true })

  // 等这一轮结束
  for (let i = 0; i < 120 && !stream.events.some((e) => e.type === 'turn_end'); i++) {
    await new Promise((r) => setTimeout(r, 50))
  }
  const types = stream.events.map((e) => e.type)
  check('收到 turn_start', types.includes('turn_start'), JSON.stringify(types))
  check('收到用户消息事件', types.includes('user'), JSON.stringify(types))
  check('收到流式文本', types.includes('text'), JSON.stringify(types))
  check('收到工具开始/结束', types.includes('tool_start') && types.includes('tool_end'), JSON.stringify(types))
  check('收到权限结果', types.includes('permission_done'), JSON.stringify(types))
  check('收到回合结束', types.includes('turn_end'), JSON.stringify(types))
  check('收到差异推送', types.includes('diff'), JSON.stringify(types))

  const end = stream.events.find((e) => e.type === 'turn_end')
  check('回合结束带最终文本', end?.text === '写好了。', end?.text)
  check('回合结束不忙', JSON.parse((await get('/api/state')).text).busy === false)

  const written = JSON.parse((await get('/api/file?path=src/new.ts')).text)
  check('文件真的写进去了', written.text.includes('export const n = 1'), written.text)

  const toolEnd = stream.events.find((e) => e.type === 'tool_end')
  check('tool_end 带工具调用 id', Boolean(toolEnd?.id), JSON.stringify(toolEnd))
  check('tool_end 带输出', String(toolEnd?.output ?? '').includes('已新建'), toolEnd?.output)

  const history = JSON.parse((await get('/api/history')).text)
  const kinds = history.items.map((i) => i.kind)
  check('history 折叠出条目', kinds.includes('user') && kinds.includes('tool'), JSON.stringify(kinds))
  check('history 里工具条目有输出', history.items.some((i) => i.kind === 'tool' && String(i.output).includes('已新建')), JSON.stringify(history.items))

  const diff = JSON.parse((await get('/api/diff')).text)
  check('diff 接口返回本回合改动', diff.items.some((i) => i.rel.includes('new.ts')), JSON.stringify(diff.items))

  // 切回当前会话（等价于刷新/恢复）：历史要重建，diff 要还能读到
  const currentSession = JSON.parse((await get('/api/state')).text).session
  const switched = await post('/api/session', { id: currentSession })
  check('切换会话成功', switched.status === 200 && switched.data.session === currentSession, JSON.stringify(switched.data.session))
  const restored = JSON.parse((await get('/api/history')).text)
  check('恢复后历史被重建', restored.items.length > 0 && restored.items.some((i) => i.kind === 'tool'), JSON.stringify(restored.items.length))
  const restoredDiff = JSON.parse((await get('/api/diff')).text)
  check('恢复后 diff 仍读得到', restoredDiff.items.some((i) => i.rel.includes('new.ts')), JSON.stringify(restoredDiff.items))

  stream.stop()
}

// 回滚
{
  const undo = await post('/api/undo', { turn: 1 })
  check('回滚接口成功', undo.status === 200, JSON.stringify(undo.data))
  const gone = await get('/api/file?path=src/new.ts')
  check('回滚后文件消失', gone.status === 404, String(gone.status))
}

// 权限拒绝
{
  calls = 0
  const stream = subscribe()
  await new Promise((r) => setTimeout(r, 150))
  await post('/api/message', { text: '再写一次' })
  for (let i = 0; i < 60 && !stream.events.some((e) => e.type === 'permission'); i++) {
    await new Promise((r) => setTimeout(r, 50))
  }
  const permission = stream.events.find((e) => e.type === 'permission')
  await post('/api/permission', { id: permission.id, allow: false })
  for (let i = 0; i < 120 && !stream.events.some((e) => e.type === 'turn_end'); i++) {
    await new Promise((r) => setTimeout(r, 50))
  }
  const toolEnd = stream.events.find((e) => e.type === 'tool_end')
  check('拒绝后工具标记失败', toolEnd?.ok === false, JSON.stringify(toolEnd))
  check('拒绝后文件没有创建', (await get('/api/file?path=src/new.ts')).status === 404)
  stream.stop()
}

// 模式切换与错误处理
{
  const mode = await post('/api/permission-mode', { mode: 'yolo' })
  check('切换权限模式', mode.status === 200 && mode.data.permissionMode === 'yolo', JSON.stringify(mode.data.permissionMode))
  const badMode = await post('/api/permission-mode', { mode: 'nope' })
  check('非法权限模式返回 400', badMode.status === 400, String(badMode.status))
  const sandbox = await post('/api/sandbox', { mode: 'strict' })
  check('切换沙箱', sandbox.status === 200 && sandbox.data.sandbox === 'strict', JSON.stringify(sandbox.data.sandbox))
  const badSandbox = await post('/api/sandbox', { mode: 'nope' })
  check('非法沙箱返回 400', badSandbox.status === 400, String(badSandbox.status))
  const unknown = await get('/api/does-not-exist')
  check('未知接口返回 404', unknown.status === 404, String(unknown.status))
  const badPermission = await post('/api/permission', { id: 'nope', allow: true })
  check('失效的权限请求返回 404', badPermission.status === 404, String(badPermission.status))
}


// 模型服务设置接口
{
  const got = JSON.parse((await get('/api/settings')).text)
  check('设置接口返回预设列表', Array.isArray(got.presets) && got.presets.length >= 10, JSON.stringify(got.presets?.length))
  check('设置接口返回当前视图', got.view && typeof got.view.provider === 'string', JSON.stringify(got.view)?.slice(0, 120))
  check('设置接口不回传明文 key', !JSON.stringify(got).includes('sk-') || JSON.stringify(got).includes('keyMask'))

  const missingKey = await post('/api/settings', { provider: 'moonshot', baseUrl: 'https://api.moonshot.cn/v1' })
  check('缺 key 时保存被拒（400）', missingKey.status === 400 && String(missingKey.data.error).includes('API key'), JSON.stringify(missingKey.data))

  const saved = await post('/api/settings', { provider: 'siliconflow', apiKey: 'sk-test-12345678', model: 'deepseek-ai/DeepSeek-V3' })
  check('保存设置成功', saved.status === 200 && saved.data.ok === true, JSON.stringify(saved.data).slice(0, 160))
  check('保存后服务商中文名正确', saved.data.view.providerName === '硅基流动', JSON.stringify(saved.data.view.providerName))
  check('保存后 key 是脱敏的', saved.data.view.keyMask === 'sk-t…5678', saved.data.view.keyMask)
  check('保存后状态里 hasKey 变 true', saved.data.state.hasKey === true)
  check('保存后运行中的模型已切换', saved.data.state.model === 'deepseek-ai/DeepSeek-V3', saved.data.state.model)
  check('保存后状态里 providerName 跟着变', saved.data.state.providerName === '硅基流动')

  const onDisk = JSON.parse(await (await import('node:fs/promises')).readFile(settingsPath, 'utf8'))
  check('设置已落盘（含服务商和脱敏前完整 key）', onDisk.provider === 'siliconflow' && onDisk.apiKey === 'sk-test-12345678', JSON.stringify(onDisk))
  const stateAgain = JSON.parse((await get('/api/state')).text)
  check('重新拉状态仍然是新服务商', stateAgain.provider === 'siliconflow' && stateAgain.hasKey === true, JSON.stringify(stateAgain.provider))
  check('状态接口里 key 也是脱敏的', stateAgain.keyMask === 'sk-t…5678', stateAgain.keyMask)

  const badUrl = await post('/api/settings', { provider: 'custom', baseUrl: 'ftp://x', model: 'm' })
  check('非法 base URL 被拒（400）', badUrl.status === 400, JSON.stringify(badUrl.data))

  const cleared = await post('/api/settings', { provider: 'ollama', clearKey: true })
  check('clearKey 能把已存的 key 从设置文件里去掉', cleared.status === 200 && cleared.data.view.keySource === 'none', JSON.stringify(cleared.data.view))
  check('切到本地 Ollama 后状态里的服务商跟着变', cleared.data.state.provider === 'ollama', cleared.data.state?.provider)
  const backToDeepseek = await post('/api/settings', { provider: 'deepseek' })
  check('需要 key 的服务商在没 key 时不给保存', backToDeepseek.status === 400, JSON.stringify(backToDeepseek.data))

  const testBad = await post('/api/settings/test', { provider: 'custom', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'k', model: 'm' })
  check('测试连接失败时返回 ok=false 和原因', testBad.status === 200 && testBad.data.ok === false && Boolean(testBad.data.error), JSON.stringify(testBad.data))

  const modelsBad = await post('/api/settings/models', { provider: 'custom', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'k' })
  check('拉模型列表失败时返回空数组和原因', modelsBad.status === 200 && Array.isArray(modelsBad.data.models) && Boolean(modelsBad.data.error), JSON.stringify(modelsBad.data))
}

// 会话
{
  const list = JSON.parse((await get('/api/sessions')).text)
  check('会话列表接口可用', Array.isArray(list.sessions), JSON.stringify(list).slice(0, 120))
  const created = await post('/api/session/new')
  check('新建会话返回新 id', created.status === 200 && typeof created.data.session === 'string', JSON.stringify(created.data.session))
  const history = JSON.parse((await get('/api/history')).text)
  check('新会话历史为空', history.items.length === 0, JSON.stringify(history.items))
}

// ---------- Run：任务执行、验证证据、检查点 ----------
{
  const empty = JSON.parse((await get('/api/run')).text)
  check('初始没有 Run', empty.run === null && empty.busy === false, JSON.stringify(empty))
  const list0 = JSON.parse((await get('/api/runs')).text)
  check('Run 列表初始为空', Array.isArray(list0.items) && list0.items.length === 0, JSON.stringify(list0))

  const noTask = await post('/api/run/start', {})
  check('缺 task 被拒绝', noTask.status === 400 && String(noTask.data.error).includes('task'), JSON.stringify(noTask.data))

  const noVerify = await post('/api/run/start', { task: '什么验证都没有' })
  check('没验证命令被拒绝并给出提示', noVerify.status === 400 && String(noVerify.data.error).includes('verify'), JSON.stringify(noVerify.data))

  const sse = subscribe()
  const started = await post('/api/run/start', {
    task: '写一个文件并让验证通过',
    verify: [{ id: 'V1', command: 'node -e "console.log(1)"', level: 'L1', proves: '命令能跑' }],
  })
  check('启动 Run 返回 runId', started.status === 200 && typeof started.data.runId === 'string', JSON.stringify(started.data))

  let view = null
  for (let i = 0; i < 60; i++) {
    await new Promise((done) => setTimeout(done, 250))
    view = JSON.parse((await get('/api/run')).text)
    if (view.run && view.run.status !== 'running') break
  }
  check('Run 跑完并给出结论', view.run && view.run.status === 'passed', JSON.stringify(view.run?.status))
  check('Run 记录了验证证据', view.run.evidence.length === 1 && view.run.evidence[0].verdict === 'pass', JSON.stringify(view.run?.evidence))
  check('Run 记录任务原文（中文没乱码）', view.run.task === '写一个文件并让验证通过', view.run.task)
  check('Run 有执行日志', view.run.log.length > 0 && view.run.log.some((line) => line.includes('验证')), JSON.stringify(view.run?.log))
  check('Run 保存了检查点', view.run.checkpoints.length >= 1, JSON.stringify(view.run?.checkpoints))

  const stateNow = JSON.parse((await get('/api/state')).text)
  check('state 里带 Run 快照', stateNow.run && stateNow.run.status === 'passed', JSON.stringify(stateNow.run?.status))

  const list1 = JSON.parse((await get('/api/runs')).text)
  check('Run 列表能看到这次执行', list1.items.length === 1 && list1.items[0].runId === view.run.id, JSON.stringify(list1.items))

  const events = await (async () => {
    await new Promise((done) => setTimeout(done, 400))
    sse.stop()
    return sse.events
  })()
  check('SSE 推送了 run 事件', events.some((event) => event.type === 'run' && event.run), JSON.stringify(events.map((e) => e.type)))

  const verified = await post('/api/run/verify', { verify: [{ id: 'V1', command: 'node -e "process.exit(0)"', level: 'L1' }] })
  check('只验证接口可用', verified.status === 200 && verified.data.result.status === 'passed', JSON.stringify(verified.data.result?.status))

  const resumeMissing = await post('/api/run/resume', { runId: 'nope-123' })
  check('续跑不存在的 Run 返回 404', resumeMissing.status === 404, JSON.stringify(resumeMissing.data))
  const abort = await post('/api/run/abort', {})
  check('中止接口可用', abort.status === 200, JSON.stringify(abort.data))
}

// ---------- 模板与 0→1 ----------
{
  const templates = JSON.parse((await get('/api/templates')).text)
  check('模板接口返回列表', Array.isArray(templates.templates) && templates.templates.length >= 2, JSON.stringify(templates).slice(0, 200))
  check('模板带标题与验收命令', templates.templates.every((item) => item.title && Array.isArray(item.verify) && item.verify.length > 0), JSON.stringify(templates.templates.map((t) => t.name)))

  const badTemplate = await post('/api/run/start', { task: '做点东西', template: 'nope' })
  check('未知模板被拒绝', badTemplate.status === 400 && String(badTemplate.data.error).includes('没有这个模板'), JSON.stringify(badTemplate.data))

  // 0→1 要一个空工作区，单独起一个服务
  const wsNew = join(root, 'test', 'tmp-web-new')
  await rm(wsNew, { recursive: true, force: true })
  await mkdir(wsNew, { recursive: true })
  const handleNew = await startWeb({
    config: { ...cfg, workspace: wsNew },
    port: 0,
    chat,
    settingsPath: join(wsNew, 'settings.json'),
  })
  try {
    const started = await (await fetch(`${handleNew.url}/api/run/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ task: '按模板起一个 CLI', template: 'node-cli' }),
    })).json()
    check('带模板启动 Run', typeof started.runId === 'string', JSON.stringify(started))
    let view = null
    for (let i = 0; i < 80; i++) {
      await new Promise((done) => setTimeout(done, 250))
      view = await (await fetch(`${handleNew.url}/api/run`)).json()
      if (view.run && view.run.status !== 'running') break
    }
    check('0→1 Run 跑完并通过', view.run && view.run.status === 'passed', JSON.stringify(view.run?.status) + ' ' + JSON.stringify(view.run?.reason))
    check('0→1 用模板验收命令', view.run.evidence.length >= 2, JSON.stringify(view.run?.evidence?.map((e) => e.commandId)))
    check('0→1 骨架落到工作区', existsSync(join(wsNew, 'package.json')) && existsSync(join(wsNew, 'src', 'index.mjs')))
  } finally {
    await handleNew.close()
    await rm(wsNew, { recursive: true, force: true })
  }
}

await handle.close()
await rm(ws, { recursive: true, force: true })

const failed = checks.filter((c) => !c.ok)
console.log(`\n${checks.length - failed.length}/${checks.length} 通过`)
process.exitCode = failed.length ? 1 : 0
