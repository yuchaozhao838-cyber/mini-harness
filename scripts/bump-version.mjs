// 版本号统一升级脚本：node scripts/bump-version.mjs 0.6.2
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const next = process.argv[2]
if (!next || !/^\d+\.\d+\.\d+$/.test(next)) {
  console.error('用法: node scripts/bump-version.mjs 0.6.2')
  process.exit(1)
}

const root = process.cwd()
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const prev = pkg.version

const edit = (file, pairs) => {
  const path = join(root, file)
  let text = readFileSync(path, 'utf8')
  for (const [from, to] of pairs) text = text.split(from).join(to)
  writeFileSync(path, text)
  console.log(`更新 ${file}`)
}

edit('package.json', [[`"version": "${prev}"`, `"version": "${next}"`]])
edit('app/package.json', [[`"version": "${prev}"`, `"version": "${next}"`]])
edit('package-lock.json', [[`"version": "${prev}"`, `"version": "${next}"`]])
edit('src/main.ts', [[`v${prev}`, `v${next}`]])
edit('src/ui.ts', [[`v${prev}`, `v${next}`]])
edit('src/web.ts', [[`version: '${prev}'`, `version: '${next}'`]])
edit('docs/ui-api.md', [[`"version": "${prev}"`, `"version": "${next}"`]])
edit('README.md', [
  [`mini-harness-${prev}-`, `mini-harness-${next}-`],
  [`v${prev} · Web UI`, `v${next} · Web UI`],
])
edit('start-ui.cmd', [[`mini-harness-${prev}-setup.exe`, `mini-harness-${next}-setup.exe`]])

console.log(`\n版本 ${prev} -> ${next}`)
