// 快照与回滚测试
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { SnapshotStore } from '../src/snapshot.ts'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const ws = join(root, 'test', 'tmp-snap')

const checks = []
function check(name, ok, detail = '') {
  checks.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? `\n      ${String(detail).slice(0, 300)}` : ''}`)
}

await rm(ws, { recursive: true, force: true })
await mkdir(join(ws, 'src'), { recursive: true })
const fileA = join(ws, 'src', 'a.txt')
const fileNew = join(ws, 'src', 'created.txt')
await writeFile(fileA, 'original content\nline 2\n')

const store = new SnapshotStore(ws, 'sess-1')

// 备份已存在文件
check('capture 已有文件返回 true', await store.capture(fileA, 1))
check('生成了备份条目', store.entries.length === 1 && store.entries[0].existed, JSON.stringify(store.entries))
check('备份文件真实存在', existsSync(store.entries[0].backup), store.entries[0].backup)
check('同一回合同一文件只备份一次', (await store.capture(fileA, 1)) === false)
check('entries 没重复增长', store.entries.length === 1)

// 记录新文件
check('capture 新文件', await store.capture(fileNew, 1))
check('新文件标记为不存在过', store.entries[1].existed === false && store.entries[1].backup === null)

// 改动文件
await writeFile(fileA, 'changed content\nline 2\n')
await writeFile(fileNew, 'brand new\n')

// 差异
const diffs = await store.diffOf()
check('diffOf 返回两个文件', diffs.length === 2, JSON.stringify(diffs.map((d) => d.rel)))
const aDiff = diffs.find((d) => d.rel.endsWith('a.txt'))
check('已存在文件的差异含增删', aDiff.diff.includes('- original content') && aDiff.diff.includes('+ changed content'), aDiff.diff)
const newDiff = diffs.find((d) => d.rel.endsWith('created.txt'))
check('新文件标记为新建', newDiff.diff.includes('新建文件'), newDiff.diff)

// 回滚
const undone = await store.undo()
check('undo 报告还原与删除', undone.restored.length === 1 && undone.deleted.length === 1, JSON.stringify(undone))
check('文件内容被还原', (await readFile(fileA, 'utf8')) === 'original content\nline 2\n', await readFile(fileA, 'utf8'))
check('新建的文件被删掉', !existsSync(fileNew))
check('回滚后条目清空', store.entries.length === 0)
check('没有快照时 undo 返回 -1', (await store.undo()).turn === -1)

// 多回合：只回滚最后一回合
await writeFile(fileA, 'v1\n')
await store.capture(fileA, 2)
await writeFile(fileA, 'v2\n')
await store.capture(fileA, 2)
await writeFile(fileA, 'v2-modified\n')
await store.capture(fileA, 3)
await writeFile(fileA, 'v3\n')
check('记录了多个回合', store.turns().join(',') === '2,3', store.turns().join(','))
const last = await store.undo()
check('默认回滚最后一回合', last.turn === 3, JSON.stringify(last))
check('回滚到第 3 回合之前的内容', (await readFile(fileA, 'utf8')) === 'v2-modified\n', await readFile(fileA, 'utf8'))
await store.undo()
check('再回滚到第 2 回合之前的内容', (await readFile(fileA, 'utf8')) === 'v1\n', await readFile(fileA, 'utf8'))

// 清单持久化
await writeFile(fileA, 'persisted\n')
await store.capture(fileA, 4)
await writeFile(fileA, 'after\n')
const reloaded = new SnapshotStore(ws, 'sess-1')
await reloaded.load()
check('清单能从磁盘恢复', reloaded.entries.length === 1 && reloaded.lastTurn === 4, JSON.stringify(reloaded.entries))
await reloaded.undo()
check('恢复后仍能回滚', (await readFile(fileA, 'utf8')) === 'persisted\n', await readFile(fileA, 'utf8'))

// 不同会话互不干扰
const other = new SnapshotStore(ws, 'sess-2')
await other.load()
check('不同会话清单隔离', other.entries.length === 0)

await rm(ws, { recursive: true, force: true })

const failed = checks.filter((c) => !c.ok)
console.log(`\n${checks.length - failed.length}/${checks.length} 通过`)
process.exitCode = failed.length ? 1 : 0
