// LSP 诊断测试：假语言服务器 + 检查命令后端 + 写后自动诊断
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  createDiagnosticsTool,
  diagnoseFiles,
  diagnoseProject,
  NO_BACKEND_HINT,
  parseCheckOutput,
  resolveBackend,
} from '../src/diagnostics.ts'
import { detectServer, findExecutable, findLocalExecutable, formatDiagnostics, languageIdFor, LspClient, relOfPath, uriKey } from '../src/lsp.ts'
import { defaultRules } from '../src/permissions.ts'
import { createTools } from '../src/tools.ts'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const ws = join(root, 'test', 'tmp-lsp')

const checks = []
function check(name, ok, detail = '') {
  checks.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? `\n      ${String(detail).slice(0, 400)}` : ''}`)
}

await rm(ws, { recursive: true, force: true })
await mkdir(ws, { recursive: true })
const goodPath = join(ws, 'good.ts')
const badPath = join(ws, 'bad.ts')
await writeFile(goodPath, 'export const ok = 1\n')
await writeFile(badPath, 'const x = 1\nconst y = BAD\n')

const fakeLsp = { command: process.execPath, args: [join(root, 'test', 'fake-lsp.mjs')] }

const baseCfg = {
  provider: 'deepseek',
  apiKey: 'test-key',
  url: 'http://127.0.0.1:9/v1/chat/completions',
  model: 'fake-model',
  system: 's',
  maxSteps: 3,
  tools: true,
  allowShell: true,
  yes: true,
  permissionMode: 'auto',
  rules: defaultRules(),
  projectConfig: null,
  temperature: 0,
  workspace: ws,
  verbose: false,
  contextLimit: 64000,
  autoCompact: false,
  sandbox: 'standard',
  allowOutsideWrites: false,
  autoCheck: true,
}

// 语言映射与探测
check('ts → typescript', languageIdFor('a.ts') === 'typescript', languageIdFor('a.ts'))
check('tsx → typescriptreact', languageIdFor('a.tsx') === 'typescriptreact')
check('py → python', languageIdFor('a.py') === 'python')
check('未知扩展名 → plaintext', languageIdFor('a.xyz') === 'plaintext')
check('支持自定义覆盖', languageIdFor('a.vue', { '.vue': 'vue' }) === 'vue')
check('能在 PATH 找到 node', Boolean(findExecutable('node')), String(findExecutable('node')))
check('找不到的可执行文件返回 null', findExecutable('definitely-not-a-real-binary-xyz') === null)

// URI 归一化：真实服务器会回 file:///c%3A/... 这种写法
check('uriKey 抹平盘符大小写', uriKey('file:///C:/a/b.ts') === uriKey('file:///c%3A/a/b.ts'), `${uriKey('file:///C:/a/b.ts')} vs ${uriKey('file:///c%3A/a/b.ts')}`)
check('uriKey 处理反斜杠', uriKey('file:///C:\\a\\b.ts') === uriKey('file:///C:/a/b.ts'), uriKey('file:///C:\\a\\b.ts'))
check('uriKey 不同文件不相等', uriKey('file:///C:/a.ts') !== uriKey('file:///C:/b.ts'))
check('relOfPath 相对化', relOfPath(ws, join(ws, 'src', 'a.ts')) === 'src/a.ts', relOfPath(ws, join(ws, 'src', 'a.ts')))

// 项目本地 node_modules/.bin 优先
{
  const binDir = join(ws, 'node_modules', '.bin')
  await mkdir(binDir, { recursive: true })
  const fakeBin = join(binDir, process.platform === 'win32' ? 'typescript-language-server.cmd' : 'typescript-language-server')
  await writeFile(fakeBin, '')
  check('能在 node_modules/.bin 找到', findLocalExecutable(ws, 'typescript-language-server') !== null, String(findLocalExecutable(ws, 'typescript-language-server')))
  const local = detectServer('a.ts', ws)
  check('探测优先用项目本地服务器', local !== null && local.command.includes('.bin'), JSON.stringify(local))
  check('没有本地安装时不误报', findLocalExecutable(ws, 'gopls') === null)
  await rm(binDir, { recursive: true, force: true })
}
const detected = detectServer('a.ts')
check('探测不抛错（装了返回 spec，没装返回 null）', detected === null || typeof detected.command === 'string', JSON.stringify(detected))

// 直接驱动客户端
{
  const client = await LspClient.start({ spec: fakeLsp, workspace: ws })
  const badText = await import('node:fs/promises').then((fs) => fs.readFile(badPath, 'utf8'))
  const { diagnostics, pending } = await client.diagnose([{ path: badPath, text: badText }])
  check('LSP 收到 2 条诊断', diagnostics.length === 2, JSON.stringify(diagnostics))
  check('没有超时文件', pending.length === 0, JSON.stringify(pending))
  check('第一条是 error 且行号正确', diagnostics[0]?.severity === 'error' && diagnostics[0]?.line === 2, JSON.stringify(diagnostics[0]))
  check('第二条是 warning', diagnostics[1]?.severity === 'warning', JSON.stringify(diagnostics[1]))
  check('诊断带相对路径', diagnostics[0]?.file === 'bad.ts', diagnostics[0]?.file)
  const report = formatDiagnostics(diagnostics, { backend: 'fake-lsp' })
  check('报告带文件:行:列', report.includes('bad.ts:2:4'), report)
  check('报告带 severity', report.includes('error') && report.includes('warning'), report)

  const clean = await client.diagnose([{ path: goodPath, text: 'export const ok = 1\n' }])
  check('干净文件没有诊断', clean.diagnostics.length === 0 && clean.pending.length === 0, JSON.stringify(clean))
  check('空诊断格式化为通过', formatDiagnostics([]).includes('诊断通过'))
  check('超时不等于通过', formatDiagnostics([], { pending: ['a.ts'] }).includes('诊断未完成'), formatDiagnostics([], { pending: ['a.ts'] }))
  await client.dispose()
}

// 超时路径：假服务器收到 BAD 才回，用不会回的 uri 模拟不响应
{
  const silentSpec = { command: process.execPath, args: [join(root, 'test', 'fake-lsp.mjs'), '--silent'] }
  const client = await LspClient.start({ spec: silentSpec, workspace: ws, timeoutMs: 300 })
  const { diagnostics, pending } = await client.diagnose([{ path: badPath, text: 'const y = BAD\n' }])
  check('服务器不回时进入 pending', pending.length === 1, JSON.stringify(pending))
  check('pending 时没有诊断', diagnostics.length === 0, JSON.stringify(diagnostics))
  await client.dispose()
}

// 后端选择
check('配置了 lsp 就用 lsp', resolveBackend({ ...baseCfg, lsp: fakeLsp }).kind === 'lsp')
check('没配置 lsp/check 时无后端', resolveBackend(baseCfg).kind === 'none')
check('配置了 check 就退化到 check', resolveBackend({ ...baseCfg, check: 'echo ok' }).kind === 'check')

// 检查命令输出解析
const tscOut = [
  "src/a.ts(3,5): error TS2304: Cannot find name 'x'.",
  'src/b.ts(10,1): warning TS6133: unused.',
  'src/c.ts:7:2 - error TS1005: expected ;',
  'some random log line',
].join('\n')
const parsed = parseCheckOutput(tscOut, ws)
check('解析 tsc 括号格式', parsed.some((d) => d.file === 'src/a.ts' && d.line === 3 && d.column === 5), JSON.stringify(parsed))
check('解析 tsc 冒号格式', parsed.some((d) => d.file === 'src/c.ts' && d.line === 7), JSON.stringify(parsed))
check('识别 warning', parsed.some((d) => d.severity === 'warning'), JSON.stringify(parsed))
check('忽略无关日志', parsed.length === 3, String(parsed.length))

// 走 LSP 后端的完整链路
{
  const cfg = { ...baseCfg, lsp: fakeLsp }
  const result = await diagnoseFiles(cfg, [badPath])
  check('diagnoseFiles 走 lsp', result.ok && result.backend === 'lsp', JSON.stringify(result))
  check('报告含具体错误', result.report.includes("Cannot find name 'BAD'"), result.report)

  const cleanResult = await diagnoseFiles(cfg, [goodPath])
  check('干净文件报告为通过', cleanResult.report.includes('诊断通过'), cleanResult.report)
}

// 走检查命令后端
{
  const cfg = {
    ...baseCfg,
    lsp: undefined,
    check: `${JSON.stringify(process.execPath)} -e "console.log('src/x.ts(2,3): error TS9999: boom')"`,
  }
  const result = await diagnoseFiles(cfg, [goodPath])
  check('diagnoseFiles 走 check', result.ok && result.backend === 'check', JSON.stringify(result))
  check('check 报告含解析出的错误', result.report.includes('boom'), result.report)

  const project = await diagnoseProject(cfg)
  check('全项目检查可用', project.ok && project.report.includes('boom'), project.report)
}

// 没有后端
{
  const result = await diagnoseFiles(baseCfg, [goodPath])
  check('没有后端时 ok=false', !result.ok && result.backend === 'none', JSON.stringify(result))
}

// diagnostics 工具
{
  const tool = createDiagnosticsTool({ ...baseCfg, lsp: fakeLsp })
  check('diagnostics 工具是只读', tool.risk === 'read')
  const out = await tool.run({ path: 'bad.ts' }, {})
  check('工具按相对路径检查', out.includes('Cannot find name'), out)
  const noPath = await tool.run({}, {})
  check('不给 path 且没配 check 时给提示', noPath.includes(NO_BACKEND_HINT.slice(0, 20)), noPath)
}

// 写文件后自动诊断
{
  const cfg = { ...baseCfg, lsp: fakeLsp }
  const diagnose = async (paths) => {
    const result = await diagnoseFiles(cfg, paths)
    return result.ok ? result.report : ''
  }
  const tools = createTools(cfg, { diagnose })
  const writeTool = tools.find((t) => t.spec.function.name === 'write_file')
  const badOut = await writeTool.run({ path: 'written-bad.ts', content: 'const z = BAD\n' }, {})
  check('写坏文件后自动带诊断', badOut.includes('Cannot find name'), badOut)
  const goodOut = await writeTool.run({ path: 'written-good.ts', content: 'export const ok = 1\n' }, {})
  check('写好文件后报告通过', goodOut.includes('诊断通过'), goodOut)

  const noCheckCfg = { ...cfg, autoCheck: false }
  const tools2 = createTools(noCheckCfg, { diagnose })
  const out2 = await tools2.find((t) => t.spec.function.name === 'write_file').run({ path: 'noc.ts', content: 'const q = BAD\n' }, {})
  check('--no-auto-check 时不跑诊断', !out2.includes('诊断'), out2)
}

await rm(ws, { recursive: true, force: true })

const failed = checks.filter((c) => !c.ok)
console.log(`\n${checks.length - failed.length}/${checks.length} 通过`)
process.exitCode = failed.length ? 1 : 0
