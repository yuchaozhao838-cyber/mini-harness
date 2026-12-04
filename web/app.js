// mini-harness UI —— 零依赖、无构建。原生 DOM + SSE，桌面版走 preload 注入的窗口控制。
const $ = (selector) => document.querySelector(selector)
const $$ = (selector) => Array.from(document.querySelectorAll(selector))
const chat = $('#chat')
const input = $('#input')
const sendBtn = $('#send')
const abortBtn = $('#abort')
const desktop = window.harnessDesktop ?? null

const state = {
  items: [],
  busy: false,
  lastTurn: 0,
  diffs: [],
  todos: [],
  pendingPermission: null,
  streaming: null,
  theme: 'dark',
}

/* ------------------------------- 基础工具 ------------------------------- */

function esc(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function icon(id, className = 'i') {
  return `<svg class="${className}"><use href="#${id}"/></svg>`
}

function inline(text) {
  return esc(text)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[\s(])\*([^*\n]+)\*/g, '$1<em>$2</em>')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noreferrer">$1</a>')
}

/** 极简 markdown：先转义再拼标签，代码块带语言标签和复制按钮。 */
function renderMarkdown(source) {
  const lines = String(source ?? '').split(/\r?\n/)
  const out = []
  let inCode = false
  let lang = ''
  let code = []
  let list = null
  const closeList = () => {
    if (list) {
      out.push(`</${list}>`)
      list = null
    }
  }
  for (const line of lines) {
    const fence = /^\s*```(\S*)\s*$/.exec(line)
    if (fence) {
      if (inCode) {
        out.push(
          `<div class="code"><div class="code-head"><span class="code-lang">${esc(lang || 'text')}</span>` +
            `<button class="copy" data-copy>${icon('i-copy')}<span>复制</span></button></div>` +
            `<pre><code>${esc(code.join('\n'))}</code></pre></div>`,
        )
        code = []
        inCode = false
        lang = ''
      } else {
        closeList()
        inCode = true
        lang = fence[1] ?? ''
      }
      continue
    }
    if (inCode) {
      code.push(line)
      continue
    }
    if (!line.trim()) {
      closeList()
      continue
    }
    const heading = /^(#{1,3})\s+(.*)$/.exec(line)
    if (heading) {
      closeList()
      const level = heading[1].length
      out.push(`<h${level}>${inline(heading[2])}</h${level}>`)
      continue
    }
    const ul = /^\s*[-*]\s+(.*)$/.exec(line)
    const ol = /^\s*\d+\.\s+(.*)$/.exec(line)
    if (ul || ol) {
      const type = ul ? 'ul' : 'ol'
      if (list !== type) {
        closeList()
        out.push(`<${type}>`)
        list = type
      }
      out.push(`<li>${inline((ul || ol)[1])}</li>`)
      continue
    }
    closeList()
    out.push(`<p>${inline(line)}</p>`)
  }
  if (inCode) {
    out.push(
      `<div class="code"><div class="code-head"><span class="code-lang">${esc(lang || 'text')}</span>` +
        `<button class="copy" data-copy>${icon('i-copy')}<span>复制</span></button></div>` +
        `<pre><code>${esc(code.join('\n'))}</code></pre></div>`,
    )
  }
  closeList()
  return out.join('')
}

/** 把统一 diff 渲染成带行号的彩色行。 */
function renderDiffRows(diff) {
  const lines = String(diff ?? '').split(/\r?\n/)
  const out = []
  let oldNo = 0
  let newNo = 0
  for (const line of lines) {
    const hunk = /^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/.exec(line)
    if (hunk) {
      oldNo = Number(hunk[1])
      newNo = Number(hunk[2])
      out.push(`<div class="dl meta"><span class="ln"></span><span class="txt">${esc(line)}</span></div>`)
      continue
    }
    if (/^(\+\+\+|---|Index:|={3,}|\(新建文件\))/.test(line) || /^(新建文件|删除文件|修改文件)/.test(line) || /^…/.test(line)) {
      out.push(`<div class="dl meta"><span class="ln"></span><span class="txt">${esc(line)}</span></div>`)
      continue
    }
    if (line.startsWith('+')) {
      out.push(`<div class="dl add"><span class="ln">${newNo || ''}</span><span class="txt">${esc(line)}</span></div>`)
      newNo++
      continue
    }
    if (line.startsWith('-')) {
      out.push(`<div class="dl del"><span class="ln">${oldNo || ''}</span><span class="txt">${esc(line)}</span></div>`)
      oldNo++
      continue
    }
    out.push(`<div class="dl ctx"><span class="ln">${newNo || ''}</span><span class="txt">${esc(line)}</span></div>`)
    oldNo++
    newNo++
  }
  return out.join('')
}

function looksLikeDiff(text) {
  const sample = String(text ?? '').slice(0, 4000)
  return /^@@\s/m.test(sample) || /^[+-][^+-]/m.test(sample)
}

function toast(text, ms = 2200) {
  const node = $('#toast')
  node.textContent = text
  node.hidden = false
  clearTimeout(node._timer)
  node._timer = setTimeout(() => (node.hidden = true), ms)
}

function scrollDown(force = false) {
  const nearBottom = chat.scrollHeight - chat.scrollTop - chat.clientHeight < 180
  if (force || nearBottom) chat.scrollTop = chat.scrollHeight
}

async function api(path, options) {
  const response = await fetch(path, { headers: { 'content-type': 'application/json' }, ...options })
  const data = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(data.error || `请求失败：${response.status}`)
  return data
}

/* ------------------------------- 主题 ------------------------------- */

function applyTheme(theme) {
  state.theme = theme
  document.documentElement.dataset.theme = theme
  const iconNode = $('#themeIcon')
  if (iconNode) iconNode.innerHTML = `<use href="#${theme === 'dark' ? 'i-moon' : 'i-sun'}"/>`
  localStorage.setItem('mh-theme', theme)
}

function initTheme() {
  // 没存过偏好时默认亮色（深色仍在，点顶栏月亮/太阳切换，选择会被记住）
  applyTheme(localStorage.getItem('mh-theme') ?? 'light')
}

/* ------------------------------- 渲染对话 ------------------------------- */

const TOOL_ICONS = [
  [/read_file|view_file|cat/, 'i-file'],
  [/list_dir|glob|tree/, 'i-folder'],
  [/grep|search/, 'i-search'],
  [/write_file|edit_file|apply_patch|replace/, 'i-pencil'],
  [/run_command|shell|exec/, 'i-terminal'],
  [/todo/, 'i-list'],
  [/diagnostics|check|lint/, 'i-alert'],
  [/task|agent/, 'i-spark'],
]

function toolIcon(name) {
  for (const [pattern, id] of TOOL_ICONS) if (pattern.test(String(name))) return id
  return 'i-terminal'
}

function messageNode(item) {
  const wrap = document.createElement('div')
  wrap.className = `msg ${item.kind}`
  const avatar = document.createElement('div')
  avatar.className = 'avatar'
  avatar.innerHTML = item.kind === 'assistant' ? icon('i-spark') : '你'
  const bubble = document.createElement('div')
  bubble.className = 'bubble'
  const md = document.createElement('div')
  md.className = 'md'
  md.innerHTML = renderMarkdown(item.text ?? '')
  bubble.appendChild(md)
  wrap.append(avatar, bubble)
  wrap._md = md
  return wrap
}

function toolNode(item) {
  const wrap = document.createElement('div')
  wrap.className = `tool risk-${item.risk || 'read'}`
  wrap.dataset.id = item.id || ''
  wrap.innerHTML = `
    <div class="tool-head">
      ${icon('i-chevron', 'i chev')}
      ${icon(toolIcon(item.name), 'i ticon')}
      <span class="tname">${esc(item.name || 'tool')}</span>
      <span class="summary">${esc(item.summary || '')}</span>
      <span class="state">运行中…</span>
    </div>
    <div class="tool-body"><pre></pre></div>`
  wrap.querySelector('.tool-head').addEventListener('click', () => wrap.classList.toggle('open'))
  if (item.ok !== null && item.ok !== undefined) fillTool(wrap, item.ok, item.output)
  else wrap.classList.add('running')
  return wrap
}

function fillTool(node, ok, output) {
  node.classList.remove('running', 'ok', 'fail')
  node.classList.add(ok ? 'ok' : 'fail')
  const stateNode = node.querySelector('.state')
  stateNode.innerHTML = ok ? `${icon('i-check')}<span>ok</span>` : `${icon('i-x')}<span>失败</span>`
  stateNode.querySelector('.i').style.width = '11px'
  stateNode.querySelector('.i').style.height = '11px'
  const pre = node.querySelector('.tool-body pre')
  const text = String(output ?? '')
  if (looksLikeDiff(text)) {
    pre.outerHTML = `<div class="diff-rows">${renderDiffRows(text)}</div>`
  } else {
    pre.textContent = text || '（无输出）'
  }
  if (!ok) node.classList.add('open')
}

function noteNode(item) {
  const node = document.createElement('div')
  if (item.kind === 'error') {
    node.className = 'errbox'
    node.innerHTML = `${icon('i-alert')}<span>${esc(item.text ?? '')}</span>`
  } else {
    node.className = 'note'
    node.textContent = item.text ?? ''
  }
  return node
}

function appendItem(item) {
  const empty = $('#empty')
  if (empty) empty.remove()
  let node
  if (item.kind === 'tool') node = toolNode(item)
  else if (item.kind === 'note' || item.kind === 'error') node = noteNode(item)
  else node = messageNode(item)
  chat.appendChild(node)
  state.items.push(item)
  item._node = node
  scrollDown()
  return node
}

function clearCaret() {
  $$('.caret').forEach((node) => node.remove())
}

const EMPTY_HTML = `
  <div class="empty" id="empty">
    <div class="empty-glow"></div>
    <div class="empty-logo">${icon('i-spark')}</div>
    <h1>mini-harness</h1>
    <p>读文件、改代码、跑命令、看诊断。说一句需求就行。</p>
    <div class="hints">
      <button class="hint" data-hint="看一下这个项目是做什么的">${icon('i-search')}<span>看一下这个项目是做什么的</span></button>
      <button class="hint" data-hint="跑一遍测试，有失败就修">${icon('i-terminal')}<span>跑一遍测试，有失败就修</span></button>
      <button class="hint" data-hint="解释一下 src/main.ts 的入口逻辑">${icon('i-file')}<span>解释一下 src/main.ts 的入口逻辑</span></button>
    </div>
  </div>`

function bindHints() {
  $$('.hint').forEach((hint) =>
    hint.addEventListener('click', () => {
      input.value = hint.dataset.hint
      autosize()
      input.focus()
    }),
  )
}

function renderAll(items) {
  chat.innerHTML = ''
  state.items = []
  state.streaming = null
  if (!items.length) {
    chat.innerHTML = EMPTY_HTML
    bindHints()
    return
  }
  for (const item of items) appendItem({ ...item })
  scrollDown(true)
}

/* ------------------------------- 面板 ------------------------------- */

function renderTodos(items) {
  state.todos = items || []
  const box = $('#todobody')
  if (!state.todos.length) {
    box.innerHTML = '<div class="muted">还没有待办。让 agent 用 todo_write 列一下步骤。</div>'
    return
  }
  box.innerHTML = state.todos
    .map((todo) => {
      const cls = todo.status === 'completed' ? 'done' : todo.status === 'in_progress' ? 'active' : ''
      const mark =
        todo.status === 'completed'
          ? `<span class="mark">${icon('i-check')}</span>`
          : todo.status === 'in_progress'
            ? '<span class="mark"></span>'
            : '<span class="mark"></span>'
      return `<div class="todorow ${cls}">${mark}<span class="text">${esc(todo.content)}</span></div>`
    })
    .join('')
}

function renderDiff(items) {
  state.diffs = items || []
  const box = $('#diffbody')
  if (!state.diffs.length) {
    box.innerHTML = '<div class="muted">本回合还没有文件改动。</div>'
    return
  }
  box.innerHTML = state.diffs
    .map(
      (item) => `<div class="diff-file">
        <div class="head">${icon('i-file')}<span>${esc(item.rel)}</span></div>
        <div class="diff-rows">${renderDiffRows(item.diff)}</div>
      </div>`,
    )
    .join('')
}

async function loadDir(path) {
  const data = await api(`/api/files?path=${encodeURIComponent(path)}`)
  const parts = path ? path.split('/') : []
  $('#crumbs').innerHTML =
    `<a data-path="">~</a>` +
    parts.map((part, index) => ` / <a data-path="${esc(parts.slice(0, index + 1).join('/'))}">${esc(part)}</a>`).join('')
  $$('#crumbs a').forEach((link) =>
    link.addEventListener('click', () => {
      $('#fileview').hidden = true
      $('#filelist').hidden = false
      loadDir(link.dataset.path)
    }),
  )
  const list = $('#filelist')
  list.innerHTML = ''
  for (const entry of data.entries) {
    const row = document.createElement('button')
    row.className = `filerow ${entry.dir ? 'dir' : ''}`
    row.innerHTML = `${icon(entry.dir ? 'i-folder' : 'i-file', 'i ic')}<span class="label">${esc(entry.name)}</span>${
      entry.dir ? '' : `<span class="size">${formatSize(entry.size)}</span>`
    }`
    row.addEventListener('click', () => {
      const next = path ? `${path}/${entry.name}` : entry.name
      if (entry.dir) loadDir(next)
      else openFile(next)
    })
    list.appendChild(row)
  }
}

function formatSize(bytes) {
  if (bytes < 1024) return `${bytes}B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}K`
  return `${(bytes / 1024 / 1024).toFixed(1)}M`
}

async function openFile(path) {
  try {
    const data = await api(`/api/file?path=${encodeURIComponent(path)}`)
    const view = $('#fileview')
    view.hidden = false
    $('#filelist').hidden = true
    view.textContent = data.text + (data.truncated ? '\n\n…（文件太大，已截断）' : '')
    $('#crumbs').innerHTML = `<a data-path="">~</a> / ${esc(data.path)}`
    $('#crumbs')
      .querySelector('a')
      .addEventListener('click', () => {
        view.hidden = true
        $('#filelist').hidden = false
        loadDir('')
      })
  } catch (error) {
    toast(error.message)
  }
}

/* ------------------------------- 状态 ------------------------------- */

function shortPath(path, keep = 3) {
  const parts = String(path ?? '').split(/[\\/]/).filter(Boolean)
  if (parts.length <= keep) return path
  return `…${/\\/.test(path) ? '\\' : '/'}${parts.slice(-keep).join(/\\/.test(path) ? '\\' : '/')}`
}

function applyState(next) {
  if (!next) return
  $('#modelName').textContent = next.model
  $('#provider').textContent = next.providerName ?? next.provider
  $('#provider').title = next.providerName ? `${next.providerName}（${next.provider}）` : next.provider
  $('#workspace').textContent = shortPath(next.workspace, 3)
  $('#workspace').title = next.workspace
  $('#brandSub').textContent = next.workspace.split(/[\\/]/).filter(Boolean).pop() || next.workspace
  $('#diag').textContent = next.diag ? `诊断 ${next.diag}` : '无诊断后端'
  $('#permMode').value = next.permissionMode
  $('#sandbox').value = next.sandbox
  $('#tbVersion').textContent = `v${next.version}`
  $('#keyBadge').hidden = next.hasKey !== false
  state.hasKey = next.hasKey !== false
  state.provider = next.provider
  setBusy(Boolean(next.busy))
  renderTodos(next.todos)
  renderRun(next.run ?? null)
  renderTeam(next.team ?? null)
  if (next.workflow) applyWorkflow(next.workflow)
  updateCtx(next.contextTokens, next.contextLimit)
  updateStats(next)
  if (next.pendingPermission) showPermission(next.pendingPermission)
  else if (state.pendingPermission) hidePermission()
}

function updateCtx(tokens, limit) {
  const ratio = limit > 0 ? Math.min(1, tokens / limit) : 0
  const bar = $('#ctx .ctx-bar i')
  bar.style.width = `${Math.round(ratio * 100)}%`
  bar.className = ratio > 0.85 ? 'danger' : ratio > 0.6 ? 'warn' : ''
  $('#ctx .ctx-txt').textContent = `${(tokens / 1000).toFixed(1)}k / ${Math.round(limit / 1000)}k`
}

function updateStats(next) {
  const totals = next.totals ?? {}
  $('#stats').textContent = `↑ ${totals.prompt ?? 0}  ↓ ${totals.completion ?? 0}  ·  ${totals.turns ?? 0} 轮`
  $('#turnInfo').textContent = next.session ? `session ${next.session}` : ''
}

function setBusy(busy) {
  state.busy = busy
  sendBtn.disabled = busy
  abortBtn.hidden = !busy
  const dot = $('#statusDot')
  dot.className = `dot-status ${busy ? 'busy' : 'ok'}`
}

/* ------------------------------- SSE ------------------------------- */

function connect() {
  const events = new EventSource('/api/events')
  events.onmessage = (event) => {
    let data
    try {
      data = JSON.parse(event.data)
    } catch {
      return
    }
    handleEvent(data)
  }
  events.onerror = () => {
    $('#statusDot').className = 'dot-status err'
  }
}

function handleEvent(event) {
  switch (event.type) {
    case 'run':
      renderRun(event.run)
      if (event.workflow) applyWorkflow(event.workflow)
      if (event.run && event.run.status === 'running' && $('#tabRun').hidden) switchTab('run')
      break
    case 'team':
      renderTeam(event.team)
      if (event.workflow) applyWorkflow(event.workflow)
      if (event.team && event.team.status === 'running' && $('#tabTeam').hidden) switchTab('team')
      break
    case 'snapshot':
      applyState(event.state)
      renderAll(event.items || [])
      loadSessions()
      break
    case 'turn_start':
      state.lastTurn = event.turn
      setBusy(true)
      break
    case 'user':
      appendItem({ kind: 'user', text: event.text })
      break
    case 'text': {
      let last = state.items[state.items.length - 1]
      if (!last || last.kind !== 'assistant') last = null
      if (!last) {
        appendItem({ kind: 'assistant', text: '' })
        last = state.items[state.items.length - 1]
        state.streaming = last
      }
      last.text = (last.text ?? '') + event.delta
      if (last._node) last._node._md.innerHTML = renderMarkdown(last.text) + '<span class="caret"></span>'
      scrollDown()
      break
    }
    case 'tool_start':
      clearCaret()
      appendItem({ kind: 'tool', id: event.id, name: event.name, summary: event.summary, risk: event.risk, ok: null, output: '' })
      break
    case 'tool_end': {
      const item = [...state.items].reverse().find((entry) => entry.kind === 'tool' && entry.id === event.id)
      if (item) {
        item.ok = event.ok
        item.output = event.output
        if (item._node) fillTool(item._node, event.ok, event.output)
      }
      break
    }
    case 'todos':
      renderTodos(event.items)
      break
    case 'diff':
      if (event.turn) state.lastTurn = event.turn
      renderDiff(event.items)
      switchTab('diff')
      break
    case 'permission':
      showPermission(event)
      break
    case 'permission_done':
      if (state.pendingPermission === event.id) hidePermission()
      break
    case 'compact':
      appendItem({ kind: 'note', text: `已压缩上下文：${event.before} → ${event.after} tokens` })
      break
    case 'retry':
      appendItem({ kind: 'note', text: `接口重试 ${event.attempt}/${event.maxAttempts}（${event.reason}）` })
      break
    case 'turn_end':
      clearCaret()
      setBusy(false)
      refreshState()
      if (event.aborted) appendItem({ kind: 'note', text: '已中断' })
      break
    case 'error':
      clearCaret()
      setBusy(false)
      appendItem({ kind: 'error', text: event.message })
      break
    default:
      break
  }
}

async function refreshState() {
  try {
    applyState(await api('/api/state'))
  } catch {
    /* ignore */
  }
}

/* ------------------------------- 权限弹窗 ------------------------------- */

function showPermission(event) {
  state.pendingPermission = event.id
  $('#permQuestion').innerHTML = renderDiffRows(event.question)
  $('#permModal').hidden = false
  $('#permAllow').focus()
}

function hidePermission() {
  state.pendingPermission = null
  $('#permModal').hidden = true
}

async function answerPermission(allow) {
  const id = state.pendingPermission
  if (!id) return
  hidePermission()
  try {
    await api('/api/permission', { method: 'POST', body: JSON.stringify({ id, allow }) })
  } catch (error) {
    toast(error.message)
  }
}

/* ------------------------------- 动作 ------------------------------- */

async function send() {
  const text = input.value.trim()
  if (!text || state.busy) return
  input.value = ''
  autosize()
  try {
    await api('/api/message', { method: 'POST', body: JSON.stringify({ text }) })
  } catch (error) {
    toast(error.message)
  }
}

async function loadSessions() {
  try {
    const data = await api('/api/sessions')
    const box = $('#sessions')
    box.innerHTML = ''
    if (!data.sessions.length) {
      box.innerHTML = '<div class="muted" style="padding:4px 8px">还没有历史会话</div>'
      return
    }
    for (const session of data.sessions) {
      const button = document.createElement('button')
      button.className = `session ${session.id === data.current ? 'active' : ''}`
      button.innerHTML = `<span class="id">${esc(session.id)}</span><span class="preview">${esc(
        session.preview || `${session.messages} 条消息`,
      )}</span>`
      button.addEventListener('click', async () => {
        if (state.busy) return toast('等这一轮结束再切换')
        try {
          await api('/api/session', { method: 'POST', body: JSON.stringify({ id: session.id }) })
          toast(`已切到 ${session.id}`)
        } catch (error) {
          toast(error.message)
        }
      })
      box.appendChild(button)
    }
  } catch {
    /* ignore */
  }
}

function autosize() {
  input.style.height = 'auto'
  input.style.height = `${Math.min(200, input.scrollHeight)}px`
}


/* ------------------------------- 运行（Run） ------------------------------- */

let runState = null

function runBadge(status) {
  const map = { running: ['执行中', 'run-badge-live'], passed: ['已完成', 'run-badge-ok'], failed: ['失败', 'run-badge-fail'], paused: ['已暂停', 'run-badge-pause'], aborted: ['已中止', 'run-badge-fail'] }
  return map[status] ?? [status, '']
}

function renderRun(run) {
  runState = run
  const statusBox = $('#runStatus')
  if (!run) {
    statusBox.hidden = true
    $('#runEvidence').innerHTML = ''
    $('#runLog').hidden = true
    $('#runResumeBtn').hidden = true
    return
  }
  statusBox.hidden = false
  const [label, cls] = runBadge(run.status)
  $('#runBadge').textContent = label
  $('#runBadge').className = `run-badge ${cls}`
  $('#runId').textContent = run.id
  const bits = []
  if (run.phase) bits.push(`阶段 ${run.phase}`)
  if (run.steps) bits.push(`${run.steps} 步`)
  if (run.repairRounds) bits.push(`修复 ${run.repairRounds} 轮`)
  if (run.stalls) bits.push(`无进展 ${run.stalls} 次`)
  if (run.reason) bits.push(run.reason)
  $('#runTaskView').textContent = run.task || ''
  $('#runMeta').textContent = bits.join(' · ')
  $('#runAbortBtn').hidden = run.status !== 'running'
  $('#runExportBtn').hidden = !run.id
  $('#runResumeBtn').hidden = !(run.status === 'paused' || run.status === 'failed') || run.checkpoints.length === 0

  const evidence = run.evidence || []
  $('#runEvidence').innerHTML = evidence.length
    ? evidence
        .map((item) => {
          const mark = item.verdict === 'pass' ? '✔' : item.verdict === 'skip' ? '–' : '✖'
          const cls = item.verdict === 'pass' ? 'ok' : item.verdict === 'skip' ? 'skip' : 'bad'
          const note = item.baseline === 'failed-before' ? '（基线就失败）' : ''
          return `<div class="run-ev ${cls}"><span class="run-ev-mark">${mark}</span><span class="run-ev-level">${esc(item.level)}</span><span class="run-ev-id">${esc(item.commandId)}</span><span class="run-ev-cmd">${esc(item.command)}</span><span class="run-ev-meta">${note}${item.exitCode ?? 'n/a'} · ${item.durationMs}ms</span></div>`
        })
        .join('')
    : '<div class="run-empty">还没有验证证据</div>'

  const logBox = $('#runLog')
  const log = run.log || []
  logBox.hidden = log.length === 0
  logBox.textContent = log.join('\n')
  logBox.scrollTop = logBox.scrollHeight
}

function parseVerifyLines(text) {
  const out = []
  let index = 0
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    index += 1
    const match = trimmed.match(/^(L[0-4])\s+(.+)$/i)
    const level = match ? match[1].toUpperCase() : 'L1'
    const command = match ? match[2].trim() : trimmed
    out.push({ id: `V${index}`, command, level })
  }
  return out
}

async function loadTemplates() {
  try {
    const data = await api('/api/templates')
    const select = $('#runTemplate')
    for (const item of data.templates || []) {
      const option = document.createElement('option')
      option.value = item.name
      option.textContent = `${item.title}（${item.name}）`
      option.title = item.description
      option.dataset.verify = (item.verify || []).map((command) => `${command.level} ${command.command}`).join('\n')
      select.appendChild(option)
    }
  } catch {
    /* 模板列表拉不到不影响手写任务 */
  }
}

/** 选模板时把模板自带的验收命令填进验证框。 */
function applyTemplate() {
  const name = $('#runTemplate').value
  if (!name) return
  const option = $('#runTemplate').selectedOptions[0]
  const lines = (option?.dataset.verify ?? '').split('\n').filter(Boolean)
  if (lines.length > 0 && !$('#runVerify').value.trim()) {
    $('#runVerify').value = lines.join('\n')
    $('#runHint').textContent = `已填入 ${lines.length} 条模板验收命令`
  }
}

async function startRun(event) {
  event?.preventDefault()
  const task = $('#runTask').value.trim()
  if (!task) {
    toast('先写任务')
    return
  }
  const verify = parseVerifyLines($('#runVerify').value)
  const template = $('#runTemplate').value || undefined
  const hint = $('#runHint')
  hint.textContent = '提交中…'
  try {
    const result = await api('/api/run/start', { method: 'POST', body: JSON.stringify({ task, verify, template }) })
    hint.textContent = result.runId ? `已开始 ${result.runId}` : ''
    $('#runTask').value = ''
    switchTab('run')
  } catch (error) {
    hint.textContent = ''
    toast(`启动失败：${error.message}`)
  }
}

async function abortRun() {
  try {
    await api('/api/run/abort', { method: 'POST' })
    toast('已请求中止')
  } catch (error) {
    toast(`中止失败：${error.message}`)
  }
}

async function resumeRun() {
  if (!runState) return
  try {
    await api('/api/run/resume', { method: 'POST', body: JSON.stringify({ runId: runState.id }) })
    toast('从检查点继续')
  } catch (error) {
    toast(`续跑失败：${error.message}`)
  }
}

function initRun() {
  loadTemplates()
  $('#runForm').addEventListener('submit', startRun)
  $('#runTemplate').addEventListener('change', applyTemplate)
  $('#runAbortBtn').addEventListener('click', abortRun)
  $('#runResumeBtn').addEventListener('click', resumeRun)
  $('#runVerify').addEventListener('input', () => {
    const count = parseVerifyLines($('#runVerify').value).length
    $('#runHint').textContent = count ? `${count} 条验证命令` : ''
  })
}


/* ------------------------------- 团队 ------------------------------- */

let teamState = null

function teamBadge(status) {
  const map = {
    running: ['执行中', 'run-badge-live'],
    passed: ['通过', 'run-badge-ok'],
    failed: ['未通过', 'run-badge-fail'],
    aborted: ['已中止', 'run-badge-fail'],
  }
  return map[status] ?? [status, '']
}

function teamStatusChip(status) {
  const [label, cls] = teamBadge(status)
  return `<span class="run-badge ${cls}">${esc(label)}</span>`
}

function renderTeamBoard(board) {
  const box = $('#teamBoard')
  if (!board || board.length === 0) {
    box.innerHTML = ''
    return
  }
  const rows = board
    .map((entry) => {
      const cls = entry.status === 'passed' ? 'ok' : entry.status === 'failed' ? 'bad' : 'skip'
      return `<tr><td>${esc(entry.id)}. ${esc(entry.title)}</td><td><span class="team-chip ${cls}">${esc(entry.status)}</span></td><td>${entry.runStatus ? esc(entry.runStatus) : '-'}</td><td>${entry.steps ?? '-'}</td></tr>`
    })
    .join('')
  box.innerHTML = `<table class="team-table compact"><thead><tr><th>子任务</th><th>状态</th><th>Run</th><th>步</th></tr></thead><tbody>${rows}</tbody></table>`
}

function renderTeam(team) {
  teamState = team
  const statusBox = $('#teamStatus')
  if (!team) {
    statusBox.hidden = true
    $('#teamBoard').innerHTML = ''
    $('#teamLog').hidden = true
    return
  }
  statusBox.hidden = false
  const [label, cls] = teamBadge(team.status)
  $('#teamBadge').textContent = label
  $('#teamBadge').className = `run-badge ${cls}`
  $('#teamId').textContent = team.id
  $('#teamTaskView').textContent = team.task || ''
  const bits = []
  if (team.phase) bits.push(`阶段 ${team.phase}`)
  if (team.subtasks) bits.push(`${team.subtasks} 个子任务`)
  if (team.rounds) bits.push(`${team.rounds} 轮`)
  if (team.planSummary) bits.push(team.planSummary)
  if (team.reason) bits.push(team.reason)
  $('#teamMeta').textContent = bits.join(' · ')
  $('#teamAbortBtn').hidden = team.status !== 'running'
  $('#teamResumeBtn').hidden = !(team.status === 'failed' || team.status === 'aborted')
  $('#teamExportBtn').hidden = !team.id
  renderTeamBoard(team.board)
  const logBox = $('#teamLog')
  const log = team.log || []
  logBox.hidden = log.length === 0
  logBox.textContent = log.join('\n')
  logBox.scrollTop = logBox.scrollHeight
}

function renderTeamHistory(reports) {
  const box = $('#teamHistory')
  if (!reports || reports.length === 0) {
    box.innerHTML = '<div class="run-empty">还没有团队报告</div>'
    return
  }
  box.innerHTML = reports
    .map((item) => {
      const task = String(item.task ?? '').split('\n')[0]
      const when = item.id ? String(item.id).slice(5, 13) : ''
      return `<button class="team-hist" data-report="${esc(item.id)}"><span class="team-hist-top">${teamStatusChip(item.status)}<span class="team-hist-id">${esc(when)}</span></span><span class="team-hist-task">${esc(task)}</span></button>`
    })
    .join('')
  for (const button of box.querySelectorAll('[data-report]')) {
    button.addEventListener('click', () => loadTeamReport(button.dataset.report))
  }
}

async function loadTeam() {
  try {
    const data = await api('/api/team')
    renderTeam(data.team ?? null)
    renderTeamHistory(data.reports || [])
  } catch (error) {
    toast(`团队状态拉不到：${error.message}`)
  }
}

function renderTeamReport(report) {
  const box = $('#teamDetail')
  if (!report) {
    box.innerHTML = ''
    return
  }
  const board = Array.isArray(report.board) ? report.board : []
  const rounds = Array.isArray(report.rounds) ? report.rounds : []
  const plan = report.plan ?? {}
  const boardRows = board
    .map((entry) => `<tr><td>${esc(entry.id)}. ${esc(entry.title)}</td><td><span class="team-chip ${entry.status === 'passed' ? 'ok' : entry.status === 'failed' ? 'bad' : 'skip'}">${esc(entry.status)}</span></td><td>${entry.runStatus ? esc(entry.runStatus) : '-'}</td><td>${entry.steps ?? '-'}</td></tr>`)
    .join('')
  const roundRows = rounds
    .map((round) => {
      const model = round.verifier?.modelPass === null ? '未配置' : round.verifier?.modelPass ? '通过' : '驳回'
      return `<tr><td>${round.round}</td><td>${esc(round.executor?.status ?? '-')}</td><td>${esc(round.executor?.steps ?? '-')}</td><td>${round.verifier?.verifyPassed ? '通过' : '未过'}</td><td>${model}</td><td>${round.verdict === 'pass' ? '通过' : '驳回'}</td></tr>`
    })
    .join('')
  const reasons = rounds
    .filter((round) => round.verdict === 'reject' && Array.isArray(round.reasons) && round.reasons.length > 0)
    .map((round) => `<div class="team-reason"><b>第 ${round.round} 轮驳回</b><ul>${round.reasons.map((reason) => `<li>${esc(reason)}</li>`).join('')}</ul></div>`)
    .join('')
  box.innerHTML = `
    <div class="team-detail-head">${teamStatusChip(report.status)}<span class="team-detail-task">${esc(String(report.task ?? '').split('\n')[0])}</span></div>
    <div class="team-detail-meta">${esc(report.reason ?? '')}</div>
    ${plan.summary ? `<div class="team-detail-plan">方案：${esc(plan.summary)}</div>` : ''}
    ${boardRows ? `<table class="team-table"><thead><tr><th>子任务</th><th>状态</th><th>Run</th><th>步</th></tr></thead><tbody>${boardRows}</tbody></table>` : ''}
    ${roundRows ? `<table class="team-table"><thead><tr><th>轮次</th><th>执行</th><th>步数</th><th>硬门禁</th><th>验收</th><th>判定</th></tr></thead><tbody>${roundRows}</tbody></table>` : ''}
    ${reasons}
  `
}

async function loadTeamReport(id) {
  try {
    renderTeamReport(await api(`/api/team/report?id=${encodeURIComponent(id)}`))
  } catch (error) {
    toast(`报告拉不到：${error.message}`)
  }
}

async function startTeam(event) {
  event?.preventDefault()
  const task = $('#teamTask').value.trim()
  if (!task) {
    toast('先写任务')
    return
  }
  const hint = $('#teamHint')
  hint.textContent = '提交中…'
  try {
    const body = {
      task,
      verify: parseVerifyLines($('#teamVerify').value),
      plan: $('#teamPlan').checked,
      rounds: Number($('#teamRounds').value) || 2,
    }
    const result = await api('/api/team/start', { method: 'POST', body: JSON.stringify(body) })
    hint.textContent = result.teamId ? `已开始 ${result.teamId}` : ''
    $('#teamTask').value = ''
    switchTab('team')
    loadTeam()
  } catch (error) {
    hint.textContent = ''
    toast(`启动失败：${error.message}`)
  }
}

async function abortTeam() {
  try {
    await api('/api/team/abort', { method: 'POST' })
    toast('已请求中止')
  } catch (error) {
    toast(`中止失败：${error.message}`)
  }
}

function initTeam() {
  $('#teamForm').addEventListener('submit', startTeam)
  $('#teamAbortBtn').addEventListener('click', abortTeam)
  loadTeam()
}


/* ------------------------------- 开发流程 ------------------------------- */

let workflowMeta = []

function pipelineHtml(view) {
  if (!view || !view.stages || view.stages.length === 0) return ''
  return view.stages
    .map((stage, index) => {
      const cls = stage.status === 'done' ? 'done' : stage.status === 'current' ? 'current' : 'pending'
      return `<span class="pipe-step ${cls}">${index + 1}. ${esc(stage.name)}</span>`
    })
    .join('<span class="pipe-arrow">→</span>')
}

function renderPipeline(el, view) {
  if (!el) return
  el.innerHTML = pipelineHtml(view)
  el.hidden = !view
}

function renderWorkflow(view) {
  renderPipeline($('#workflowPipeline'), view)
  const box = $('#workflowStages')
  if (!box) return
  if (workflowMeta.length === 0) {
    box.innerHTML = '<div class="run-empty">流程还没加载</div>'
    return
  }
  const statusOf = new Map(((view && view.stages) || []).map((stage) => [stage.id, stage.status]))
  box.innerHTML = workflowMeta
    .map((stage, index) => {
      const status = statusOf.get(stage.id) ?? 'pending'
      const label = status === 'done' ? '已完成' : status === 'current' ? '进行中' : '未开始'
      return `<details class="wf-card ${status}"${status === 'current' ? ' open' : ''}>
        <summary><span class="wf-index">${index + 1}</span><span class="wf-name">${esc(stage.name)}</span><span class="wf-status ${status}">${label}</span></summary>
        <div class="wf-body">
          <div class="wf-line"><b>文档</b><span>${esc(stage.docRef)}</span></div>
          <div class="wf-line"><b>原话</b><span>${esc(stage.docQuote)}</span></div>
          <div class="wf-line"><b>进入</b><span>${esc(stage.entry)}</span></div>
          <div class="wf-line"><b>退出</b><span>${esc(stage.exit)}</span></div>
          <div class="wf-line"><b>证据</b><span>${stage.evidence.map((item) => esc(item)).join('；')}</span></div>
          <div class="wf-line"><b>实现</b><span>${stage.implementation.map((item) => esc(item)).join('；')}</span></div>
          <div class="wf-line"><b>失败</b><span>${esc(stage.retry)}</span></div>
        </div>
      </details>`
    })
    .join('')
}

function applyWorkflow(view) {
  renderPipeline($('#runPipeline'), view)
  renderPipeline($('#teamPipeline'), view)
  renderWorkflow(view)
}

async function loadWorkflow() {
  try {
    const data = await api('/api/workflow')
    workflowMeta = data.stages || []
    applyWorkflow(data.view)
  } catch (error) {
    toast(`流程加载失败：${error.message}`)
  }
}

/* ------------------------------- 报告导出 ------------------------------- */

function downloadReport(url) {
  const link = document.createElement('a')
  link.href = url
  link.download = ''
  document.body.appendChild(link)
  link.click()
  link.remove()
}

function exportTeamReport() {
  if (!teamState || !teamState.id) {
    toast('还没有团队报告可导出')
    return
  }
  downloadReport(`/api/team/report.md?id=${encodeURIComponent(teamState.id)}`)
  toast('已开始下载团队报告 Markdown')
}

function exportRunReport() {
  if (!runState || !runState.id) {
    toast('还没有 Run 报告可导出')
    return
  }
  downloadReport(`/api/run/report.md?runId=${encodeURIComponent(runState.id)}`)
  toast('已开始下载 Run 报告 Markdown')
}

async function resumeTeam() {
  if (!teamState || !teamState.id) return
  try {
    const data = await api('/api/team/resume', { method: 'POST', body: JSON.stringify({ id: teamState.id }) })
    toast(data.teamId ? `续跑已开始 ${data.teamId}` : '续跑已开始')
    switchTab('team')
    loadTeam()
  } catch (error) {
    toast(`续跑失败：${error.message}`)
  }
}

function initWorkflow() {
  loadWorkflow()
  $('#runExportBtn').addEventListener('click', exportRunReport)
  $('#teamExportBtn').addEventListener('click', exportTeamReport)
  $('#teamResumeBtn').addEventListener('click', resumeTeam)
}

function switchTab(name) {
  $$('.tab').forEach((tab) => tab.classList.toggle('active', tab.dataset.tab === name))
  $('#tabFiles').hidden = name !== 'files'
  $('#tabDiff').hidden = name !== 'diff'
  $('#tabTodos').hidden = name !== 'todos'
  $('#tabRun').hidden = name !== 'run'
  $('#tabTeam').hidden = name !== 'team'
  $('#tabWorkflow').hidden = name !== 'workflow'
  if (name === 'team') loadTeam()
  if (name === 'workflow') loadWorkflow()
  if (name === 'diff') loadDiff()
}

/** 切到「改动」时补一次历史 diff（刷新页面后也能看到上一回合改了什么）。 */
async function loadDiff() {
  try {
    const data = await api(`/api/diff?turn=${state.lastTurn ?? 'last'}`)
    state.lastTurn = data.turn
    renderDiff(data.items)
  } catch {
    renderDiff([])
  }
}

/* ------------------------------- 桌面窗口 ------------------------------- */

function initDesktop() {
  if (!desktop) return
  $('#titlebar').hidden = false
  $('#desktopBadge').hidden = false
  $('#tbMin').addEventListener('click', () => desktop.minimize())
  $('#tbMax').addEventListener('click', async () => {
    const maximized = await desktop.toggleMaximize()
    setMaxIcon(maximized)
  })
  $('#tbClose').addEventListener('click', () => desktop.close())
  desktop.state().then((info) => setMaxIcon(info.maximized))
  desktop.onMaximizeChange?.(setMaxIcon)
  // 标题栏双击最大化 / 还原
  $('#tbDrag').addEventListener('dblclick', async () => {
    const maximized = await desktop.toggleMaximize()
    setMaxIcon(maximized)
  })
}

function setMaxIcon(maximized) {
  const node = $('#tbMaxIcon')
  if (node) node.innerHTML = `<use href="#${maximized ? 'i-win-restore' : 'i-win-max'}"/>`
}

/* ------------------------------- 事件绑定 ------------------------------- */

input.addEventListener('input', autosize)
input.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault()
    send()
  }
})
$('#composer').addEventListener('submit', (event) => {
  event.preventDefault()
  send()
})
abortBtn.addEventListener('click', () => api('/api/abort', { method: 'POST' }).catch(() => {}))

// 代码块复制（事件委托，流式重绘也不用重新绑定）
chat.addEventListener('click', async (event) => {
  const button = event.target.closest('[data-copy]')
  if (!button) return
  const code = button.closest('.code')?.querySelector('code')?.textContent ?? ''
  try {
    await navigator.clipboard.writeText(code)
    button.querySelector('span').textContent = '已复制'
    setTimeout(() => {
      const label = button.querySelector('span')
      if (label) label.textContent = '复制'
    }, 1500)
  } catch {
    toast('剪贴板不可用')
  }
})

$('#newSession').addEventListener('click', async () => {
  if (state.busy) return toast('等这一轮结束再新建')
  try {
    await api('/api/session/new', { method: 'POST' })
    toast('新会话')
  } catch (error) {
    toast(error.message)
  }
})

$('#compact').addEventListener('click', async () => {
  try {
    const data = await api('/api/compact', { method: 'POST' })
    toast(`已压缩到 ${data.contextTokens} tokens`)
  } catch (error) {
    toast(error.message)
  }
})

$('#togglePanel').addEventListener('click', () => {
  const app = $('#app')
  app.classList.toggle('panel-hidden')
  localStorage.setItem('mh-panel', app.classList.contains('panel-hidden') ? 'hidden' : 'shown')
})

$('#themeToggle').addEventListener('click', () => applyTheme(state.theme === 'dark' ? 'light' : 'dark'))

$('#permAllow').addEventListener('click', () => answerPermission(true))
$('#permDeny').addEventListener('click', () => answerPermission(false))

document.addEventListener('keydown', (event) => {
  if (state.pendingPermission) {
    if (event.key === 'y' || event.key === 'Y') answerPermission(true)
    if (event.key === 'n' || event.key === 'N' || event.key === 'Escape') answerPermission(false)
    return
  }
  if (event.key === 'Escape' && state.busy) api('/api/abort', { method: 'POST' }).catch(() => {})
})

$$('.tab').forEach((tab) => tab.addEventListener('click', () => switchTab(tab.dataset.tab)))

$('#undoTurn').addEventListener('click', async () => {
  try {
    const data = await api('/api/undo', { method: 'POST', body: JSON.stringify({ turn: state.lastTurn }) })
    toast(`已回滚 ${(data.restored || []).length} 个文件`)
    renderDiff([])
    loadDir('')
  } catch (error) {
    toast(error.message)
  }
})

$('#permMode').addEventListener('change', async (event) => {
  try {
    applyState(await api('/api/permission-mode', { method: 'POST', body: JSON.stringify({ mode: event.target.value }) }))
    toast(`权限模式：${event.target.selectedOptions[0].textContent}`)
  } catch (error) {
    toast(error.message)
  }
})

$('#sandbox').addEventListener('change', async (event) => {
  try {
    applyState(await api('/api/sandbox', { method: 'POST', body: JSON.stringify({ mode: event.target.value }) }))
    toast(`沙箱：${event.target.value}`)
  } catch (error) {
    toast(error.message)
  }
})

// ---- 模型服务设置 ----
$('#settingsBtn').addEventListener('click', openSettings)
$('#keyBadge').addEventListener('click', openSettings)
$('#setClose').addEventListener('click', closeSettings)
$('#setCancel').addEventListener('click', closeSettings)
$('#setSave').addEventListener('click', saveSettings)
$('#setTest').addEventListener('click', testSettings)
$('#setFetchModels').addEventListener('click', fetchModels)
$('#setKeyToggle').addEventListener('click', () => {
  const field = $('#setKey')
  const hidden = field.type === 'password'
  field.type = hidden ? 'text' : 'password'
  $('#setKeyToggle').textContent = hidden ? '隐藏' : '显示'
})
$('#settingsModal').addEventListener('click', (event) => {
  if (event.target === $('#settingsModal')) closeSettings()
})
document.addEventListener('keydown', (event) => {
  if ((event.ctrlKey || event.metaKey) && event.key === ',') {
    event.preventDefault()
    if ($('#settingsModal').hidden) openSettings()
    else closeSettings()
  }
  if (event.key === 'Escape' && !$('#settingsModal').hidden) closeSettings()
})

/* ------------------------------- 模型服务设置 ------------------------------- */

const settingsState = { presets: [], provider: '', hasKey: false }

function setStatus(text, tone = '') {
  const node = $('#setStatus')
  node.textContent = text
  node.className = `set-status${tone ? ` ${tone}` : ''}`
}

function currentPreset() {
  return settingsState.presets.find((p) => p.id === settingsState.provider)
}

function updateModelOptions(providerId) {
  const preset = settingsState.presets.find((p) => p.id === providerId)
  const list = $('#modelOptions')
  list.innerHTML = ''
  for (const model of preset?.models ?? []) {
    const option = document.createElement('option')
    option.value = model
    list.appendChild(option)
  }
}

function renderPresets(current) {
  const grid = $('#presetGrid')
  grid.innerHTML = ''
  for (const preset of settingsState.presets) {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = `preset${preset.id === current ? ' on' : ''}`
    btn.dataset.id = preset.id
    btn.innerHTML = `<span class="preset-name">${esc(preset.name)}</span><span class="preset-hint">${esc(preset.hint || '')}</span>`
    btn.addEventListener('click', () => selectPreset(preset))
    grid.appendChild(btn)
  }
}

function selectPreset(preset) {
  settingsState.provider = preset.id
  $$('.preset').forEach((node) => node.classList.toggle('on', node.dataset.id === preset.id))
  if (preset.baseUrl) $('#setBase').value = preset.baseUrl
  if (preset.models.length > 0) $('#setModel').value = preset.models[0]
  $('#setKey').placeholder = preset.needsKey ? 'sk-…' : '本地服务，可留空'
  $('#setTip').innerHTML = preset.keyUrl
    ? `申请 key：<a href="${esc(preset.keyUrl)}" target="_blank" rel="noreferrer">${esc(preset.keyUrl)}</a>`
    : esc(preset.hint || '')
  updateModelOptions(preset.id)
  setStatus('')
}

async function openSettings() {
  $('#settingsModal').hidden = false
  try {
    const data = await api('/api/settings')
    settingsState.presets = data.presets ?? []
    settingsState.provider = data.view.provider
    settingsState.hasKey = Boolean(data.view.hasKey)
    renderPresets(data.view.provider)
    $('#setBase').value = data.view.baseUrl ?? ''
    $('#setModel').value = data.view.model ?? ''
    $('#setKey').value = ''
    $('#setKey').type = 'password'
    $('#setKeyToggle').textContent = '显示'
    $('#setKey').placeholder = data.view.hasKey ? `已保存 ${data.view.keyMask}，留空则不修改` : 'sk-…'
    $('#setKeyState').textContent =
      data.view.keySource === 'env' ? '来自环境变量' : data.view.hasKey ? `已保存 ${data.view.keyMask}` : '未配置'
    $('#setFileHint').textContent = `存在 ${data.view.file}（只在本机，不上传）`
    const preset = currentPreset()
    $('#setTip').innerHTML = preset?.keyUrl
      ? `申请 key：<a href="${esc(preset.keyUrl)}" target="_blank" rel="noreferrer">${esc(preset.keyUrl)}</a>`
      : esc(preset?.hint ?? '')
    updateModelOptions(data.view.provider)
    setStatus('')
    $('#setBase').focus()
  } catch (error) {
    toast(error.message)
    $('#settingsModal').hidden = true
  }
}

function closeSettings() {
  $('#settingsModal').hidden = true
}

function settingsBody() {
  return {
    provider: settingsState.provider,
    baseUrl: $('#setBase').value.trim(),
    model: $('#setModel').value.trim(),
    apiKey: $('#setKey').value.trim(),
  }
}

async function testSettings() {
  setStatus('测试中…')
  try {
    const result = await api('/api/settings/test', { method: 'POST', body: JSON.stringify(settingsBody()) })
    if (result.ok) setStatus(`通了：${result.latencyMs} ms · ${result.model}${result.reply ? ` · 回复「${result.reply}」` : ''}`, 'ok')
    else setStatus(`失败：${result.error}`, 'bad')
  } catch (error) {
    setStatus(`失败：${error.message}`, 'bad')
  }
}

async function fetchModels() {
  setStatus('拉取中…')
  try {
    const result = await api('/api/settings/models', { method: 'POST', body: JSON.stringify(settingsBody()) })
    const list = $('#modelOptions')
    list.innerHTML = ''
    for (const model of result.models ?? []) {
      const option = document.createElement('option')
      option.value = model
      list.appendChild(option)
    }
    if (result.error) setStatus(`拉不到列表：${result.error}（可以手填模型名）`, 'bad')
    else if (!result.models?.length) setStatus('接口没返回模型列表，手填模型名即可', 'bad')
    else setStatus(`拉到 ${result.models.length} 个模型，点模型输入框可以选`, 'ok')
  } catch (error) {
    setStatus(`失败：${error.message}`, 'bad')
  }
}

async function saveSettings() {
  setStatus('保存中…')
  try {
    const data = await api('/api/settings', { method: 'POST', body: JSON.stringify(settingsBody()) })
    applyState(data.state)
    closeSettings()
    toast(`已切到 ${data.view.providerName} · ${data.view.model}`)
  } catch (error) {
    setStatus(error.message, 'bad')
  }
}

/* ------------------------------- 启动 ------------------------------- */

async function boot() {
  initTheme()
  initDesktop()
  if (localStorage.getItem('mh-panel') === 'hidden') $('#app').classList.add('panel-hidden')
  try {
    applyState(await api('/api/state'))
  } catch (error) {
    toast(`连不上后端：${error.message}`)
  }
  loadDir('')
  loadSessions()
  connect()
  initRun()
  initTeam()
  initWorkflow()
  bindHints()
  autosize()
  input.focus()
  // 第一次打开、还没 key 时直接把设置面板推到眼前，别让人到处找
  if (!state.hasKey && state.provider !== 'mock') openSettings()
}

boot()
