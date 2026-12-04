// 权限策略单元测试：模式、路径、命令、工具黑白名单。
import { decide, defaultRules, matchPath, matchCommand, describeMode, MODES } from '../src/permissions.ts'

const checks = []
function check(name, ok, detail = '') {
  checks.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? `\n      ${String(detail).slice(0, 300)}` : ''}`)
}

const rules = defaultRules()
const base = { rules, tool: 'write_file', risk: 'write', path: 'src/a.ts', autoApprove: false }

const act = (over) => decide({ ...base, ...over }).action

// 模式
check('read-only 拒绝写', act({ mode: 'read-only' }) === 'deny')
check('read-only 拒绝命令', act({ mode: 'read-only', tool: 'run_command', risk: 'exec', path: undefined, command: 'ls' }) === 'deny')
check('read-only 放行读', act({ mode: 'read-only', tool: 'read_file', risk: 'read' }) === 'allow')
check('ask 模式写要询问', act({ mode: 'ask' }) === 'ask')
check('ask 模式读放行', act({ mode: 'ask', tool: 'read_file', risk: 'read' }) === 'allow')
check('ask 模式命令要询问', act({ mode: 'ask', tool: 'run_command', risk: 'exec', path: undefined, command: 'npm test' }) === 'ask')
check('auto 模式写放行', act({ mode: 'auto' }) === 'allow')
check('auto 模式命令仍要询问', act({ mode: 'auto', tool: 'run_command', risk: 'exec', path: undefined, command: 'npm test' }) === 'ask')
check('yolo 全部放行', act({ mode: 'yolo', tool: 'run_command', risk: 'exec', path: undefined, command: 'anything' }) === 'allow')
check('--yes 覆盖一切', act({ mode: 'read-only', autoApprove: true }) === 'allow')

// 敏感路径
check('默认拦截读 .env', act({ mode: 'ask', tool: 'read_file', risk: 'read', path: '.env' }) === 'deny')
check('默认拦截写子目录 .env', act({ mode: 'yolo', path: 'config/.env' }) === 'deny')
check('默认拦截 .env.local', act({ mode: 'yolo', path: '.env.local' }) === 'deny')
check('默认拦截 .git 内部文件', act({ mode: 'yolo', path: '.git/config' }) === 'deny')
check('默认拦截 .pem', act({ mode: 'yolo', path: 'certs/server.pem' }) === 'deny')
check('普通文件不受影响', act({ mode: 'yolo', path: 'src/main.ts' }) === 'allow')

// 路径白名单
const withAllow = { ...rules, allowPaths: ['src/**', 'docs/**'] }
check('白名单路径在 ask 模式下直接放行', decide({ ...base, rules: withAllow, mode: 'ask' }).action === 'allow')
check('白名单外仍然询问', decide({ ...base, rules: withAllow, mode: 'ask', path: 'other/a.ts' }).action === 'ask')
check('deny 优先于 allow', decide({ ...base, rules: { ...withAllow, denyPaths: [...rules.denyPaths, 'src/secret/**'] }, mode: 'yolo', path: 'src/secret/a.ts' }).action === 'deny')

// 命令
const cmdRules = { ...rules, allowCommands: ['npm test', 'git status'] }
check('允许前缀的命令直接放行', decide({ ...base, rules: cmdRules, mode: 'ask', tool: 'run_command', risk: 'exec', path: undefined, command: 'npm test -- --watch' }).action === 'allow')
check('不在白名单的命令要询问', decide({ ...base, rules: cmdRules, mode: 'ask', tool: 'run_command', risk: 'exec', path: undefined, command: 'node build.js' }).action === 'ask')
check('拦截 rm -rf /', decide({ ...base, mode: 'yolo', tool: 'run_command', risk: 'exec', path: undefined, command: 'rm -rf /' }).action === 'deny')
check('拦截中间出现的危险片段', decide({ ...base, mode: 'yolo', tool: 'run_command', risk: 'exec', path: undefined, command: 'cd / && sudo rm -rf /tmp' }).action === 'deny')

// 工具名单
check('denyTools 通配符生效', decide({ ...base, rules: { ...rules, denyTools: ['run_*'] }, mode: 'yolo', tool: 'run_command', risk: 'exec', path: undefined, command: 'ls' }).action === 'deny')
check('allowTools 精确匹配放行', decide({ ...base, rules: { ...rules, allowTools: ['write_file'] }, mode: 'ask' }).action === 'allow')

// 匹配函数
check('matchPath 命中同名任意层级', matchPath('a/b/.env', '.env'))
check('matchPath 支持 ** 前缀', matchPath('x/y/z.ts', '**/*.ts'))
check('matchPath 不误伤', !matchPath('src/main.ts', '**/*.py'))
check('matchCommand 子串匹配', matchCommand('sudo rm -rf /tmp', 'rm -rf /'))
check('matchCommand 正则形式', matchCommand('npm run build', '/^npm run/'))
check('matchCommand 不误伤', !matchCommand('npm test', 'rm -rf'))

// 元信息
check('四种模式都有描述', MODES.every((m) => describeMode(m).length > 0))
check('decide 给出原因', decide({ ...base, mode: 'ask' }).reason.length > 0)

const failed = checks.filter((c) => !c.ok)
console.log(`\n${checks.length - failed.length}/${checks.length} 通过`)
process.exitCode = failed.length ? 1 : 0
