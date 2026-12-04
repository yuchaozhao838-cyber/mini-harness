// 无进展检测测试：四类打转模式的识别与提示语。
import { DEFAULT_LIMITS, ProgressTracker, signatureOf, stallGuidance } from '../src/progress.ts'

const checks = []
function check(name, ok, detail = '') {
  checks.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? `\n      ${String(detail).slice(0, 300)}` : ''}`)
}

// ---------- 错误签名 ----------
const a = signatureOf('Error at C:\\proj\\src\\a.ts:12:5 after 120ms')
const b = signatureOf('Error at D:\\other\\src\\b.ts:99:1 after 8ms')
check('同一类错误签名一致（路径/行号/耗时被归一）', a === b, `${a} vs ${b}`)
const c = signatureOf('TypeError: x is undefined')
check('不同错误签名不同', a !== c, `${a} vs ${c}`)
check('签名是短哈希', /^[0-9a-f]{12}$/.test(a), a)
check('空文本也能签名', /^[0-9a-f]{12}$/.test(signatureOf('')))

// ---------- 相同错误反复出现 ----------
{
  const tracker = new ProgressTracker()
  const sig = 'ReferenceError: foo is not defined\n  at x.js:3:1'
  tracker.observe({ step: 1, verify: { failedCount: 1, signature: sig } })
  tracker.observe({ step: 2, verify: { failedCount: 1, signature: sig } })
  check('错误出现 2 次还不算卡住', tracker.report().stalled === false, JSON.stringify(tracker.report()))
  tracker.observe({ step: 3, verify: { failedCount: 1, signature: sig } })
  const report = tracker.report()
  check('错误出现 3 次判定卡住', report.stalled === true, JSON.stringify(report))
  check('原因里说明是同一个错误', report.reasons.some((reason) => reason.includes('同一个错误')), JSON.stringify(report.reasons))
}

// ---------- 同文件反复修改 ----------
{
  const tracker = new ProgressTracker()
  for (let i = 0; i < 4; i++) tracker.observe({ step: i + 1, filePath: 'src/a.ts' })
  check('同文件改 4 次还不算卡住', tracker.report().stalled === false)
  tracker.observe({ step: 5, filePath: 'src/a.ts' })
  const report = tracker.report()
  check('同文件改 5 次判定卡住', report.stalled === true, JSON.stringify(report))
  check('原因里带文件名和次数', report.reasons.some((reason) => reason.includes('src/a.ts') && reason.includes('5')), JSON.stringify(report.reasons))
}

// ---------- 补丁反复撤销 ----------
{
  const tracker = new ProgressTracker()
  tracker.observe({ step: 1, diffHash: 'h1' })
  tracker.observe({ step: 2, diffHash: 'h2' })
  tracker.observe({ step: 3, diffHash: 'h1' })
  check('同一份改动出现 2 次不算', tracker.report().stalled === false)
  tracker.observe({ step: 4, diffHash: 'h1' })
  const report = tracker.report()
  check('同一份改动出现 3 次判定卡住', report.stalled === true, JSON.stringify(report))
  check('原因提到改了又撤回', report.reasons.some((reason) => reason.includes('撤回')), JSON.stringify(report.reasons))
}

// ---------- 失败数不收敛 ----------
{
  const tracker = new ProgressTracker()
  tracker.observe({ step: 1, verify: { failedCount: 3 } })
  tracker.observe({ step: 2, verify: { failedCount: 3 } })
  check('连续 2 轮没下降还不算', tracker.report().stalled === false)
  tracker.observe({ step: 3, verify: { failedCount: 3 } })
  const report = tracker.report()
  check('连续 3 轮失败数不降判定卡住', report.stalled === true, JSON.stringify(report))
  check('原因里带失败数变化', report.reasons.some((reason) => reason.includes('3 → 3 → 3')), JSON.stringify(report.reasons))
}

// ---------- 收敛中不算卡住 ----------
{
  const tracker = new ProgressTracker()
  tracker.observe({ step: 1, verify: { failedCount: 5 } })
  tracker.observe({ step: 2, verify: { failedCount: 3 } })
  tracker.observe({ step: 3, verify: { failedCount: 1 } })
  check('失败数在下降就不算卡住', tracker.report().stalled === false, JSON.stringify(tracker.report()))
}

// ---------- 全绿不卡住 ----------
{
  const tracker = new ProgressTracker()
  tracker.observe({ step: 1, verify: { failedCount: 0 } })
  tracker.observe({ step: 2, verify: { failedCount: 0 } })
  tracker.observe({ step: 3, verify: { failedCount: 0 } })
  check('没有失败不算卡住', tracker.report().stalled === false, JSON.stringify(tracker.report()))
}

// ---------- reset ----------
{
  const tracker = new ProgressTracker()
  const sig = 'same error'
  for (let i = 0; i < 3; i++) tracker.observe({ step: i + 1, verify: { failedCount: 1, signature: sig }, filePath: 'a.ts', diffHash: 'h' })
  check('reset 前是卡住的', tracker.report().stalled === true)
  tracker.reset()
  check('reset 后不再卡住', tracker.report().stalled === false, JSON.stringify(tracker.report()))
}

// ---------- 自定义阈值 ----------
{
  const tracker = new ProgressTracker({ sameFile: 2 })
  tracker.observe({ step: 1, filePath: 'a.ts' })
  tracker.observe({ step: 2, filePath: 'a.ts' })
  check('阈值可调', tracker.report().stalled === true, JSON.stringify(tracker.report()))
  check('默认阈值符合设计（3/5/3/3）', DEFAULT_LIMITS.sameError === 3 && DEFAULT_LIMITS.sameFile === 5 && DEFAULT_LIMITS.sameDiff === 3 && DEFAULT_LIMITS.noConverge === 3)
}

// ---------- 提示语 ----------
{
  const reasons = ['同一个错误已经出现 3 次']
  const first = stallGuidance(reasons, 1)
  check('第一次提示先缩小范围', first.includes('缩小范围') && first.includes(reasons[0]), first)
  const second = stallGuidance(reasons, 2)
  check('第二次提示要求回滚到检查点', second.includes('回退到最近一个通过验证的检查点'), second)
  check('提示语带具体原因', second.includes('同一个错误已经出现 3 次'))
}

const failed = checks.filter((c) => !c.ok)
console.log(`\n${checks.length - failed.length}/${checks.length} 通过`)
process.exitCode = failed.length ? 1 : 0
