// 桌面壳测试：外壳静态约定 + 真实拉起服务（Electron 窗口本身要在有桌面的机器上跑）
import { readFileSync, existsSync, statSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const checks = []
function check(name, ok, detail = '') {
  checks.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? `\n      ${String(detail).slice(0, 300)}` : ''}`)
}

const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const mainCjs = readFileSync(join(root, 'app', 'main.cjs'), 'utf8')
const preload = readFileSync(join(root, 'app', 'preload.cjs'), 'utf8')
const serverCjs = readFileSync(join(root, 'app', 'server.cjs'), 'utf8')
const html = readFileSync(join(root, 'web', 'index.html'), 'utf8')
const appJs = readFileSync(join(root, 'web', 'app.js'), 'utf8')
const css = readFileSync(join(root, 'web', 'style.css'), 'utf8')
const builder = JSON.parse(readFileSync(join(root, 'electron-builder.json'), 'utf8'))

// ---- 静态约定 ----
check('package.json 的 main 指向 Electron 入口', pkg.main === 'app/main.cjs', pkg.main)
check('有 desktop / dist 脚本', Boolean(pkg.scripts.desktop && pkg.scripts.dist), JSON.stringify(pkg.scripts))
check('electron 在 devDependencies 里', Boolean(pkg.devDependencies?.electron), JSON.stringify(pkg.devDependencies))
check('运行时依赖仍然为零', !pkg.dependencies || Object.keys(pkg.dependencies).length === 0, JSON.stringify(pkg.dependencies))

check('主进程有单实例锁', mainCjs.includes('requestSingleInstanceLock'))
check('主进程用无边框窗口', mainCjs.includes('frame: false'))
check('主进程关掉了 nodeIntegration', mainCjs.includes('nodeIntegration: false'))
check('主进程开了 contextIsolation', mainCjs.includes('contextIsolation: true'))
check('主进程挂了 preload', mainCjs.includes('preload.cjs'))
check('主进程会拦外链交给系统浏览器', mainCjs.includes('setWindowOpenHandler') && mainCjs.includes('openExternal'))
check('主进程对 ELECTRON_RUN_AS_NODE 有兜底提示', mainCjs.includes('ELECTRON_RUN_AS_NODE'))
check('主进程会自愈 ELECTRON_RUN_AS_NODE（去掉变量重启自己）', /delete env\.ELECTRON_RUN_AS_NODE/.test(mainCjs) && mainCjs.includes('spawn(process.execPath'))
check('自愈有防重入标记，不会无限重启', mainCjs.includes('MINI_HARNESS_RELAUNCHED'))
check('日志路径不依赖 Electron（纯 Node 模式下也能写）', mainCjs.includes('process.env.APPDATA') && mainCjs.includes('desktop.log'))
check('窗口不等 ready-to-show 就先显示（避免看不见窗口）', /show:\s*true/.test(mainCjs) && mainCjs.includes('did-fail-load'))
check('启动日志写到 userData 下的 desktop.log', mainCjs.includes('desktop.log') && mainCjs.includes('appendFileSync'))
check('窗口关闭时杀掉服务进程', mainCjs.includes('stopServer') && mainCjs.includes('window-all-closed'))

check('preload 用 contextBridge 暴露', preload.includes('contextBridge.exposeInMainWorld'))
check('preload 不直接暴露 ipcRenderer', !/exposeInMainWorld\([^)]*ipcRenderer\s*[,)]/.test(preload))
check('窗口控制 IPC 齐全', ['window:minimize', 'window:maximize', 'window:close'].every((c) => mainCjs.includes(c)))

// ---- 打包配置 ----
const extras = builder.extraResources.map((e) => e.from)
check('打包带上内核 src', extras.includes('src'), JSON.stringify(extras))
check('打包带上前端 web', extras.includes('web'), JSON.stringify(extras))
check('打包带上 node 运行时', extras.includes('app/node.exe'), JSON.stringify(extras))
check('打包目标含 portable', JSON.stringify(builder.win.target).includes('portable'), JSON.stringify(builder.win.target))
check('打包目标含 nsis 安装版', JSON.stringify(builder.win.target).includes('nsis'), JSON.stringify(builder.win.target))
check('安装版是「可选目录 + 建快捷方式」的向导式', builder.nsis?.oneClick === false && builder.nsis?.createDesktopShortcut === true && builder.nsis?.createStartMenuShortcut === true, JSON.stringify(builder.nsis))
check('app 目录被当作 Electron app root', builder.directories?.app === 'app', JSON.stringify(builder.directories))
check('asar 只装外壳文件（不含 90MB 的 node.exe）', !builder.files.includes('node.exe') && builder.files.includes('server.cjs'), JSON.stringify(builder.files))
check('图标文件存在且是 ICO', existsSync(join(root, 'build', 'icon.ico')) && readFileSync(join(root, 'build', 'icon.ico')).subarray(0, 4).toString('hex') === '00000100')
check('PNG 图标文件存在', existsSync(join(root, 'app', 'icon.png')) && readFileSync(join(root, 'app', 'icon.png')).subarray(1, 4).toString('ascii') === 'PNG')

const appPkg = JSON.parse(readFileSync(join(root, 'app', 'package.json'), 'utf8'))
check('外壳 package.json 版本和根版本一致', appPkg.version === pkg.version, `${appPkg.version} vs ${pkg.version}`)
check('外壳 package.json 的 main 指向 main.cjs', appPkg.main === 'main.cjs', appPkg.main)

// ---- 前端约定 ----
check('HTML 有标题栏', html.includes('id="titlebar"'))
check('标题栏有拖拽区', html.includes('tb-drag'))
check('HTML 有窗口控制按钮', ['tbMin', 'tbMax', 'tbClose'].every((id) => html.includes(id)))
check('前端会检测桌面环境', appJs.includes('window.harnessDesktop'))
check('没有引用任何外部 CDN', !/(src|href)\s*=\s*["']https?:/i.test(html) && !/https?:\/\/(?!127\.0\.0\.1)/.test(css), 'index.html/style.css 里出现了外链')
check('主题变量存在', css.includes('--accent') && css.includes('data-theme="light"'))
check('深色主题不再是纯黑（底色亮度够）', /--bg: #1a2130/.test(css))
check('亮色主题是默认（没存过偏好时用 light）', appJs.includes("localStorage.getItem('mh-theme') ?? 'light'"))
check('背景带一层柔光渐变', css.includes('--glow') && css.includes('background: var(--glow), var(--bg)'))
check('前端有桌面版标记', html.includes('desktopBadge'))
check('面板里有「运行」标签', html.includes('data-tab="run"') && html.includes('id="tabRun"'))
check('运行面板有任务和验证命令输入', html.includes('id="runTask"') && html.includes('id="runVerify"'))
check('运行面板有开始/中止/继续按钮', html.includes('id="runStart"') && html.includes('id="runAbortBtn"') && html.includes('id="runResumeBtn"'))
check('运行面板会渲染验证证据', html.includes('id="runEvidence"') && appJs.includes('renderRun'))
check('前端会把验证命令行解析成命令', appJs.includes('parseVerifyLines') && appJs.includes("'L1'"))
check('前端订阅 run 事件', appJs.includes("case 'run':") && appJs.includes("api('/api/run/start'"))
check('运行面板样式存在', css.includes('.run-badge') && css.includes('.run-evidence') && css.includes('.run-log'))

// ---- 打包产物（跑过 npm run dist 才检查，没打包就跳过）----
const unpacked = join(root, 'dist', 'win-unpacked', 'resources')
if (existsSync(unpacked)) {
  check('产物里有内置 node 运行时', existsSync(join(unpacked, 'node.exe')))
  check('产物里有内核源码', existsSync(join(unpacked, 'app', 'src', 'main.ts')))
  check('产物里有前端资源', existsSync(join(unpacked, 'app', 'web', 'index.html')))
  check('产物里有 app.asar', existsSync(join(unpacked, 'app.asar')))
  try {
    const { listPackage } = require('@electron/asar')
    const entries = listPackage(join(unpacked, 'app.asar')).map((p) => p.replace(/\\/g, '/'))
    check('asar 里有外壳入口和 package.json', entries.includes('/main.cjs') && entries.includes('/package.json'), entries.join(' '))
    check('asar 里没有混进 node.exe', !entries.some((p) => p.includes('node.exe')), entries.join(' '))
  } catch (error) {
    check('能读取 app.asar 内容', false, error.message)
  }
  // 打包进去的 Electron 版本必须和钉住的版本一致（45.x 在部分 Win11 上起不来）
  const pinned = String(pkg.devDependencies?.electron ?? '').replace(/^[^\d]*/, '')
  const bundled = readFileSync(join(root, 'dist', 'win-unpacked', 'version'), 'utf8').trim()
  check(`产物里的 Electron 版本 = 钉住的 ${pinned}`, bundled === pinned, `产物 ${bundled} vs package.json ${pinned}`)
  const artifacts = existsSync(join(root, 'dist')) ? readdirSync(join(root, 'dist')) : []
  const portable = artifacts.filter((f) => f.endsWith('-portable.exe'))
  const setup = artifacts.filter((f) => f.endsWith('-setup.exe'))
  if (portable.length) {
    const size = statSync(join(root, 'dist', portable[0])).size
    check(`portable exe 已生成（${(size / 1024 / 1024).toFixed(0)} MB）`, size > 50 * 1024 * 1024, portable[0])
  }
  if (setup.length) {
    const size = statSync(join(root, 'dist', setup[0])).size
    check(`安装版 exe 已生成（${(size / 1024 / 1024).toFixed(0)} MB）`, size > 50 * 1024 * 1024, setup[0])
  }
} else {
  console.log('SKIP  打包产物检查（还没跑 npm run dist）')
}

// ---- 出问题时的自救入口 ----
for (const [file, needle] of [
  ['start-ui.cmd', '--ui --open'],
  ['start-desktop.cmd', 'electron.exe'],
  ['诊断.cmd', '诊断报告'],
]) {
  const full = join(root, file)
  check(`${file} 存在且能干活`, existsSync(full) && readFileSync(full, 'utf8').includes(needle), needle)
}

// ---- 启动器：绕开 ELECTRON_RUN_AS_NODE（实测「双击没反应」的根因） ----
const launchCmd = join(root, 'launch.cmd')
const launchVbs = join(root, 'launch.vbs')
check('launch.cmd 存在', existsSync(launchCmd))
check('launch.cmd 会清掉 ELECTRON_RUN_AS_NODE', existsSync(launchCmd) && readFileSync(launchCmd, 'utf8').includes('set "ELECTRON_RUN_AS_NODE="'))
check('launch.cmd 用 CRLF（LF 会被 cmd.exe 解析错乱）', existsSync(launchCmd) && readFileSync(launchCmd, 'utf8').includes('\r\n'))
check('launch.vbs 存在且转调 launch.cmd', existsSync(launchVbs) && readFileSync(launchVbs, 'utf8').includes('launch.cmd'))
check('launch.vbs 用 CRLF', existsSync(launchVbs) && readFileSync(launchVbs, 'utf8').includes('\r\n'))
check('launch.vbs 隐藏控制台（窗口样式 0）', existsSync(launchVbs) && /, 0, False/.test(readFileSync(launchVbs, 'utf8')))
check('诊断脚本也带 CRLF', readFileSync(join(root, '诊断.cmd'), 'utf8').includes('\r\n'))

// ---- 界面里的「模型服务」设置（配 key / 换第三方服务商） ----
const indexHtml = readFileSync(join(root, 'web', 'index.html'), 'utf8')
const providersTs = readFileSync(join(root, 'src', 'providers.ts'), 'utf8')
check('顶栏有设置入口（齿轮按钮）', indexHtml.includes('id="settingsBtn"'))
check('未配置 key 时顶栏有可点的提示', indexHtml.includes('id="keyBadge"') && indexHtml.includes('配置 API key'))
check('设置弹窗有服务商、地址、模型、key 四组输入', ['id="presetGrid"', 'id="setBase"', 'id="setModel"', 'id="setKey"'].every((id) => indexHtml.includes(id)))
check('设置弹窗有测试连接和拉模型列表', indexHtml.includes('id="setTest"') && indexHtml.includes('id="setFetchModels"'))
check('前端会拉 /api/settings 并渲染预设', appJs.includes("api('/api/settings')") && appJs.includes('renderPresets'))
check('前端保存后立刻应用新状态', appJs.includes("api('/api/settings', { method: 'POST'") && appJs.includes('applyState(data.state)'))
check('首次没 key 时自动弹出设置面板', appJs.includes('if (!state.hasKey') && appJs.includes('openSettings()'))
check('Ctrl+, 能打开设置', appJs.includes("event.key === ','"))
check('内核里有第三方服务商预设表', providersTs.includes('PRESETS') && providersTs.includes('siliconflow') && providersTs.includes('ollama'))
check('设置存在用户目录（不是项目目录）', providersTs.includes("'mini-harness', 'settings.json'"))
check('截图脚本存在（可复现地抓界面图）', existsSync(join(root, 'scripts', 'ui-shot.mjs')))
const installerNsh = join(root, 'build', 'installer.nsh')
check('安装脚本把快捷方式指向启动器', existsSync(installerNsh) && readFileSync(installerNsh, 'utf8').includes('launch.vbs'))
check('打包配置带上启动器文件', readFileSync(join(root, 'electron-builder.json'), 'utf8').includes('"launch.cmd"'))

// ---- 真跑一次服务启动逻辑 ----
const { startHarnessServer, freePort, nodeBinary } = require(join(root, 'app', 'server.cjs'))
check('server.cjs 导出启动函数', typeof startHarnessServer === 'function' && typeof freePort === 'function')
check('nodeBinary 在开发态用 PATH 里的 node', nodeBinary(root).endsWith('node.exe') || nodeBinary(root) === 'node', nodeBinary(root))

const port = await freePort()
check('能分到一个空闲端口', Number.isInteger(port) && port > 1024 && port !== 4317, String(port))

const started = await startHarnessServer({
  root,
  entry: join(root, 'src', 'main.ts'),
  cwd: join(root, 'workspace', 'ts-demo'),
  timeoutMs: 25_000,
})
check('外壳能拉起 harness 服务', Boolean(started.url), started.url)
check('端口是随机的、不是默认 4317', started.port !== 4317, String(started.port))

const state = await (await fetch(`${started.url}/api/state`)).json()
check('服务返回 state', state.workspace?.includes('ts-demo'), JSON.stringify(state.workspace))
check('state 里有工具列表', Array.isArray(state.tools) && state.tools.length > 0)

const page = await fetch(started.url)
const pageText = await page.text()
check('窗口能加载到界面', page.status === 200 && pageText.includes('mini-harness'), String(page.status))

// 停掉之后端口应该释放
started.stop()
let released = false
for (let i = 0; i < 40; i++) {
  await new Promise((r) => setTimeout(r, 250))
  try {
    await fetch(`${started.url}/api/state`, { signal: AbortSignal.timeout(500) })
  } catch {
    released = true
    break
  }
}
check('关闭外壳后服务进程被清理', released)

const failed = checks.filter((c) => !c.ok)
console.log(`\n${checks.length - failed.length}/${checks.length} 通过`)
process.exitCode = failed.length ? 1 : 0
