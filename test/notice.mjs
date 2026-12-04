// 合规产物：NOTICE 文本、CycloneDX SBOM、落盘与总结。
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  buildComplianceArtifacts,
  buildNotice,
  buildSbom,
  describeCompliance,
  writeComplianceArtifacts,
} from '../src/notice.ts'

const checks = []
function check(name, ok, detail = '') {
  checks.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? `\n      ${String(detail).slice(0, 500)}` : ''}`)
}

const now = '2026-01-01T00:00:00.000Z'
const sources = [
  {
    repo: 'expressjs/express',
    url: 'https://github.com/expressjs/express',
    ref: '4.19.2',
    commit: '04bc62787be974874bc1467b23606c36bc9779ba',
    license: 'MIT',
    licenseVerdict: 'allow',
    retrievedAt: now,
  },
  {
    repo: 'some/mpl',
    url: 'https://github.com/some/mpl',
    commit: 'a'.repeat(40),
    license: 'MPL-2.0',
    licenseVerdict: 'review',
    retrievedAt: now,
  },
  {
    repo: 'bad/gpl',
    url: 'https://github.com/bad/gpl',
    commit: 'b'.repeat(40),
    license: 'GPL-3.0-only',
    licenseVerdict: 'block',
    retrievedAt: now,
  },
  {
    repo: 'no/license',
    url: 'https://github.com/no/license',
    licenseVerdict: 'review',
    retrievedAt: now,
    note: '没拿到 commit',
  },
]

// ============ NOTICE ============
{
  const text = buildNotice(sources, { project: '演示项目', version: '1.2.3', generatedAt: now })
  check('NOTICE 有标题与项目名', text.includes('演示项目 第三方组件声明'), text.slice(0, 80))
  check('NOTICE 写了组件数量', text.includes('组件数量：4'), text.slice(0, 400))
  check('NOTICE 按判定分组', text.includes('## 放行') && text.includes('## 需要人工确认') && text.includes('## 禁止'))
  check('放行项有许可证/提交/来源', text.includes('expressjs/express') && text.includes('MIT') && text.includes('04bc62787be9') && text.includes('https://github.com/expressjs/express'))
  check('review 项提示需确认', text.includes('需确认是否满足分发条件'))
  check('block 项写明不能分发', text.includes('不能随产品分发') && text.includes('bad/gpl'))
  check('缺失许可证写未知', text.includes('no/license') && text.includes('未知'))
  const withCopyright = buildNotice([{ ...sources[0], copyright: 'Express 作者', modified: '原样引入' }], { generatedAt: now })
  check('NOTICE 写版权方', withCopyright.includes('版权方：Express 作者'), withCopyright)
  check('NOTICE 写修改情况', withCopyright.includes('修改情况：原样引入'), withCopyright)
  check('结尾有免责说明', text.includes('不构成法律意见'))

  const onlyAllow = buildNotice([sources[0]], { generatedAt: now })
  check('只有放行项时不出现空分组', !onlyAllow.includes('## 需要人工确认') && !onlyAllow.includes('## 禁止'))

  const empty = buildNotice([], { generatedAt: now })
  check('没有来源也能生成', empty.includes('组件数量：0') && empty.includes('不构成法律意见'))
}

// ============ SBOM ============
{
  const sbom = buildSbom(sources, { project: '演示项目', version: '1.2.3', generatedAt: now })
  check('SBOM 是 CycloneDX', sbom.bomFormat === 'CycloneDX' && sbom.specVersion === '1.4')
  check('SBOM 有 metadata.timestamp', sbom.metadata.timestamp === now)
  check('SBOM 记录工具版本', sbom.metadata.tools[0].name === 'mini-harness' && sbom.metadata.tools[0].version === '1.2.3')
  check('SBOM 组件数量', Array.isArray(sbom.components) && sbom.components.length === 4)
  const express = sbom.components.find((item) => item.name === 'expressjs/express')
  check('组件有 purl（固定提交）', express.purl === 'pkg:github/expressjs/express@04bc62787be974874bc1467b23606c36bc9779ba', String(express.purl))
  check('组件有 SPDX 许可证', express.licenses[0].license.id === 'MIT', JSON.stringify(express.licenses))
  check('组件有许可证判定属性', express.properties.some((item) => item.name === 'mini-harness:licenseVerdict' && item.value === 'allow'))
  const withPolicy = buildSbom([{ ...sources[0], policyVersion: '2026.1', rule: 'allow-list' }], { generatedAt: now })
  check('SBOM 记录策略版本与规则', withPolicy.components[0].properties.some((item) => item.name === 'mini-harness:policyVersion' && item.value === '2026.1') && withPolicy.components[0].properties.some((item) => item.name === 'mini-harness:licenseRule' && item.value === 'allow-list'))
  check('组件有 VCS 外链', express.externalReferences[0].url === 'https://github.com/expressjs/express')
  const noLicense = sbom.components.find((item) => item.name === 'no/license')
  check('没许可证写 NOASSERTION', noLicense.licenses[0].license.name === 'NOASSERTION')
  check('备注写进属性', noLicense.properties.some((item) => item.name === 'mini-harness:note' && item.value === '没拿到 commit'))
  check('SBOM 可序列化', JSON.parse(JSON.stringify(sbom)).components.length === 4)
}

// ============ 落盘与总结 ============
{
  const artifacts = buildComplianceArtifacts(sources, { generatedAt: now })
  check('产物包含 NOTICE 与 SBOM 文本', artifacts.noticeText.startsWith('本项目 第三方组件声明') && artifacts.sbomText.includes('"bomFormat"'))
  check('产物标出禁止/待确认', artifacts.blocked.length === 1 && artifacts.review.length === 2, JSON.stringify({ blocked: artifacts.blocked.length, review: artifacts.review.length }))

  const summary = describeCompliance(sources)
  check('总结含放行/需确认/禁止数量', summary.includes('放行 1') && summary.includes('需确认 2') && summary.includes('禁止 1'), summary)
  check('总结点名禁止的仓库', summary.includes('bad/gpl'), summary)

  const ws = await mkdtemp(join(tmpdir(), 'mh-notice-'))
  try {
    const written = await writeComplianceArtifacts(ws, sources, { project: '演示项目', version: '1.2.3', generatedAt: now })
    check('NOTICE 落盘', existsSync(written.noticePath) && written.noticePath.endsWith('NOTICE'))
    check('SBOM 落盘', existsSync(written.sbomPath) && written.sbomPath.endsWith('sbom.cdx.json'))
    const notice = await readFile(written.noticePath, 'utf8')
    check('落盘 NOTICE 内容正确', notice.includes('expressjs/express') && notice.includes('组件数量：4'))
    const sbom = JSON.parse(await readFile(written.sbomPath, 'utf8'))
    check('落盘 SBOM 是合法 JSON', sbom.bomFormat === 'CycloneDX' && sbom.components.length === 4)
  } finally {
    await rm(ws, { recursive: true, force: true })
  }
}

const failed = checks.filter((item) => !item.ok)
console.log(`\n${checks.length - failed.length}/${checks.length} 通过`)
process.exitCode = failed.length ? 1 : 0
