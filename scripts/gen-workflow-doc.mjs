import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { formatWorkflowMarkdown } from '../src/workflow.ts'

// 由 src/workflow.ts 生成 docs/workflow.md；--check 只校验是否同步（测试用）
const out = resolve(dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..', 'docs', 'workflow.md')
const next = formatWorkflowMarkdown()
if (process.argv.includes('--check')) {
  let current = ''
  try {
    current = readFileSync(out, 'utf8')
  } catch {
    current = ''
  }
  if (current !== next) {
    console.error(`docs/workflow.md 和 src/workflow.ts 不同步：先跑 npm run workflow:doc`)
    process.exit(1)
  }
  console.log('docs/workflow.md 已同步')
  process.exit(0)
}
mkdirSync(dirname(out), { recursive: true })
writeFileSync(out, next, 'utf8')
console.log(`已生成 ${out}`)