// Electron 外壳：拉起本地 harness 服务，再用无边框窗口装进去。
// 内核仍然是零依赖的 Node 程序，这里只负责「窗口 + 生命周期」。

const { appendFileSync, mkdirSync } = require('node:fs')
const { join, resolve } = require('node:path')

// ---- 启动日志：出问题时让用户能直接发这个文件 ----
// 注意：必须能在「被 ELECTRON_RUN_AS_NODE 当成 Node 跑」时也写得出来，
// 所以优先用环境变量定位，拿不到再问 Electron。
const LOG_DIR = (() => {
  const base = process.env.APPDATA ?? process.env.HOME ?? process.env.USERPROFILE ?? '.'
  return join(base, 'mini-harness')
})()
const LOG_FILE = join(LOG_DIR, 'desktop.log')

function log(...parts) {
  const line = `[${new Date().toISOString()}] ${parts.join(' ')}`
  try {
    mkdirSync(LOG_DIR, { recursive: true })
    appendFileSync(LOG_FILE, `${line}\n`, 'utf8')
  } catch {
    /* 日志写不了也不影响启动 */
  }
  if (process.env.MINI_HARNESS_DEBUG) console.log(line)
}

// 有些工具链（DSH、部分 IDE、某些安装器）会给子进程注入 ELECTRON_RUN_AS_NODE=1。
// 那个变量一旦在，Electron 就把自己当纯 Node 跑：不开窗口、静默退出 —— 用户看到的就是「点了没反应」。
// 这里自愈：清掉变量、重启一个真正的自己。注意 run-as-node 模式下 process.versions.electron 仍然有值，
// 所以不能拿它判断，只能看「变量在 + 不是我们重启出来的」。
if (process.env.ELECTRON_RUN_AS_NODE && !process.env.MINI_HARNESS_RELAUNCHED) {
  log('---- 被 ELECTRON_RUN_AS_NODE 当成 Node 跑，去掉变量重启自己 ----')
  try {
    const { spawn } = require('node:child_process')
    const env = { ...process.env, MINI_HARNESS_RELAUNCHED: '1' }
    delete env.ELECTRON_RUN_AS_NODE
    const child = spawn(process.execPath, process.argv.slice(1), { env, detached: true, stdio: 'ignore', cwd: process.cwd() })
    child.unref()
    log('已重启，pid=', child.pid)
    process.exit(0)
  } catch (error) {
    log('自愈重启失败:', error?.message ?? String(error))
  }
}

const electronApi = require('electron')
if (!electronApi || !electronApi.app) {
  log('FATAL 这个入口必须由 Electron 启动（当前是纯 Node）')
  console.error('[mini-harness] 这个入口必须由 Electron 启动：npm run desktop（或打包后的 exe）。')
  process.exit(1)
}

const { app, BrowserWindow, ipcMain, shell, nativeTheme, Menu, dialog } = electronApi
const { startHarnessServer } = require('./server.cjs')

const IS_PACKAGED = app.isPackaged
const ROOT = IS_PACKAGED ? process.resourcesPath : resolve(__dirname, '..')
const ENTRY = join(ROOT, 'app', 'src', 'main.ts')
const WEB_DIR = join(ROOT, 'app', 'web')

log('---- 启动 ----')
log('packaged=', IS_PACKAGED, 'root=', ROOT, 'electron=', process.versions.electron, 'node=', process.versions.node)
log('entry=', ENTRY, 'exists=', require('node:fs').existsSync(ENTRY))

let harness = null
let win = null

process.on('uncaughtException', (error) => {
  log('UNCAUGHT', error?.stack ?? String(error))
  try {
    dialog.showErrorBox('mini-harness 出错了', `${error?.message ?? error}\n\n日志：${LOG_FILE}`)
  } catch {
    /* 弹不出来就算了 */
  }
})
process.on('unhandledRejection', (reason) => log('UNHANDLED_REJECTION', String(reason)))

function defaultWorkspace() {
  if (process.env.MINI_HARNESS_CWD) return process.env.MINI_HARNESS_CWD
  return IS_PACKAGED ? app.getPath('home') : resolve(__dirname, '..', 'workspace', 'ts-demo')
}

function createWindow(url) {
  win = new BrowserWindow({
    width: 1360,
    height: 900,
    minWidth: 960,
    minHeight: 620,
    // 直接显示：不依赖 ready-to-show，避免「进程活着但窗口不出现」
    show: true,
    frame: false,
    backgroundColor: '#f7f9fe',
    titleBarStyle: 'hidden',
    icon: join(__dirname, 'icon.png'),
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  })
  log('window created')

  win.once('ready-to-show', () => {
    log('ready-to-show')
    if (!win.isVisible()) win.show()
    win.focus()
  })
  win.webContents.on('did-finish-load', () => log('did-finish-load'))
  win.webContents.on('did-fail-load', (_event, code, description, validatedUrl) => {
    log('did-fail-load', code, description, validatedUrl)
    showFatal(`窗口加载失败（${code} ${description}）\n${validatedUrl}`)
  })
  win.webContents.on('render-process-gone', (_event, details) => {
    log('render-process-gone', JSON.stringify(details))
  })
  win.on('unresponsive', () => log('window unresponsive'))
  win.on('closed', () => {
    win = null
  })
  win.on('maximize', () => win?.webContents.send('window:maximized', true))
  win.on('unmaximize', () => win?.webContents.send('window:maximized', false))

  // 外链一律丢给系统浏览器，不在应用窗口里打开
  win.webContents.setWindowOpenHandler(({ url: target }) => {
    if (/^https?:/.test(target)) shell.openExternal(target)
    return { action: 'deny' }
  })

  log('loading', url)
  win.loadURL(url).catch((error) => {
    log('loadURL failed', error?.message)
    showFatal(`窗口加载失败：${error?.message ?? error}`)
  })
  return win
}

function showFatal(message) {
  log('FATAL', message)
  const safe = String(message).replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' })[c])
  const html = `<!doctype html><meta charset="utf-8"><body style="margin:0;height:100vh;display:grid;place-items:center;background:#f7f9fe;color:#17202f;font:14px/1.7 -apple-system,'Segoe UI','Microsoft YaHei',sans-serif">
    <div style="max-width:620px;padding:28px">
      <div style="font-size:15px;font-weight:600;margin-bottom:10px">界面起不来</div>
      <div style="color:#9ba6ba;margin-bottom:14px">harness 服务没能在预期时间内就绪。下面是最新的错误：</div>
      <pre style="white-space:pre-wrap;background:#ffffff;border:1px solid rgba(255,255,255,.08);border-radius:10px;padding:12px;color:#ff7373;font-family:ui-monospace,Consolas,monospace;font-size:12px">${safe}</pre>
      <div style="color:#6a7488;margin-top:14px;font-size:12px">日志：<code style="color:#9ba6ba">${LOG_FILE.replace(/[<>&]/g, '')}</code><br>关掉重开一次；还不行就在仓库目录跑 <code>node src/main.ts --ui</code> 看真实报错。</div>
    </div></body>`
  const errorWin = new BrowserWindow({
    width: 760,
    height: 460,
    backgroundColor: '#f7f9fe',
    frame: false,
    webPreferences: { contextIsolation: true },
  })
  errorWin.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`)
}

function stopServer() {
  if (!harness) return
  log('stopping harness')
  harness.stop()
  harness = null
}

// 单实例：第二次双击就把已有窗口顶到前面
if (!app.requestSingleInstanceLock()) {
  log('另一个实例已在运行，退出')
  app.quit()
} else {
  app.on('second-instance', () => {
    log('second-instance')
    if (win) {
      if (win.isMinimized()) win.restore()
      win.show()
      win.focus()
    }
  })

  app.whenReady().then(async () => {
    log('app ready')
    Menu.setApplicationMenu(null)
    nativeTheme.themeSource = 'dark'
    try {
      harness = await startHarnessServer({
        root: ROOT,
        entry: ENTRY,
        cwd: defaultWorkspace(),
        onLine: (line) => log('[harness]', line),
      })
      log('server ready', harness.url)
      createWindow(harness.url)
    } catch (error) {
      showFatal(error instanceof Error ? error.message : String(error))
    }
  })

  app.on('window-all-closed', () => {
    log('window-all-closed')
    stopServer()
    app.quit()
  })

  app.on('before-quit', stopServer)

  ipcMain.handle('window:minimize', () => win?.minimize())
  ipcMain.handle('window:maximize', () => {
    if (!win) return false
    if (win.isMaximized()) win.unmaximize()
    else win.maximize()
    return win.isMaximized()
  })
  ipcMain.handle('window:close', () => win?.close())
  ipcMain.handle('window:state', () => ({
    maximized: Boolean(win?.isMaximized()),
    platform: process.platform,
  }))
  ipcMain.handle('app:info', () => ({
    version: app.getVersion(),
    electron: process.versions.electron,
    node: process.versions.node,
    packaged: IS_PACKAGED,
    root: ROOT,
    webDir: WEB_DIR,
    logFile: LOG_FILE,
  }))
}
