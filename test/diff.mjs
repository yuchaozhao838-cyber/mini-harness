// 差异算法测试
import { diffStat, lineDiff } from '../src/diff.ts'

const checks = []
function check(name, ok, detail = '') {
  checks.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? `\n      ${String(detail).slice(0, 300)}` : ''}`)
}

check('内容相同返回空', lineDiff('a\nb', 'a\nb') === '')

const replaced = lineDiff('a\nb\nc', 'a\nB\nc')
check('替换显示 - 和 +', replaced.includes('- b') && replaced.includes('+ B'), replaced)
check('保留上下文行', replaced.includes('  a') && replaced.includes('  c'), replaced)
check('带增删统计', /\+1 \/ -1/.test(replaced), replaced)

const added = lineDiff('a\nb', 'a\nb\nc')
check('纯新增', added.includes('+ c') && !added.includes('- '), added)

const removed = lineDiff('a\nb\nc', 'a\nc')
check('纯删除', removed.includes('- b') && !removed.includes('+ '), removed)

const emptyToContent = lineDiff('', 'x\ny')
check('空文件到有内容', emptyToContent.includes('+ x') && emptyToContent.includes('+ y'), emptyToContent)

const contentToEmpty = lineDiff('x\ny', '')
check('内容到空文件', contentToEmpty.includes('- x') && contentToEmpty.includes('- y'), contentToEmpty)

const far = lineDiff(Array.from({ length: 40 }, (_, i) => `l${i}`).join('\n'), Array.from({ length: 40 }, (_, i) => `l${i}`).join('\n') + '\nnew')
check('远处的改动带省略号', far.includes('…') && far.includes('+ new'), far)

const tooBig = lineDiff(Array.from({ length: 900 }, () => 'x').join('\n'), Array.from({ length: 900 }, () => 'y').join('\n'))
check('超大文件降级提示', tooBig.includes('文件太大'), tooBig)

const stat = diffStat('a\nb\nc', 'a\nB\nc\nd')
check('diffStat 统计正确', stat.added === 2 && stat.removed === 1, JSON.stringify(stat))
check('diffStat 相同返回 0', diffStat('same', 'same').added === 0)

const crlf = lineDiff('a\r\nb', 'a\r\nc')
check('兼容 CRLF', crlf.includes('- b') && crlf.includes('+ c'), crlf)

const failed = checks.filter((c) => !c.ok)
console.log(`\n${checks.length - failed.length}/${checks.length} 通过`)
process.exitCode = failed.length ? 1 : 0
