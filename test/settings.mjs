// 模型服务设置：预设表、key 存取/脱敏、参数校验、配置优先级、连通性测试。
// 全程离线：模型接口用本文件里的小服务器冒充 OpenAI 协议。
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defaultRules } from '../src/permissions.ts'
import { resolveConfig, reloadSettings } from '../src/config.ts'
import {
  applyToConfig,
  listModels,
  loadSettings,
  maskKey,
  normalizeSettings,
  presetOf,
  PRESETS,
  saveSettings,
  settingsFile,
  settingsView,
  testConnection,
  toChatUrl,
  toModelsUrl,
} from '../src/providers.ts'

const checks = []
function check(name, ok, detail = '') {
  checks.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? `\n      ${String(detail).slice(0, 400)}` : ''}`)
}

const dir = await mkdtemp(join(tmpdir(), 'mh-settings-'))
const settingsPath = join(dir, 'settings.json')

/* ------------------------------- 预设表 ------------------------------- */

check('预设服务商 >= 10 个', PRESETS.length >= 10, String(PRESETS.length))
check('预设 id 不重复', new Set(PRESETS.map((p) => p.id)).size === PRESETS.length)
check('每个预设都有名字、说明和默认地址（custom 除外）', PRESETS.every((p) => p.name && p.hint && (p.baseUrl || p.id === 'custom')))
check('默认第一个是 DeepSeek（国内直连最省事）', PRESETS[0].id === 'deepseek')
check('DeepSeek 默认地址正确', PRESETS[0].baseUrl === 'https://api.deepseek.com')
check('本地 Ollama 不需要 key', presetOf('ollama')?.needsKey === false)
check('自定义服务商不需要 key（可能是本地中转）', presetOf('custom')?.needsKey === false)
check('OpenAI 需要 key 且地址带 /v1', presetOf('openai')?.needsKey === true && presetOf('openai')?.baseUrl.endsWith('/v1'))
check('国内常见服务商都在列表里', ['deepseek', 'siliconflow', 'moonshot', 'zhipu', 'dashscope'].every((id) => presetOf(id)))
check('未知服务商返回 undefined', presetOf('nope') === undefined)

/* ------------------------------- URL 归一化 ------------------------------- */

check('toChatUrl 补 /chat/completions', toChatUrl('https://api.deepseek.com') === 'https://api.deepseek.com/chat/completions')
check('toChatUrl 去掉多余斜杠', toChatUrl('https://x.cn/v1/') === 'https://x.cn/v1/chat/completions')
check('toChatUrl 已经是完整地址就不动', toChatUrl('https://x.cn/v1/chat/completions') === 'https://x.cn/v1/chat/completions')
check('toModelsUrl 从 base 推出', toModelsUrl('https://x.cn/v1') === 'https://x.cn/v1/models')
check('toModelsUrl 从 chat 地址推出', toModelsUrl('https://x.cn/v1/chat/completions') === 'https://x.cn/v1/models')

/* ------------------------------- key 脱敏 ------------------------------- */

check('长 key 只露头尾', maskKey('sk-1234567890abcdef') === 'sk-1…cdef', maskKey('sk-1234567890abcdef'))
check('短 key 只露前两位', maskKey('abc') === 'ab…')
check('空 key 返回空串', maskKey('') === '' && maskKey(undefined) === '')
check('脱敏结果不含完整 key', !maskKey('sk-1234567890abcdef').includes('234567890'))

/* ------------------------------- 存取 ------------------------------- */

check('设置文件落在用户目录下', settingsFile({ APPDATA: 'C:\\Users\\x\\AppData\\Roaming' }).includes('mini-harness'))
check('没有文件时读出空对象', Object.keys(loadSettings(join(dir, 'nope.json'))).length === 0)

saveSettings({ provider: 'moonshot', apiKey: 'sk-moon-123456', baseUrl: 'https://api.moonshot.cn/v1', model: 'moonshot-v1-8k' }, settingsPath)
const loaded = loadSettings(settingsPath)
check('存进去再读出来一致', loaded.provider === 'moonshot' && loaded.apiKey === 'sk-moon-123456' && loaded.model === 'moonshot-v1-8k')
const raw = await readFile(settingsPath, 'utf8')
check('文件是 JSON 且带 updatedAt', raw.trim().startsWith('{') && raw.includes('updatedAt'))
check('写入的 JSON 是两空格缩进', raw.includes('\n  "provider"'))

await writeFile(settingsPath, '{ 坏掉的 json', 'utf8')
check('文件坏了不炸，读出空对象', Object.keys(loadSettings(settingsPath)).length === 0)
await writeFile(settingsPath, JSON.stringify({ provider: '不存在的服务商', apiKey: '  sk-a  ', model: ' m1 ' }), 'utf8')
const sanitized = loadSettings(settingsPath)
check('文件里不认识的服务商被忽略', sanitized.provider === undefined)
check('文件里的首尾空格被清掉', sanitized.apiKey === 'sk-a' && sanitized.model === 'm1')

/* ------------------------------- 校验 ------------------------------- */

check('默认落到 deepseek', normalizeSettings({ apiKey: 'sk-x' }).value?.provider === 'deepseek')
check('没填 key 时 DeepSeek 报错并给申请地址', normalizeSettings({ provider: 'deepseek' }).error?.includes('platform.deepseek.com'))
check('自定义没填地址报错', normalizeSettings({ provider: 'custom' }).error?.includes('base URL'))
check('非 http 协议被拒', normalizeSettings({ provider: 'custom', baseUrl: 'ftp://x' }).error?.includes('http'))
check('地址里有空格被拒', normalizeSettings({ provider: 'custom', baseUrl: 'http://a b' }).error?.includes('空格'))
check('不认识的服务商被拒', normalizeSettings({ provider: 'nope', apiKey: 'k' }).error?.includes('不认识'))

const moon = normalizeSettings({ provider: 'moonshot', apiKey: 'sk-abcdefgh' })
check('合法输入通过校验', moon.ok === true)
check('baseUrl 自动填预设地址', moon.value.baseUrl === 'https://api.moonshot.cn/v1')
check('model 自动填预设第一个', moon.value.model === 'moonshot-v1-8k')

const keep = normalizeSettings({ provider: 'moonshot', model: 'moonshot-v1-32k' }, { provider: 'moonshot', apiKey: 'sk-old-1234' })
check('key 留空时沿用已存的', keep.value.apiKey === 'sk-old-1234')
const cleared = normalizeSettings({ provider: 'ollama', clearKey: true }, { provider: 'moonshot', apiKey: 'sk-old-1234' })
check('clearKey 能清掉已存的 key', cleared.ok === true && cleared.value.apiKey === undefined)
check('Ollama 不填 key 也通过', normalizeSettings({ provider: 'ollama' }).ok === true)
check('Ollama 地址默认指向本机 11434', normalizeSettings({ provider: 'ollama' }).value.baseUrl === 'http://127.0.0.1:11434/v1')

/* ------------------------------- 灌进 config ------------------------------- */

const baseConfig = {
  provider: 'deepseek',
  apiKey: '',
  url: 'https://api.deepseek.com/chat/completions',
  model: 'deepseek-chat',
  system: 's',
  maxSteps: 4,
  tools: true,
  allowShell: false,
  yes: false,
  permissionMode: 'ask',
  rules: defaultRules(),
  projectConfig: null,
  temperature: 0,
  workspace: dir,
  verbose: false,
  contextLimit: 64000,
  autoCompact: false,
  sandbox: 'standard',
  allowOutsideWrites: false,
  autoCheck: false,
}
const live = { ...baseConfig }
applyToConfig(live, { provider: 'zhipu', apiKey: 'sk-glm-1', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-4-flash' })
check('applyToConfig 换服务商', live.provider === 'zhipu')
check('applyToConfig 换 url 并补全路径', live.url === 'https://open.bigmodel.cn/api/paas/v4/chat/completions')
check('applyToConfig 换模型', live.model === 'glm-4-flash')
check('applyToConfig 换 key', live.apiKey === 'sk-glm-1')

const ollamaCfg = { ...baseConfig }
applyToConfig(ollamaCfg, { provider: 'ollama', baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen2.5-coder:7b' })
check('本地服务没有 key 时塞占位串（协议要求带 Authorization）', ollamaCfg.apiKey === 'local-no-key')

/* ------------------------------- 视图 ------------------------------- */

const view = settingsView({ provider: 'siliconflow', apiKey: 'sk-sf-12345678', model: 'deepseek-ai/DeepSeek-V3' }, baseConfig, settingsPath)
check('视图里有服务商中文名', view.providerName === '硅基流动')
check('视图里 key 是脱敏的', view.keyMask === 'sk-s…5678', view.keyMask)
check('视图里标明 key 来源是设置文件', view.keySource === 'settings')
check('视图里带设置文件路径', view.file === settingsPath)
const mockView = settingsView({}, { ...baseConfig, provider: 'mock', apiKey: 'mock' }, settingsPath)
check('mock 模式下界面默认落在 DeepSeek', mockView.provider === 'deepseek')
check('mock 模式下不显示假 key', mockView.hasKey === false)

/* ------------------------------- 配置优先级 ------------------------------- */

const ws = join(dir, 'ws')
await (await import('node:fs/promises')).mkdir(join(ws, '.mini-harness'), { recursive: true })
await writeFile(join(ws, '.mini-harness', 'config.json'), JSON.stringify({ model: 'project-model' }), 'utf8')
const appdata = join(dir, 'appdata')
await (await import('node:fs/promises')).mkdir(join(appdata, 'mini-harness'), { recursive: true })
saveSettings({ provider: 'moonshot', apiKey: 'sk-file-key', baseUrl: 'https://api.moonshot.cn/v1', model: 'file-model' }, join(appdata, 'mini-harness', 'settings.json'))

const oldAppData = process.env.APPDATA
const oldKey = process.env.DEEPSEEK_API_KEY
const oldBase = process.env.MINI_HARNESS_BASE_URL
process.env.APPDATA = appdata
delete process.env.DEEPSEEK_API_KEY
delete process.env.MINI_HARNESS_BASE_URL

const fromFile = resolveConfig(['--cwd', ws])
check('设置文件里的服务商生效', fromFile.provider === 'moonshot', fromFile.provider)
check('设置文件里的 key 生效', fromFile.apiKey === 'sk-file-key')
check('设置文件里的模型优先于项目配置', fromFile.model === 'file-model', fromFile.model)
check('设置文件里的地址生效', fromFile.url === 'https://api.moonshot.cn/v1/chat/completions')

process.env.DEEPSEEK_API_KEY = 'sk-env-key'
const envWins = resolveConfig(['--cwd', ws])
check('环境变量里的 key 优先于设置文件', envWins.apiKey === 'sk-env-key', envWins.apiKey)

process.env.MINI_HARNESS_BASE_URL = 'https://proxy.example.com/v1'
const baseWins = resolveConfig(['--cwd', ws])
check('环境变量里的 base URL 优先', baseWins.url === 'https://proxy.example.com/v1/chat/completions', baseWins.url)

const flagWins = resolveConfig(['--cwd', ws, '--model', 'cli-model'])
check('--model 优先级最高', flagWins.model === 'cli-model')

const reloaded = reloadSettings({ ...baseConfig }, join(appdata, 'mini-harness', 'settings.json'))
check('reloadSettings 能重新灌一遍', reloaded.provider === 'moonshot' && reloaded.model === 'file-model')

if (oldAppData === undefined) delete process.env.APPDATA
else process.env.APPDATA = oldAppData
if (oldKey === undefined) delete process.env.DEEPSEEK_API_KEY
else process.env.DEEPSEEK_API_KEY = oldKey
if (oldBase === undefined) delete process.env.MINI_HARNESS_BASE_URL
else process.env.MINI_HARNESS_BASE_URL = oldBase

/* ------------------------------- 真发请求（本地假服务器） ------------------------------- */

let lastAuth = ''
let lastBody = null
const fake = createServer((req, res) => {
  lastAuth = String(req.headers.authorization ?? '')
  const chunks = []
  req.on('data', (chunk) => chunks.push(chunk))
  req.on('end', () => {
    if (req.url === '/v1/models') {
      if (lastAuth !== 'Bearer sk-good-key') {
        res.writeHead(401, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'invalid api key' } }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: [{ id: 'm-b' }, { id: 'm-a' }] }))
      return
    }
    try {
      lastBody = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    } catch {
      lastBody = null
    }
    if (lastAuth !== 'Bearer sk-good-key') {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'invalid api key' } }))
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ choices: [{ message: { content: 'pong' } }] }))
  })
})
await new Promise((done) => fake.listen(0, '127.0.0.1', done))
const fakePort = fake.address().port
const fakeBase = `http://127.0.0.1:${fakePort}/v1`

const models = await listModels({ baseUrl: fakeBase, apiKey: 'sk-good-key' })
check('能拉到模型列表', models.models.join(',') === 'm-a,m-b', JSON.stringify(models))
const modelsBad = await listModels({ baseUrl: fakeBase, apiKey: 'sk-bad-key' })
check('key 错时返回错误而不是抛异常', modelsBad.models.length === 0 && modelsBad.error.includes('401'), JSON.stringify(modelsBad))
const modelsNone = await listModels({ baseUrl: '' })
check('没填地址时给出明确提示', modelsNone.error.includes('base URL'))

const testOk = await testConnection({ baseUrl: fakeBase, apiKey: 'sk-good-key', model: 'gpt-x' })
check('测试连接成功', testOk.ok === true, JSON.stringify(testOk))
check('测试连接带回模型名和回复', testOk.model === 'gpt-x' && testOk.reply === 'pong')
check('测试连接记录耗时', testOk.latencyMs >= 0)
check('测试请求带上了 Authorization', lastAuth === 'Bearer sk-good-key')
check('测试请求是最小请求（max_tokens=8、非流式）', lastBody?.max_tokens === 8 && lastBody?.stream === false && lastBody?.model === 'gpt-x')

const testBad = await testConnection({ baseUrl: fakeBase, apiKey: 'sk-bad-key', model: 'gpt-x' })
check('key 错时把 401 原文带回来', testBad.ok === false && testBad.error.includes('401'), JSON.stringify(testBad))
const testNoUrl = await testConnection({ baseUrl: '', apiKey: 'k', model: 'm' })
check('没地址时不发请求直接报错', testNoUrl.ok === false && testNoUrl.error.includes('base URL'))
const testNoModel = await testConnection({ baseUrl: fakeBase, apiKey: 'k', model: '' })
check('没模型名时直接报错', testNoModel.ok === false && testNoModel.error.includes('模型'))
const testDead = await testConnection({ baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'k', model: 'm' }, 2000)
check('连不上时返回错误', testDead.ok === false && testDead.error.length > 0)

await new Promise((done) => fake.close(done))
await rm(dir, { recursive: true, force: true })

const passed = checks.filter((c) => c.ok).length
console.log(`\n${passed}/${checks.length} 通过`)
if (passed !== checks.length) process.exit(1)
