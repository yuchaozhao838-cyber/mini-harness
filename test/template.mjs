// 0→1 模板测试：脚手架、模板自带的测试/检查命令真能跑、拒绝覆盖、模板元信息。
import { existsSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  TEMPLATES,
  describeTemplates,
  getTemplate,
  isEmptyWorkspace,
  scaffold,
  templateFile,
  templateNames,
  templateVerify,
} from '../src/template.ts'
import { execCommand } from '../src/verify.ts'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const ws = join(root, 'test', 'tmp-template')

const checks = []
function check(name, ok, detail = '') {
  checks.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? `\n      ${String(detail).slice(0, 500)}` : ''}`)
}

await rm(ws, { recursive: true, force: true })
await mkdir(ws, { recursive: true })

// ---------- 模板元信息 ----------
{
  const names = templateNames()
  check('至少有两个模板', names.length >= 2, JSON.stringify(names))
  check('模板名包含 node-cli 与 web-static', names.includes('node-cli') && names.includes('web-static'), JSON.stringify(names))
  check('每个模板都有标题和说明', TEMPLATES.every((tpl) => tpl.title && tpl.description), JSON.stringify(TEMPLATES.map((tpl) => tpl.name)))
  check('每个模板都有验收命令', TEMPLATES.every((tpl) => tpl.verify.length > 0), JSON.stringify(TEMPLATES.map((tpl) => tpl.verify.length)))
  check('每个模板至少一条 L1 验证', TEMPLATES.every((tpl) => tpl.verify.some((cmd) => cmd.level === 'L1')), JSON.stringify(TEMPLATES.map((tpl) => tpl.verify.map((c) => c.level))))
  check('未知模板返回 undefined', getTemplate('nope') === undefined)
  check('模板清单可读', describeTemplates().includes('node-cli') && describeTemplates().includes('web-static'), describeTemplates())
  check('能按名取模板文件', typeof templateFile('node-cli', 'package.json') === 'string')
  check('取不存在的模板文件返回 undefined', templateFile('node-cli', 'nope.txt') === undefined)
  const verify = templateVerify('web-static')
  check('模板验收命令自动编号', verify.length >= 2 && verify[0].id === 'V1' && verify[1].id === 'V2', JSON.stringify(verify.map((item) => item.id)))
  check('网页模板带 L3 浏览器验收', verify.some((item) => item.level === 'L3' && item.browser?.url), JSON.stringify(verify.map((item) => item.level)))
  check('未知模板的验收命令为空', templateVerify('nope').length === 0)
}

// ---------- node-cli 脚手架 ----------
{
  const target = join(ws, 'node-cli')
  check('空目录判定为可起步', (await isEmptyWorkspace(target)) === true)
  const result = await scaffold(target, 'node-cli')
  check('脚手架创建了 package.json', result.created.includes('package.json'), JSON.stringify(result.created))
  check('脚手架创建了源码入口', result.created.includes('src/index.mjs'), JSON.stringify(result.created))
  check('脚手架创建了单测', result.created.includes('test/index.test.mjs'), JSON.stringify(result.created))
  check('脚手架创建了 README', result.created.includes('README.md'), JSON.stringify(result.created))
  check('脚手架创建了 .gitignore', result.created.includes('.gitignore'), JSON.stringify(result.created))
  check('有文件后不再是空工作区', (await isEmptyWorkspace(target)) === false)

  const pkg = JSON.parse(await readFile(join(target, 'package.json'), 'utf8'))
  check('package.json 是 ESM', pkg.type === 'module', JSON.stringify(pkg))
  check('package.json 带 test 脚本', pkg.scripts?.test === 'node --test', JSON.stringify(pkg.scripts))

  const tests = await execCommand('node --test', { cwd: target, timeoutMs: 60_000 })
  check('模板自带的 node --test 通过', tests.exitCode === 0, tests.output.slice(-400))
  const cli = await execCommand('node src/index.mjs --name mini', { cwd: target, timeoutMs: 30_000 })
  check('模板 CLI 能跑并输出问候', cli.exitCode === 0 && cli.output.includes('Hello, mini!'), cli.output.slice(-300))
}

// ---------- web-static 脚手架 ----------
{
  const target = join(ws, 'web-static')
  const result = await scaffold(target, 'web-static')
  check('网页模板创建了 index.html', result.created.includes('index.html'), JSON.stringify(result.created))
  check('网页模板创建了 app.js', result.created.includes('app.js'), JSON.stringify(result.created))
  check('网页模板创建了静态检查脚本', result.created.includes('scripts/check.mjs'), JSON.stringify(result.created))
  check('网页模板创建了预览服务器', result.created.includes('scripts/serve.mjs'), JSON.stringify(result.created))

  const html = await readFile(join(target, 'index.html'), 'utf8')
  check('页面有 #app 容器', html.includes('id="app"'), html.slice(0, 200))
  check('页面以模块方式引用 app.js', /<script[^>]+type="module"[^>]+src="\.\/app\.js"/.test(html), html.slice(0, 300))

  const tests = await execCommand('node --test', { cwd: target, timeoutMs: 60_000 })
  check('网页模板的渲染函数单测通过', tests.exitCode === 0, tests.output.slice(-400))
  const staticCheck = await execCommand('node scripts/check.mjs', { cwd: target, timeoutMs: 30_000 })
  check('网页模板的静态检查通过', staticCheck.exitCode === 0 && staticCheck.output.includes('静态检查通过'), staticCheck.output.slice(-300))
}

// ---------- 覆盖保护 ----------
{
  const target = join(ws, 'occupied')
  await mkdir(target, { recursive: true })
  await writeFile(join(target, 'package.json'), '{ "name": "existing" }\n', 'utf8')
  let threw = ''
  try {
    await scaffold(target, 'node-cli')
  } catch (error) {
    threw = error instanceof Error ? error.message : String(error)
  }
  check('已有项目时拒绝覆盖', threw.includes('不会覆盖'), threw)
  const kept = await readFile(join(target, 'package.json'), 'utf8')
  check('拒绝时原文件没被改', kept.includes('existing'), kept)

  const forced = await scaffold(target, 'node-cli', { overwrite: true })
  check('overwrite 时覆盖同名文件', forced.created.includes('package.json'), JSON.stringify(forced.created))
  const replaced = JSON.parse(await readFile(join(target, 'package.json'), 'utf8'))
  check('覆盖后是新模板内容', replaced.scripts?.test === 'node --test', JSON.stringify(replaced))

  const unknown = await scaffold(join(ws, 'unknown'), 'nope').then(() => '').catch((error) => String(error.message))
  check('未知模板报错并列出可用模板', unknown.includes('没有这个模板') && unknown.includes('node-cli'), unknown)
}

// ---------- 模板不会被当成项目文件误判 ----------
{
  const target = join(ws, 'only-spec')
  await mkdir(target, { recursive: true })
  await writeFile(join(target, 'spec.json'), '{ "task": "x" }\n', 'utf8')
  check('只有 spec.json 的目录仍可起步', (await isEmptyWorkspace(target)) === true)
  const made = await scaffold(target, 'node-cli')
  check('散落文件不阻止脚手架', made.created.includes('package.json'), JSON.stringify(made.created))

  const merged = await scaffold(target, 'node-cli', { mode: 'merge' })
  check('merge 只补缺失文件', merged.created.length === 0 && merged.skipped.length > 0, JSON.stringify(merged))

  const target2 = join(ws, 'merge-partial')
  await mkdir(target2, { recursive: true })
  await writeFile(join(target2, 'package.json'), '{ "name": "mine" }\n', 'utf8')
  const partial = await scaffold(target2, 'node-cli', { mode: 'merge' })
  check('merge 保留已有文件并补齐其它', partial.created.includes('src/index.mjs') && partial.skipped.includes('package.json'), JSON.stringify(partial))
  const keptPkg = await readFile(join(target2, 'package.json'), 'utf8')
  check('merge 不改已有文件内容', keptPkg.includes('mine'), keptPkg)
}

{
  const target = join(ws, 'only-readme')
  await mkdir(target, { recursive: true })
  await writeFile(join(target, 'README.md'), '# 空的\n', 'utf8')
  check('只有 README 的目录仍可起步', (await isEmptyWorkspace(target)) === true)
  check('README 存在时脚手架照样能写', (await scaffold(target, 'node-cli')).created.length > 0)
}

await rm(ws, { recursive: true, force: true })
const failed = checks.filter((item) => !item.ok)
console.log(`\n${checks.length - failed.length}/${checks.length} 通过`)
process.exitCode = failed.length ? 1 : 0
