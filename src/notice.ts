// 开源合规产物：NOTICE（人看的归属声明）+ SBOM（机器读的物料清单）。
//
// 设计稿第三阶段要求「开源合规门禁」：引入第三方就要能列出「是什么、哪个版本、什么许可证、
// 从哪来」，并且能随产物一起交付。这里只做最小但完整的一版：
//   - NOTICE：纯文本，按许可证分组，BLOCK 项不会出现在放行清单里（它们在 Run 阶段就被挡了）
//   - SBOM：CycloneDX 1.4 精简版（components + licenses + purl），任何 SBOM 工具都能读
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { SourceRef } from './source.ts'
import { blockedSources } from './source.ts'

export const TOOL_NAME = 'mini-harness'
export const TOOL_VENDOR = 'mini-harness'

export interface ComplianceOptions {
  /** 产物里写的项目名，默认取工作区目录名。 */
  project?: string
  /** 产物版本，默认取 package.json 里的 version（拿不到就 0.0.0）。 */
  version?: string
  /** 生成时间，默认现在。 */
  generatedAt?: string
}

function shortCommit(commit?: string): string {
  return commit ? commit.slice(0, 12) : '（未固定）'
}

function purl(source: SourceRef): string {
  const ref = source.commit ?? source.ref ?? 'HEAD'
  return `pkg:github/${source.repo}@${ref}`
}

/** 生成 NOTICE 文本。 */
export function buildNotice(sources: SourceRef[], options: ComplianceOptions = {}): string {
  const generatedAt = options.generatedAt ?? new Date().toISOString()
  const lines: string[] = []
  lines.push(`${options.project ?? '本项目'} 第三方组件声明（NOTICE）`)
  lines.push('='.repeat(40))
  lines.push('')
  lines.push(`生成时间：${generatedAt}`)
  lines.push(`组件数量：${sources.length}`)
  lines.push('')
  lines.push('本项目的部分实现参考/引入了下列第三方开源项目。每个组件都固定到了具体提交，')
  lines.push('许可证与来源如下；如与各项目仓库中的 LICENSE 文件冲突，以原仓库为准。')
  lines.push('')

  const byVerdict = {
    allow: sources.filter((source) => source.licenseVerdict === 'allow'),
    review: sources.filter((source) => source.licenseVerdict === 'review'),
    block: sources.filter((source) => source.licenseVerdict === 'block'),
  }

  if (byVerdict.allow.length > 0) {
    lines.push('## 放行（可随产品分发）')
    lines.push('')
    for (const [index, source] of byVerdict.allow.entries()) {
      lines.push(`${index + 1}. ${source.repo}${source.ref ? `（${source.ref}）` : ''}`)
      lines.push(`   许可证：${source.license ?? '未知'}`)
      if (source.copyright) lines.push(`   版权方：${source.copyright}`)
      if (source.modified) lines.push(`   修改情况：${source.modified}`)
      lines.push(`   提交：${shortCommit(source.commit)}`)
      lines.push(`   来源：${source.url}`)
      lines.push('')
    }
  }

  if (byVerdict.review.length > 0) {
    lines.push('## 需要人工确认（弱 copyleft / 无法自动识别）')
    lines.push('')
    for (const [index, source] of byVerdict.review.entries()) {
      lines.push(`${index + 1}. ${source.repo}${source.ref ? `（${source.ref}）` : ''}`)
      lines.push(`   许可证：${source.license ?? '未知'}（需确认是否满足分发条件）`)
      if (source.copyright) lines.push(`   版权方：${source.copyright}`)
      if (source.modified) lines.push(`   修改情况：${source.modified}`)
      lines.push(`   提交：${shortCommit(source.commit)}`)
      lines.push(`   来源：${source.url}`)
      lines.push('')
    }
  }

  if (byVerdict.block.length > 0) {
    lines.push('## 禁止（不能随产品分发）')
    lines.push('')
    for (const source of byVerdict.block) {
      lines.push(`- ${source.repo}：${source.license ?? '未知'}（应移除或替换）`)
    }
    lines.push('')
  }

  lines.push('---')
  lines.push(`由 ${TOOL_NAME} 生成；许可证判定是规则表 + 文本匹配，不构成法律意见。`)
  return `${lines.join('\n')}\n`
}

/** 生成 CycloneDX 1.4 精简 SBOM。 */
export function buildSbom(sources: SourceRef[], options: ComplianceOptions = {}): Record<string, unknown> {
  const generatedAt = options.generatedAt ?? new Date().toISOString()
  const components = sources.map((source) => {
    const license = source.license && source.license !== 'NOASSERTION' ? source.license : undefined
    return {
      type: 'library',
      'bom-ref': `${source.repo}@${source.commit ?? source.ref ?? 'HEAD'}`,
      name: source.repo,
      version: source.commit ?? source.ref ?? 'HEAD',
      purl: purl(source),
      externalReferences: [{ type: 'vcs', url: source.url }],
      ...(license
        ? { licenses: [{ license: { id: license } }] }
        : { licenses: [{ license: { name: 'NOASSERTION' } }] }),
      properties: [
        { name: 'mini-harness:licenseVerdict', value: source.licenseVerdict },
        ...(source.policyVersion ? [{ name: 'mini-harness:policyVersion', value: source.policyVersion }] : []),
        ...(source.rule ? [{ name: 'mini-harness:licenseRule', value: source.rule }] : []),
        ...(source.copyright ? [{ name: 'mini-harness:copyright', value: source.copyright }] : []),
        ...(source.modified ? [{ name: 'mini-harness:modified', value: source.modified }] : []),
        { name: 'mini-harness:retrievedAt', value: source.retrievedAt },
        ...(source.note ? [{ name: 'mini-harness:note', value: source.note }] : []),
      ],
    }
  })
  return {
    bomFormat: 'CycloneDX',
    specVersion: '1.4',
    version: 1,
    metadata: {
      timestamp: generatedAt,
      tools: [{ vendor: TOOL_VENDOR, name: TOOL_NAME, version: options.version ?? '0.0.0' }],
      component: {
        type: 'application',
        'bom-ref': `${options.project ?? 'project'}@${options.version ?? '0.0.0'}`,
        name: options.project ?? 'project',
        version: options.version ?? '0.0.0',
      },
    },
    components,
  }
}

export interface ComplianceArtifacts {
  notice: string
  sbom: Record<string, unknown>
  noticeText: string
  sbomText: string
  blocked: SourceRef[]
  review: SourceRef[]
}

/** 生成两份产物的内容（不落盘）。 */
export function buildComplianceArtifacts(sources: SourceRef[], options: ComplianceOptions = {}): ComplianceArtifacts {
  const noticeText = buildNotice(sources, options)
  const sbom = buildSbom(sources, options)
  return {
    notice: 'NOTICE',
    sbom,
    noticeText,
    sbomText: `${JSON.stringify(sbom, null, 2)}\n`,
    blocked: blockedSources(sources),
    review: sources.filter((source) => source.licenseVerdict === 'review'),
  }
}

/** 写进工作区（NOTICE + sbom.cdx.json），返回路径。 */
export async function writeComplianceArtifacts(
  workspace: string,
  sources: SourceRef[],
  options: ComplianceOptions = {},
): Promise<{ noticePath: string; sbomPath: string; blocked: SourceRef[]; review: SourceRef[] }> {
  const artifacts = buildComplianceArtifacts(sources, options)
  await mkdir(workspace, { recursive: true })
  const noticePath = join(workspace, 'NOTICE')
  const sbomPath = join(workspace, 'sbom.cdx.json')
  await writeFile(noticePath, artifacts.noticeText, 'utf8')
  await writeFile(sbomPath, artifacts.sbomText, 'utf8')
  return { noticePath, sbomPath, blocked: artifacts.blocked, review: artifacts.review }
}

/** 一句话总结合规状态（CLI 和报告里用）。 */
export function describeCompliance(sources: SourceRef[]): string {
  const blocked = blockedSources(sources)
  const review = sources.filter((source) => source.licenseVerdict === 'review')
  const allow = sources.filter((source) => source.licenseVerdict === 'allow')
  const parts = [`共 ${sources.length} 个第三方来源：放行 ${allow.length}`]
  if (review.length > 0) parts.push(`需确认 ${review.length}（${review.map((source) => source.repo).join('、')}）`)
  if (blocked.length > 0) parts.push(`禁止 ${blocked.length}（${blocked.map((source) => source.repo).join('、')}）`)
  return parts.join('，')
}
