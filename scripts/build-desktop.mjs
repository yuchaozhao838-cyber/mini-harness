// 打包前准备：
// 1) 把当前 node.exe 复制进 app/，electron-builder 再把它塞进 resources/（目标机器不用装 Node）
// 2) 把根 package.json 的版本号同步到 app/package.json，避免两处漂移
import { copyFile, mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..')

// ---- 版本号同步 ----
const rootPkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
const appPkgPath = join(root, 'app', 'package.json')
const appPkg = JSON.parse(await readFile(appPkgPath, 'utf8'))
if (appPkg.version !== rootPkg.version) {
  appPkg.version = rootPkg.version
  await writeFile(appPkgPath, `${JSON.stringify(appPkg, null, 2)}\n`, 'utf8')
  console.log(`版本号同步：app/package.json → ${rootPkg.version}`)
}

// ---- 内置运行时 ----
const target = join(root, 'app', 'node.exe')
if (!existsSync(target)) {
  await mkdir(join(root, 'app'), { recursive: true })
  await copyFile(process.execPath, target)
  console.log(`已复制运行时：${process.execPath} → app/node.exe`)
} else {
  console.log('app/node.exe 已存在，跳过')
}

const info = await stat(target)
console.log(`app/node.exe ${(info.size / 1024 / 1024).toFixed(1)} MB`)
