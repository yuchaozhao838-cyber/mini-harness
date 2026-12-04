// 自动清理打包产物：dist 里只留最近 N 个版本的安装包，顺手删打包中间文件。
//
// 用法：
//   node scripts/clean-dist.mjs                  # 留最近 2 个版本
//   node scripts/clean-dist.mjs --keep 1         # 只留最新一个
//   node scripts/clean-dist.mjs --dry-run        # 只看会删什么
//   node scripts/clean-dist.mjs --temp           # 连 %TEMP% 里的安装包副本和更新暂存一起清
//   node scripts/clean-dist.mjs --root some/dir  # 换目录（测试用）
import { existsSync, readdirSync, statSync, unlinkSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'

const args = process.argv.slice(2)
const flag = (name, fallback) => {
  const index = args.indexOf(`--${name}`)
  if (index === -1) return fallback
  const next = args[index + 1]
  return next && !next.startsWith('--') ? next : true
}

const root = resolve(String(flag('root', 'dist')))
const keep = Math.max(1, Number(flag('keep', 2)) || 2)
const dryRun = args.includes('--dry-run')
const withTemp = args.includes('--temp')

const INSTALLER = /^mini-harness-(\d+\.\d+\.\d+(?:[-+][\w.]+)?)-(setup|portable)\.exe(\.blockmap)?$/
const STAGING = /^mini-harness-desktop-.*\.nsis\.7z$/

function compareVersions(a, b) {
  const parse = (v) => {
    const [core, pre = ''] = v.split(/[-+]/, 2)
    const nums = core.split('.').map((n) => Number(n) || 0)
    return { nums, pre }
  }
  const left = parse(a)
  const right = parse(b)
  for (let i = 0; i < Math.max(left.nums.length, right.nums.length); i++) {
    const diff = (left.nums[i] ?? 0) - (right.nums[i] ?? 0)
    if (diff !== 0) return diff
  }
  // 正式版比同号预发布版新
  if (left.pre === right.pre) return 0
  if (!left.pre) return 1
  if (!right.pre) return -1
  return left.pre < right.pre ? -1 : 1
}

const mb = (bytes) => `${(bytes / 1024 / 1024).toFixed(1)} MB`
const removed = []

const dropped = new Set()
function drop(file) {
  const full = join(root, file)
  if (dropped.has(full) || !existsSync(full)) return
  dropped.add(full)
  const size = statSync(full).size
  removed.push({ file, size })
  if (!dryRun) unlinkSync(full)
}

if (!existsSync(root)) {
  console.log(`没有 ${root}，不用清`)
  process.exit(0)
}

const entries = readdirSync(root)
const byVersion = new Map()
for (const name of entries) {
  const match = name.match(INSTALLER)
  if (!match) continue
  const version = match[1]
  if (!byVersion.has(version)) byVersion.set(version, [])
  byVersion.get(version).push(name)
}

const versions = [...byVersion.keys()].sort(compareVersions).reverse()
const keepSet = new Set(versions.slice(0, keep))

for (const version of versions) {
  if (keepSet.has(version)) continue
  for (const file of byVersion.get(version)) drop(file)
}

// 打包中间文件（NSIS 压缩包）每次构建都会重新生成，构建成功后就是垃圾
for (const name of entries) {
  if (STAGING.test(name)) drop(name)
}

// 孤儿 blockmap：对应的 exe 已经不在了
for (const name of entries) {
  if (!name.endsWith('.exe.blockmap')) continue
  const exe = join(root, name.replace(/\.blockmap$/, ''))
  if (!existsSync(exe)) drop(name)
}

let tempFreed = 0
if (withTemp) {
  const temp = process.env.TEMP ?? process.env.TMP
  if (temp && existsSync(temp)) {
    for (const name of readdirSync(temp)) {
      if (!name.startsWith('mh-')) continue
      const full = join(temp, name)
      const isDir = statSync(full).isDirectory()
      // 只清我自己的临时物：安装包副本、CDP profile、测试日志
      if (!isDir && !/\.exe$|\.log$|\.txt$|\.cmd$|\.vbs$/.test(name)) continue
      if (!dryRun) rmSync(full, { recursive: true, force: true })
      tempFreed += isDir ? 0 : statSync(full, { throwIfNoEntry: false })?.size ?? 0
      removed.push({ file: `%TEMP%\\${name}`, size: 0 })
    }
  }
  const updater = join(process.env.LOCALAPPDATA ?? '', 'mini-harness-desktop-updater')
  if (existsSync(updater)) {
    const size = readdirSync(updater).reduce((sum, name) => {
      const full = join(updater, name)
      return sum + (statSync(full).isFile() ? statSync(full).size : 0)
    }, 0)
    if (!dryRun) rmSync(updater, { recursive: true, force: true })
    removed.push({ file: updater, size })
  }
}

const freed = removed.reduce((sum, item) => sum + item.size, 0)
if (removed.length === 0) {
  console.log(`dist 很干净：${versions.join(', ') || '（没有安装包）'}${versions.length > keep ? '' : `，保留 ${versions.length} 个版本`}`)
} else {
  console.log(dryRun ? '会删这些：' : '已删：')
  for (const item of removed) console.log(`  ${item.file}${item.size ? `  ${mb(item.size)}` : ''}`)
  console.log(`${dryRun ? '预计释放' : '释放'} ${mb(freed)}${tempFreed ? `（另有临时副本）` : ''}`)
}

const left = readdirSync(root).filter((name) => INSTALLER.test(name))
console.log(`保留 ${keepSet.size} 个版本：${[...keepSet].join(', ') || '无'}`)
console.log(`dist 现有安装产物 ${left.length} 个：${left.join(', ') || '无'}`)
