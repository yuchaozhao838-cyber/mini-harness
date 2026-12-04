// @文件引用测试
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expandMentions, findMentions } from '../src/mentions.ts'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const ws = join(root, 'test', 'tmp-mention')

const checks = []
function check(name, ok, detail = '') {
  checks.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? `\n      ${String(detail).slice(0, 300)}` : ''}`)
}

await rm(ws, { recursive: true, force: true })
await mkdir(join(ws, 'src'), { recursive: true })
await writeFile(join(ws, 'src', 'a.ts'), 'export const a = 1\n')
await writeFile(join(ws, 'b.md'), '# 说明\n正文\n')
await writeFile(join(ws, 'big.txt'), 'x'.repeat(20_000))

// 解析
check('提取单个引用', findMentions('看下 @src/a.ts 有问题吗').join(',') === 'src/a.ts', JSON.stringify(findMentions('看下 @src/a.ts 有问题吗')))
check('提取多个引用', findMentions('@a.ts 和 @b.ts').length === 2)
check('去重', findMentions('@a.ts @a.ts').length === 1)
check('忽略单独 @', findMentions('@ 你好').length === 0)
check('去掉行尾标点', findMentions('看看 @src/a.ts，谢谢')[0] === 'src/a.ts', JSON.stringify(findMentions('看看 @src/a.ts，谢谢')))
check('括号里的引用', findMentions('（@src/a.ts）')[0] === 'src/a.ts', JSON.stringify(findMentions('（@src/a.ts）')))
check('没有引用返回空', findMentions('普通一句话').length === 0)

// 展开文件
const one = await expandMentions(ws, '看下 @src/a.ts')
check('展开后保留原话', one.text.startsWith('看下 @src/a.ts'), one.text.slice(0, 60))
check('展开后带文件内容', one.text.includes('export const a = 1'), one.text)
check('带代码块与语言', one.text.includes('```ts'), one.text)
check('带文件头标注', one.text.includes('【引用文件：src/a.ts】'), one.text)
check('files 列表正确', one.files.join(',') === 'src/a.ts', JSON.stringify(one.files))

// 目录
const dir = await expandMentions(ws, '看看 @src')
check('目录被展开成列表', dir.dirs.join(',') === 'src' && dir.text.includes('a.ts'), dir.text)
check('目录标记为引用目录', dir.text.includes('【引用目录：src】'), dir.text)

// 找不到
const missing = await expandMentions(ws, '看下 @nope.ts')
check('找不到时记录 missing', missing.missing.join(',') === 'nope.ts', JSON.stringify(missing.missing))
check('找不到时给出提示', missing.text.includes('找不到'), missing.text)

// 越界与截断
const outside = await expandMentions(ws, '看下 @../package.json')
check('禁止引用工作目录外', outside.files.length === 0 && outside.missing.length === 1, JSON.stringify(outside))

const big = await expandMentions(ws, '看下 @big.txt')
check('大文件被截断', big.text.includes('已截断'), big.text.slice(0, 80))
check('大文件内容不超过上限', big.text.length < 9_000, String(big.text.length))

// 数量上限
const many = await expandMentions(ws, '@src/a.ts @b.md @big.txt @nope1 @nope2 @nope3', { maxFiles: 2 })
check('超过上限时只展开前几个', many.files.length + many.dirs.length <= 2, JSON.stringify([many.files, many.dirs]))
check('超过上限有提示', many.text.includes('一次最多引用'), many.text)

// 没有引用时原样返回
const none = await expandMentions(ws, '就是普通一句话')
check('没有引用时文本不变', none.text === '就是普通一句话' && none.files.length === 0, none.text)

await rm(ws, { recursive: true, force: true })

const failed = checks.filter((c) => !c.ok)
console.log(`\n${checks.length - failed.length}/${checks.length} 通过`)
process.exitCode = failed.length ? 1 : 0
