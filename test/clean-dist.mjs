// 打包产物自动清理：只留最近 N 个版本，中间文件顺手删掉。
// 全程在临时目录里造假的 dist，不碰真实产物。
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const checks = []
function check(name, ok, detail = '') {
  checks.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? `\n      ${String(detail).slice(0, 300)}` : ''}`)
}

const root = mkdtempSync(join(tmpdir(), 'mh-clean-'))
const dist = join(root, 'dist')
mkdirSync(dist, { recursive: true })

const make = (name, size = 1024) => writeFileSync(join(dist, name), Buffer.alloc(size, 7))
for (const version of ['0.6.1', '0.6.2', '0.7.0', '0.7.1']) {
  make(`mini-harness-${version}-setup.exe`)
  make(`mini-harness-${version}-portable.exe`)
  make(`mini-harness-${version}-setup.exe.blockmap`, 16)
}
make('mini-harness-desktop-0.7.1-x64-2.nsis.7z')
make('builder-debug.yml', 32)
make('mini-harness-0.5.0-setup.exe.blockmap', 16) // 孤儿 blockmap：exe 不存在

const script = join(process.cwd(), 'scripts', 'clean-dist.mjs')
const run = (args) => spawnSync(process.execPath, [script, '--root', dist, ...args], { encoding: 'utf8' })

// ---- dry-run 不删东西 ----
const dry = run(['--keep', '2', '--dry-run'])
check('dry-run 正常退出', dry.status === 0, dry.stderr)
check('dry-run 说“会删”', dry.stdout.includes('会删'), dry.stdout)
check('dry-run 没真的删文件', existsSync(join(dist, 'mini-harness-0.6.1-setup.exe')))
check('dry-run 列出了老版本', dry.stdout.includes('mini-harness-0.6.1-setup.exe'), dry.stdout)

// ---- 真跑：留 2 个版本 ----
const real = run(['--keep', '2'])
check('清理正常退出', real.status === 0, real.stderr)
check('删掉了 0.6.1', !existsSync(join(dist, 'mini-harness-0.6.1-setup.exe')))
check('删掉了 0.6.2', !existsSync(join(dist, 'mini-harness-0.6.2-portable.exe')))
check('留住了 0.7.0', existsSync(join(dist, 'mini-harness-0.7.0-setup.exe')))
check('留住了最新版 0.7.1', existsSync(join(dist, 'mini-harness-0.7.1-portable.exe')))
check('老版本的 blockmap 跟着一起删', !existsSync(join(dist, 'mini-harness-0.6.1-setup.exe.blockmap')))
check('打包中间文件被删', !existsSync(join(dist, 'mini-harness-desktop-0.7.1-x64-2.nsis.7z')))
check('孤儿 blockmap 被删', !existsSync(join(dist, 'mini-harness-0.5.0-setup.exe.blockmap')))
check('不相干的文件不动', existsSync(join(dist, 'builder-debug.yml')))
check('输出里报释放了多少', /释放 \d+\.\d MB/.test(real.stdout), real.stdout)
check('输出里列出保留的版本', /0\.7\.1, 0\.7\.0|0\.7\.0, 0\.7\.1/.test(real.stdout), real.stdout)

// ---- 再跑一次：已经干净就不该报错 ----
const again = run(['--keep', '2'])
check('重复跑是幂等的', again.status === 0 && again.stdout.includes('很干净'), again.stdout)

// ---- keep 1：只留最新 ----
const one = run(['--keep', '1'])
check('--keep 1 只留最新版', one.status === 0 && !existsSync(join(dist, 'mini-harness-0.7.0-setup.exe')) && existsSync(join(dist, 'mini-harness-0.7.1-setup.exe')), one.stdout)

// ---- 目录不存在也不炸 ----
const missing = spawnSync(process.execPath, [script, '--root', join(root, 'nope')], { encoding: 'utf8' })
check('目录不存在时优雅退出', missing.status === 0 && missing.stdout.includes('不用清'), missing.stdout + missing.stderr)

// ---- 构建脚本自动带上清理 ----
const pkg = JSON.parse(await (await import('node:fs/promises')).readFile(join(process.cwd(), 'package.json'), 'utf8'))
check('dist 脚本构建后自动清理', String(pkg.scripts.dist).includes('clean-dist.mjs'), pkg.scripts.dist)
check('dist:local 脚本也自动清理', String(pkg.scripts['dist:local']).includes('clean-dist.mjs'), pkg.scripts['dist:local'])
check('有单独的 clean 命令', Boolean(pkg.scripts['clean:dist']), JSON.stringify(pkg.scripts['clean:dist']))

rmSync(root, { recursive: true, force: true })

const failed = checks.filter((c) => !c.ok)
console.log(`\n${checks.length - failed.length}/${checks.length} 通过`)
process.exitCode = failed.length ? 1 : 0
