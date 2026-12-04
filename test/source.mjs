// 第三方来源证据测试：GitHub 只读接入（本地假 API）、固定提交、许可证判定、落盘。
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  LICENSE_POLICY,
  LICENSE_POLICY_VERSION,
  decideLicense,
  blockedSources,
  describePolicy,
  describeSource,
  fetchRepoMeta,
  guessLicense,
  licenseVerdict,
  listSources,
  parseSourceInput,
  resolveGithubSource,
  saveSource,
  sourcesPath,
} from '../src/source.ts'

const checks = []
function check(name, ok, detail = '') {
  checks.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? `\n      ${String(detail).slice(0, 400)}` : ''}`)
}

// ---------- 输入解析 ----------
{
  check('解析 owner/repo', parseSourceInput('nodejs/node')?.repo === 'nodejs/node')
  check('解析 owner/repo@ref', parseSourceInput('nodejs/node@v20.0.0')?.ref === 'v20.0.0', JSON.stringify(parseSourceInput('nodejs/node@v20.0.0')))
  check('解析 GitHub URL', parseSourceInput('https://github.com/nodejs/node')?.repo === 'nodejs/node')
  check('解析带 .git 的 URL', parseSourceInput('https://github.com/nodejs/node.git')?.repo === 'nodejs/node')
  check('拒绝乱写', parseSourceInput('随便写的') === undefined)
  check('拒绝只有 owner', parseSourceInput('nodejs/') === undefined)
}

// ---------- 许可证判定 ----------
{
  check('MIT 放行', licenseVerdict('MIT') === 'allow')
  check('Apache-2.0 放行', licenseVerdict('Apache-2.0') === 'allow')
  check('BSD-3-Clause 放行', licenseVerdict('BSD-3-Clause') === 'allow')
  check('MPL-2.0 需确认', licenseVerdict('MPL-2.0') === 'review')
  check('LGPL-3.0 需确认', licenseVerdict('LGPL-3.0-only') === 'review')
  check('GPL-3.0 禁止', licenseVerdict('GPL-3.0-only') === 'block')
  check('AGPL-3.0 禁止', licenseVerdict('AGPL-3.0-only') === 'block')
  check('SSPL 禁止', licenseVerdict('SSPL-1.0') === 'block')
  check('未知许可证需确认', licenseVerdict(undefined) === 'review' && licenseVerdict('SomeCustomLicense') === 'review')
  check('大小写兜底：apache-2.0', licenseVerdict('apache-2.0') === 'allow')
  check('没有许可证在禁止名单里重复', LICENSE_POLICY.allow.every((item) => licenseVerdict(item) === 'allow'))

  check('从文本猜 MIT', guessLicense('MIT License\n\nCopyright (c) 2024 x') === 'MIT')
  check('从文本猜 Apache', guessLicense('Apache License, Version 2.0') === 'Apache-2.0')
  check('从文本猜 AGPL', guessLicense('GNU AFFERO GENERAL PUBLIC LICENSE Version 3') === 'AGPL-3.0-only')
  check('从文本猜 BSD-3', guessLicense('Redistribution and use in source and binary forms\n3. Neither the name of the copyright holder') === 'BSD-3-Clause')
  check('猜不出返回 undefined', guessLicense('随便一段话') === undefined)

  check('策略表可读', describePolicy().includes('放行') && describePolicy().includes('禁止'), describePolicy())

  const mitDecision = decideLicense('MIT')
  check('判定记录策略版本', mitDecision.policyVersion === LICENSE_POLICY_VERSION && mitDecision.policyVersion.length > 0, JSON.stringify(mitDecision))
  check('判定记录命中规则（名单）', mitDecision.rule === 'allow-list', JSON.stringify(mitDecision))
  check('禁止项命中 block-list', decideLicense('GPL-3.0-only').rule === 'block-list')
  check('前缀兜底标成 prefix-fallback', decideLicense('apache-2.0').rule === 'prefix-fallback', JSON.stringify(decideLicense('apache-2.0')))
  check('未知许可证标 unknown 规则', decideLicense(undefined).rule === 'unknown' && decideLicense(undefined).verdict === 'review')
  check('licenseVerdict 与 decideLicense 一致', licenseVerdict('MIT') === decideLicense('MIT').verdict)
}

// ---------- 假 GitHub API ----------
{
  const server = createServer((req, res) => {
    const send = (status, payload) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(payload))
    }
    if (req.url === '/repos/mit/demo') {
      send(200, { full_name: 'mit/demo', html_url: 'https://github.com/mit/demo', default_branch: 'main', license: { spdx_id: 'MIT', name: 'MIT License' } })
      return
    }
    if (req.url === '/repos/gpl/demo') {
      send(200, { full_name: 'gpl/demo', html_url: 'https://github.com/gpl/demo', default_branch: 'trunk', license: { spdx_id: 'GPL-3.0', name: 'GNU GPL v3' } })
      return
    }
    if (req.url === '/repos/empty/demo') {
      send(200, { full_name: 'empty/demo', html_url: 'https://github.com/empty/demo', default_branch: 'main' })
      return
    }
    if (req.url === '/repos/mit/demo/commits/main') {
      send(200, { sha: 'a'.repeat(40) })
      return
    }
    if (req.url === '/repos/gpl/demo/commits/trunk') {
      send(200, { sha: 'b'.repeat(40) })
      return
    }
    if (req.url === '/repos/mit/demo/commits/v1.2.3') {
      send(200, { sha: 'c'.repeat(40) })
      return
    }
    if (req.url === '/repos/empty/demo/commits/main') {
      send(500, { message: 'boom' })
      return
    }
    if (req.url === '/repos/noassert/demo') {
      send(200, { full_name: 'noassert/demo', html_url: 'https://github.com/noassert/demo', default_branch: 'main', license: { spdx_id: 'NOASSERTION', name: 'Other' } })
      return
    }
    if (req.url === '/repos/noassert/demo/commits/main') {
      send(200, { sha: 'd'.repeat(40) })
      return
    }
    if (req.url === '/repos/noassert/demo/license') {
      const text = 'GNU GENERAL PUBLIC LICENSE\nVersion 3, 29 June 2007\n'
      send(200, { license: { spdx_id: 'NOASSERTION' }, encoding: 'base64', content: Buffer.from(text, 'utf8').toString('base64') })
      return
    }
    if (req.url === '/repos/ratelimit/demo') {
      send(403, { message: 'rate limited' })
      return
    }
    send(404, { message: 'not found' })
  })
  await new Promise((done) => server.listen(0, '127.0.0.1', done))
  const apiBase = `http://127.0.0.1:${server.address().port}`
  const options = { apiBase }
  try {
    const mit = await resolveGithubSource('mit/demo', options)
    check('解析 MIT 来源', mit.repo === 'mit/demo' && mit.license === 'MIT' && mit.licenseVerdict === 'allow', JSON.stringify(mit))
    check('固定到具体 commit', mit.commit === 'a'.repeat(40), String(mit.commit))
    check('记录时间戳', typeof mit.retrievedAt === 'string' && mit.retrievedAt.includes('T'), String(mit.retrievedAt))
    check('来源记录带策略证据', mit.policyVersion === LICENSE_POLICY_VERSION && mit.rule === 'allow-list', JSON.stringify(mit))

    const tagged = await resolveGithubSource('mit/demo@v1.2.3', options)
    check('指定 tag 时固定到 tag 的 commit', tagged.commit === 'c'.repeat(40) && tagged.ref === 'v1.2.3', JSON.stringify(tagged))

    const gpl = await resolveGithubSource('gpl/demo', options)
    check('GPL 来源判 block', gpl.licenseVerdict === 'block' && gpl.license === 'GPL-3.0', JSON.stringify(gpl))

    const unknown = await resolveGithubSource('empty/demo', options)
    check('没有许可证判 review', unknown.licenseVerdict === 'review', JSON.stringify(unknown))
    check('拿不到 commit 时写备注', typeof unknown.note === 'string' && unknown.note.includes('commit'), String(unknown.note))

    const noassert = await resolveGithubSource('noassert/demo', options)
    check('NOASSERTION 时按 LICENSE 文本兜底判 block', noassert.licenseVerdict === 'block' && noassert.license === 'GPL-3.0-only', JSON.stringify(noassert))
    check('兜底判定会写进备注', typeof noassert.note === 'string' && noassert.note.includes('LICENSE 文本'), String(noassert.note))

    let rateLimited = ''
    try {
      await resolveGithubSource('ratelimit/demo', options)
    } catch (error) {
      rateLimited = String(error.message)
    }
    check('403 提示可能是限流', rateLimited.includes('403') && rateLimited.includes('限流'), rateLimited)

    let notFound = ''
    try {
      await fetchRepoMeta('nope/nope', options)
    } catch (error) {
      notFound = String(error.message)
    }
    check('404 报错带仓库名', notFound.includes('404') && notFound.includes('nope/nope'), notFound)
  } finally {
    server.close()
  }
}

// ---------- 落盘与描述 ----------
{
  const ws = await mkdtemp(join(tmpdir(), 'mh-source-'))
  try {
    check('空工作区没有来源', (await listSources(ws)).length === 0)
    check('来源文件路径固定', sourcesPath(ws).endsWith(join('.mini-harness', 'sources.json')))

    const first = { repo: 'mit/demo', url: 'https://github.com/mit/demo', commit: 'a'.repeat(40), license: 'MIT', licenseVerdict: 'allow', retrievedAt: new Date().toISOString() }
    await saveSource(ws, first)
    const saved = await listSources(ws)
    check('来源落盘', saved.length === 1 && saved[0].repo === 'mit/demo', JSON.stringify(saved))
    check('文件是合法 JSON', existsSync(sourcesPath(ws)) && JSON.parse(await readFile(sourcesPath(ws), 'utf8')).length === 1)

    await saveSource(ws, first)
    check('同 repo+commit 不重复', (await listSources(ws)).length === 1)

    await saveSource(ws, { ...first, repo: 'gpl/demo', license: 'GPL-3.0', licenseVerdict: 'block' })
    check('不同来源会追加', (await listSources(ws)).length === 2)

    const line = describeSource(first)
    check('描述含仓库/提交/许可证/判定', line.includes('mit/demo') && line.includes('aaaaaaaaaa') && line.includes('MIT') && line.includes('allow'), line)
    check('blockedSources 只挑禁止项', blockedSources(await listSources(ws)).map((item) => item.repo).join(',') === 'gpl/demo', JSON.stringify(blockedSources(await listSources(ws)).map((item) => item.repo)))
  } finally {
    await rm(ws, { recursive: true, force: true })
  }
}

const failed = checks.filter((item) => !item.ok)
console.log(`\n${checks.length - failed.length}/${checks.length} 通过`)
process.exitCode = failed.length ? 1 : 0
