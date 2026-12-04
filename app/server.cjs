// 纯 Node 部分：找端口、拉起 harness 服务、等它就绪。抽出来是为了能在测试里直接跑。
const { spawn } = require('node:child_process')
const { createServer } = require('node:net')
const { existsSync } = require('node:fs')
const { join } = require('node:path')

/** 找一个空闲端口，避免和用户已经开着的界面撞车。 */
function freePort() {
  return new Promise((done, fail) => {
    const probe = createServer()
    probe.unref()
    probe.on('error', fail)
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address()
      probe.close(() => done(port))
    })
  })
}

/** 打包后优先用随包带的 node.exe，开发时用 PATH 里的 node。 */
function nodeBinary(root) {
  const bundled = join(root, 'node.exe')
  if (existsSync(bundled)) return bundled
  return process.platform === 'win32' ? 'node.exe' : 'node'
}

async function waitForServer(url, { timeoutMs = 25_000, errorRef = { message: null } } = {}) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${url}/api/state`)
      if (response.ok) return await response.json()
    } catch {
      /* 还没起来 */
    }
    if (errorRef.message) throw new Error(errorRef.message)
    await new Promise((r) => setTimeout(r, 150))
  }
  throw new Error(`服务 ${Math.round(timeoutMs / 1000)} 秒内没起来${errorRef.message ? `：${errorRef.message}` : ''}`)
}

/**
 * 拉起 harness 服务。返回 { url, port, child, state, stop() }。
 * root 是仓库根（开发）或 resources 目录（打包后）。
 */
async function startHarnessServer({ root, entry, cwd, onLine, timeoutMs = 25_000 }) {
  const port = await freePort()
  const url = `http://127.0.0.1:${port}`
  const errorRef = { message: null }

  const child = spawn(nodeBinary(root), [entry, '--ui', '--port', String(port), '--cwd', cwd], {
    cwd: root,
    env: { ...process.env, MINI_HARNESS_UI: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })

  const collect = (chunk) => {
    for (const line of chunk.toString('utf8').split(/\r?\n/)) {
      if (!line.trim()) continue
      if (/错误|失败|Error|error/i.test(line)) errorRef.message = line.trim()
      onLine?.(line)
    }
  }
  child.stdout.on('data', collect)
  child.stderr.on('data', collect)
  child.on('exit', (code) => {
    if (code !== 0) errorRef.message = errorRef.message || `harness 进程退出（code ${code}）`
  })

  let state
  try {
    state = await waitForServer(url, { timeoutMs, errorRef })
  } catch (error) {
    killTree(child)
    throw error
  }

  return {
    url,
    port,
    child,
    state,
    stop: () => killTree(child),
  }
}

function killTree(child) {
  if (!child || child.killed) return
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore', windowsHide: true })
    } else {
      child.kill('SIGTERM')
    }
  } catch {
    /* 已经没了 */
  }
}

module.exports = { freePort, nodeBinary, waitForServer, startHarnessServer, killTree }
