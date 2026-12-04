// 0→1 模板：受控技术栈的最小可运行骨架。模板里的测试和检查脚本就是 0→1 任务的验收命令。
// 零依赖：模板文件全是纯文本，脚手架只写文件，不装包、不联网。
import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { VerifyCommand } from './run.ts'

export interface TemplateFile {
  path: string
  content: string
}

export interface Template {
  name: string
  title: string
  description: string
  files: TemplateFile[]
  /** 模板自带的验收命令（不含 id，脚手架时按顺序编号）。 */
  verify: Omit<VerifyCommand, 'id'>[]
}

const NODE_CLI_PKG = `${JSON.stringify(
  {
    name: 'app',
    version: '0.1.0',
    private: true,
    type: 'module',
    scripts: { test: 'node --test', start: 'node src/index.mjs' },
  },
  null,
  2,
)}\n`

const WEB_STATIC_PKG = `${JSON.stringify(
  {
    name: 'web-app',
    version: '0.1.0',
    private: true,
    type: 'module',
    scripts: { test: 'node --test', check: 'node scripts/check.mjs', start: 'node scripts/serve.mjs' },
  },
  null,
  2,
)}\n`

export const TEMPLATES: Template[] = [
  {
    name: 'node-cli',
    title: 'Node 命令行工具',
    description: '纯 ESM 的 CLI 骨架：参数解析、node:test 单测、可执行入口。',
    files: [
      { path: 'package.json', content: NODE_CLI_PKG },
      {
        path: '.gitignore',
        content: 'node_modules/\n*.log\n.mini-harness/\n',
      },
      {
        path: 'src/index.mjs',
        content: `// 命令行入口：把参数解析和业务逻辑分开，方便单测。
import { fileURLToPath } from 'node:url'

export function parseArgs(argv) {
  const options = { name: 'world', verbose: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--name' && argv[index + 1]) {
      options.name = argv[index + 1]
      index += 1
    } else if (arg === '--verbose') {
      options.verbose = true
    }
  }
  return options
}

export function greet(options) {
  const text = \`Hello, \${options.name}!\`
  return options.verbose ? \`[\${new Date().toISOString()}] \${text}\` : text
}

export function main(argv = process.argv.slice(2)) {
  const options = parseArgs(argv)
  console.log(greet(options))
  return 0
}

// 只有被直接执行时才跑 main（Windows 上路径要和 fileURLToPath 比，不能拼 file://）
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = main()
}
`,
      },
      {
        path: 'test/index.test.mjs',
        content: `import assert from 'node:assert'
import { test } from 'node:test'
import { greet, parseArgs } from '../src/index.mjs'

test('parseArgs 默认值', () => {
  assert.deepEqual(parseArgs([]), { name: 'world', verbose: false })
})

test('parseArgs 读 --name 与 --verbose', () => {
  assert.deepEqual(parseArgs(['--name', 'mini', '--verbose']), { name: 'mini', verbose: true })
})

test('greet 正常问候', () => {
  assert.equal(greet({ name: 'mini', verbose: false }), 'Hello, mini!')
})
`,
      },
      {
        path: 'README.md',
        content: `# app

Node 命令行工具骨架（模板 node-cli 生成）。

\`\`\`powershell
node src/index.mjs --name mini
npm test
\`\`\`
`,
      },
    ],
    verify: [
      { command: 'node --test', level: 'L1', proves: '模板单测通过' },
      { command: 'node src/index.mjs --name check', level: 'L2', proves: '命令行能跑起来' },
    ],
  },
  {
    name: 'web-static',
    title: '静态网页应用',
    description: '纯前端静态站骨架：index.html + 可测试的渲染函数 + 静态检查脚本。',
    files: [
      { path: 'package.json', content: WEB_STATIC_PKG },
      {
        path: '.gitignore',
        content: 'node_modules/\n*.log\n.mini-harness/\n',
      },
      {
        path: 'index.html',
        content: `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Web App</title>
    <link rel="stylesheet" href="./style.css" />
  </head>
  <body>
    <div id="app"></div>
    <script type="module" src="./app.js"></script>
  </body>
</html>
`,
      },
      {
        path: 'app.js',
        content: `// 渲染函数保持纯函数（返回字符串），这样在 Node 里也能单测。
export function render(state = { title: 'Hello', items: [] }) {
  const items = state.items.map((item) => \`<li>\${escapeHtml(item)}</li>\`).join('')
  return \`<h1>\${escapeHtml(state.title)}</h1><ul>\${items}</ul>\`
}

export function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char])
}

export function mount(element, state) {
  if (!element) throw new Error('mount 需要一个容器元素')
  element.innerHTML = render(state)
  return element
}

if (typeof document !== 'undefined') {
  const root = document.querySelector('#app')
  if (root) mount(root, { title: 'Hello', items: ['第一项'] })
}
`,
      },
      {
        path: 'style.css',
        content: `:root { color-scheme: light dark; }
body { margin: 0; font-family: system-ui, sans-serif; display: grid; place-items: center; min-height: 100vh; }
#app { max-width: 40rem; padding: 2rem; }
ul { line-height: 1.8; }
`,
      },
      {
        path: 'test/app.test.mjs',
        content: `import assert from 'node:assert'
import { test } from 'node:test'
import { escapeHtml, render } from '../app.js'

test('render 输出标题与列表', () => {
  const html = render({ title: '待办', items: ['写代码', '跑测试'] })
  assert.ok(html.includes('<h1>待办</h1>'))
  assert.ok(html.includes('<li>写代码</li>'))
  assert.ok(html.includes('<li>跑测试</li>'))
})

test('render 转义 HTML，避免注入', () => {
  const html = render({ title: '<script>alert(1)</script>', items: [] })
  assert.ok(!html.includes('<script>'))
  assert.ok(html.includes('&lt;script&gt;'))
})

test('escapeHtml 处理引号', () => {
  assert.equal(escapeHtml(\`a"b'c\`), 'a&quot;b&#39;c')
})
`,
      },
      {
        path: 'scripts/check.mjs',
        content: `// 静态检查：页面引用的资源真的存在、入口元素在、脚本能解析。零依赖。
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..')
const html = await readFile(join(root, 'index.html'), 'utf8')
const problems = []

if (!html.includes('id="app"')) problems.push('index.html 缺少 #app 容器')
if (!/<script[^>]+src="\\.\\/app\\.js"/.test(html)) problems.push('index.html 没有以模块方式引用 app.js')
if (!/<link[^>]+href="\\.\\/style\\.css"/.test(html)) problems.push('index.html 没有引用 style.css')
for (const file of ['app.js', 'style.css']) {
  if (!existsSync(join(root, file))) problems.push(\`缺少文件 \${file}\`)
}

if (problems.length > 0) {
  console.error(problems.join('\\n'))
  process.exit(1)
}
console.log('静态检查通过')
`,
      },
      {
        path: 'scripts/serve.mjs',
        content: `// 本地预览服务器（零依赖）：node scripts/serve.mjs [端口]
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { extname, join, resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..')
const port = Number(process.argv[2] ?? 5180)
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' }

createServer(async (req, res) => {
  const path = req.url === '/' ? '/index.html' : String(req.url).split('?')[0]
  const file = join(root, path)
  if (!file.startsWith(root)) {
    res.writeHead(403).end('forbidden')
    return
  }
  try {
    const body = await readFile(file)
    res.writeHead(200, { 'content-type': types[extname(file)] ?? 'application/octet-stream' })
    res.end(body)
  } catch {
    res.writeHead(404).end('not found')
  }
}).listen(port, '127.0.0.1', () => console.log(\`预览：http://127.0.0.1:\${port}\`))
`,
      },
      {
        path: 'README.md',
        content: `# web-app

静态网页应用骨架（模板 web-static 生成）。

\`\`\`powershell
node scripts/serve.mjs     # 本地预览
npm test                   # 渲染函数单测
npm run check              # 静态检查（资源引用、入口容器）
\`\`\`
`,
      },
    ],
    verify: [
      { command: 'node --test', level: 'L1', proves: '渲染函数单测通过' },
      { command: 'node scripts/check.mjs', level: 'L2', proves: '页面结构与资源引用正确' },
      {
        command: 'browser http://127.0.0.1:5181',
        level: 'L3',
        proves: '页面在真实浏览器里能打开、无控制台错误、无失败请求',
        browser: {
          url: 'http://127.0.0.1:5181',
          serve: 'node scripts/serve.mjs 5181',
          expect: [{ selector: '#app' }],
        },
      },
    ],
  },
]

export function templateNames(): string[] {
  return TEMPLATES.map((template) => template.name)
}

export function getTemplate(name: string): Template | undefined {
  return TEMPLATES.find((template) => template.name === name)
}

/** 模板自带的验收命令（按 V1、V2… 编号）。 */
export function templateVerify(name: string): VerifyCommand[] {
  const template = getTemplate(name)
  if (!template) return []
  return template.verify.map((command, index) => ({ ...command, id: `V${index + 1}` }))
}

export interface ScaffoldResult {
  template: string
  created: string[]
  skipped: string[]
}

/** 判断「像不像一个已有项目」的标记：只有这些存在才算，散落的任务文件（spec.json 等）不算。 */
const PROJECT_MARKERS = [
  'package.json',
  'index.html',
  'pyproject.toml',
  'requirements.txt',
  'Cargo.toml',
  'go.mod',
  'pom.xml',
  'build.gradle',
  'src',
  'app',
  'lib',
  'test',
  'tests',
]

/** 工作区里是否已经有「像项目」的东西（判断要不要拒绝覆盖）。 */
async function hasProjectFiles(workspace: string): Promise<boolean> {
  try {
    const entries = await readdir(workspace, { withFileTypes: true })
    return entries.some((entry) => PROJECT_MARKERS.includes(entry.name))
  } catch {
    return false
  }
}

/**
 * 把模板写进工作区。
 * 默认不覆盖已有项目；overwrite 时同名文件会被替换，其余文件保留。
 */
export type ScaffoldMode = 'new' | 'merge' | 'overwrite'

export async function scaffold(
  workspace: string,
  name: string,
  options: { mode?: ScaffoldMode; overwrite?: boolean; force?: boolean } = {},
): Promise<ScaffoldResult> {
  const template = getTemplate(name)
  if (!template) throw new Error(`没有这个模板：${name}（可用：${templateNames().join(', ')}）`)
  const mode: ScaffoldMode = options.mode ?? (options.overwrite || options.force ? 'overwrite' : 'new')
  if (mode === 'new' && (await hasProjectFiles(workspace))) {
    throw new Error(`工作区里已经有项目文件，模板不会覆盖（可以 merge 补齐缺失文件，或 overwrite 强制覆盖）`)
  }
  const created: string[] = []
  const skipped: string[] = []
  for (const file of template.files) {
    const abs = join(workspace, file.path)
    if (existsSync(abs) && mode !== 'overwrite') {
      skipped.push(file.path)
      continue
    }
    await mkdir(dirname(abs), { recursive: true })
    await writeFile(abs, file.content, 'utf8')
    created.push(file.path)
  }
  return { template: name, created, skipped }
}

/** 模板文件清单（给 --template 列表用）。 */
export function describeTemplates(): string {
  return TEMPLATES.map((template) => `- ${template.name}：${template.title} —— ${template.description}`).join('\n')
}

/** 读一个模板文件的默认内容（测试和预览用）。 */
export function templateFile(name: string, path: string): string | undefined {
  return getTemplate(name)?.files.find((file) => file.path === path)?.content
}

/** 模板已经落地了多少文件（用于决定 merge 还是直接开始）。 */
export function scaffoldedFiles(workspace: string, name: string): string[] {
  const template = getTemplate(name)
  if (!template) return []
  return template.files.filter((file) => existsSync(join(workspace, file.path))).map((file) => file.path)
}

/** 判断工作区是否适合从模板起步（空目录或只有隐藏文件）。 */
export async function isEmptyWorkspace(workspace: string): Promise<boolean> {
  if (!existsSync(workspace)) return true
  const project = await hasProjectFiles(workspace)
  return !project
}

/** 读 README 标题（0→1 任务里判断模板是否已落地）。 */
export async function readTemplateReadme(workspace: string): Promise<string | undefined> {
  try {
    return await readFile(join(workspace, 'README.md'), 'utf8')
  } catch {
    return undefined
  }
}
