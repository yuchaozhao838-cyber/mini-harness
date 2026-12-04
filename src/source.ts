// 第三方来源证据：引入一个依赖/仓库时，把「它是什么、固定到哪个提交、什么许可证、能不能用」记下来。
//
// 设计稿第二阶段验收要求「第三方引入可固定版本并追溯来源」，第三阶段是许可证门禁。
// 这里做最小闭环：
//   - GitHub 只读接入（REST API，可选 token，只用 GET）
//   - 固定提交：解析 owner/repo@ref → 具体 commit sha
//   - 许可证判定：ALLOW / REVIEW / BLOCK 三档
//   - 落盘：.mini-harness/sources.json，并作为 Run 证据
import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

export type LicenseVerdict = 'allow' | 'review' | 'block'

export interface SourceRef {
  /** 仓库标识（owner/repo）。 */
  repo: string
  /** 网页地址。 */
  url: string
  /** 请求时写的 ref（分支/标签/提交），可能为空（用默认分支）。 */
  ref?: string
  /** 固定下来的提交 sha（能固定就固定）。 */
  commit?: string
  /** SPDX 许可证标识，如 MIT、Apache-2.0。 */
  license?: string
  /** 许可证判定。 */
  licenseVerdict: LicenseVerdict
  /** 记录时间。 */
  retrievedAt: string
  /** 判定依据的策略版本。 */
  policyVersion?: string
  /** 命中的规则名（allow-list / review-list / block-list / unknown）。 */
  rule?: string
  /** 版权方 / 作者（NOTICE 里要写，能拿到就写）。 */
  copyright?: string
  /** 修改情况（原样引入 / 复制片段 / 改过）。 */
  modified?: string
  /** 备注（例如「没拿到 commit，只有默认分支」）。 */
  note?: string
}

/** 策略版本：设计稿要求策略判断记录版本，便于日后追溯「当时按什么规则判的」。 */
export const LICENSE_POLICY_VERSION = '2026.1'

/** 许可证策略：宽松放行，弱 copyleft 要人看，强 copyleft / 商业限制直接拦。 */
export const LICENSE_POLICY: Record<LicenseVerdict, string[]> = {
  allow: ['MIT', 'Apache-2.0', 'BSD-2-Clause', 'BSD-3-Clause', 'ISC', '0BSD', 'Unlicense', 'CC0-1.0', 'WTFPL'],
  review: ['MPL-2.0', 'LGPL-2.1-only', 'LGPL-2.1-or-later', 'LGPL-3.0-only', 'LGPL-3.0-or-later', 'EPL-2.0', 'CDDL-1.0', 'Artistic-2.0'],
  block: ['GPL-2.0-only', 'GPL-2.0-or-later', 'GPL-3.0-only', 'GPL-3.0-or-later', 'AGPL-3.0-only', 'AGPL-3.0-or-later', 'SSPL-1.0', 'BUSL-1.1'],
}

export type LicenseRule = 'allow-list' | 'block-list' | 'review-list' | 'prefix-fallback' | 'unknown'

export interface LicenseDecision {
  license?: string
  verdict: LicenseVerdict
  /** 判定依据的策略版本（设计稿 10.5：策略判断要能追溯当时按什么规则判的）。 */
  policyVersion: string
  /** 命中的规则：名单命中 / 前缀兜底 / 未知。 */
  rule: LicenseRule
}

/** 许可证 → 判定 + 判定依据。未知/缺失按 review（不默认放行，也不误杀）。 */
export function decideLicense(spdx?: string): LicenseDecision {
  const policyVersion = LICENSE_POLICY_VERSION
  if (!spdx || !spdx.trim()) return { license: spdx, verdict: 'review', policyVersion, rule: 'unknown' }
  const value = spdx.trim()
  for (const verdict of ['allow', 'review', 'block'] as const) {
    if (LICENSE_POLICY[verdict].includes(value)) {
      return { license: value, verdict, policyVersion, rule: `${verdict}-list` as LicenseRule }
    }
  }
  // 大小写/后缀兜底：GPL-3.0、AGPL-3.0、Apache-2.0 这类常见写法
  const upper = value.toUpperCase()
  const verdict: LicenseVerdict =
    upper.startsWith('AGPL') || upper === 'SSPL-1.0' || upper === 'BUSL-1.1'
      ? 'block'
      : upper.startsWith('GPL')
        ? 'block'
        : upper.startsWith('LGPL') || upper.startsWith('MPL') || upper.startsWith('EPL')
          ? 'review'
          : upper.startsWith('APACHE') || upper === 'MIT' || upper.startsWith('BSD') || upper === 'ISC'
            ? 'allow'
            : 'review'
  return { license: value, verdict, policyVersion, rule: 'prefix-fallback' }
}

/** 许可证 → 判定（只要结论时用这个）。 */
export function licenseVerdict(spdx?: string): LicenseVerdict {
  return decideLicense(spdx).verdict
}

/** 从 LICENSE 文本里猜 SPDX（没有 API 时兜底用）。 */
export function guessLicense(text: string): string | undefined {
  const body = text.slice(0, 4000)
  if (/MIT License/i.test(body)) return 'MIT'
  if (/Apache License\s*,?\s*Version 2\.0/i.test(body)) return 'Apache-2.0'
  if (/GNU AFFERO GENERAL PUBLIC LICENSE/i.test(body)) return 'AGPL-3.0-only'
  if (/GNU LESSER GENERAL PUBLIC LICENSE/i.test(body)) return /Version 3/i.test(body) ? 'LGPL-3.0-only' : 'LGPL-2.1-only'
  if (/GNU GENERAL PUBLIC LICENSE/i.test(body)) return /Version 3/i.test(body) ? 'GPL-3.0-only' : 'GPL-2.0-only'
  if (/Mozilla Public License\s*Version 2\.0/i.test(body)) return 'MPL-2.0'
  if (/Redistribution and use in source and binary forms/i.test(body)) return /3\.\s*Neither the name/i.test(body) ? 'BSD-3-Clause' : 'BSD-2-Clause'
  if (/ISC License/i.test(body)) return 'ISC'
  return undefined
}

export interface GithubFetchOptions {
  token?: string
  /** 测试用：换成假 API 地址。 */
  apiBase?: string
  /** 测试用：注入 fetch。 */
  fetchImpl?: typeof fetch
}

interface RepoMeta {
  repo: string
  htmlUrl: string
  defaultBranch: string
  license?: string
  licenseName?: string
}

function authHeaders(token?: string): Record<string, string> {
  const headers: Record<string, string> = {
    accept: 'application/vnd.github+json',
    'user-agent': 'mini-harness',
  }
  if (token) headers.authorization = `Bearer ${token}`
  return headers
}

/** 解析 `owner/repo`、`owner/repo@ref`、`https://github.com/owner/repo` 三种写法。 */
export function parseSourceInput(input: string): { repo: string; ref?: string } | undefined {
  const text = input.trim().replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/i, '').replace(/\/+$/, '')
  const match = /^([\w.-]+)\/([\w.-]+?)(?:@([\w./-]+))?$/.exec(text)
  if (!match) return undefined
  return { repo: `${match[1]}/${match[2]}`, ref: match[3] }
}

/** 读仓库元信息（只读 GET）。 */
export async function fetchRepoMeta(repo: string, options: GithubFetchOptions = {}): Promise<RepoMeta> {
  const base = options.apiBase ?? 'https://api.github.com'
  const doFetch = options.fetchImpl ?? fetch
  const response = await doFetch(`${base}/repos/${repo}`, { headers: authHeaders(options.token) })
  if (!response.ok) {
    throw new Error(`GitHub 返回 ${response.status}（${repo}）${response.status === 403 ? '：可能触发了未登录限流，用 --token 或 GITHUB_TOKEN' : ''}`)
  }
  const data = (await response.json()) as Record<string, unknown>
  const license = (data.license ?? {}) as Record<string, unknown>
  return {
    repo,
    htmlUrl: String(data.html_url ?? `https://github.com/${repo}`),
    defaultBranch: String(data.default_branch ?? 'main'),
    license: typeof license.spdx_id === 'string' ? license.spdx_id : undefined,
    licenseName: typeof license.name === 'string' ? license.name : undefined,
  }
}

/** 取某个 ref 对应的提交 sha（固定版本用）。 */
export async function fetchCommitSha(repo: string, ref: string, options: GithubFetchOptions = {}): Promise<string | undefined> {
  const base = options.apiBase ?? 'https://api.github.com'
  const doFetch = options.fetchImpl ?? fetch
  const response = await doFetch(`${base}/repos/${repo}/commits/${encodeURIComponent(ref)}`, { headers: authHeaders(options.token) })
  if (!response.ok) return undefined
  const data = (await response.json()) as Record<string, unknown>
  return typeof data.sha === 'string' ? data.sha : undefined
}

/**
 * 从 LICENSE 文件文本兜底识别许可证。
 * GitHub 对 git/git、nodejs/node 这类自定义/多文件许可证会返回 NOASSERTION，
 * 但文本里往往就是标准 GPL/Apache，读出来自己判比直接标 review 准。
 */
export async function fetchLicenseGuess(repo: string, options: GithubFetchOptions = {}): Promise<string | undefined> {
  const base = options.apiBase ?? 'https://api.github.com'
  const doFetch = options.fetchImpl ?? fetch
  const response = await doFetch(`${base}/repos/${repo}/license`, { headers: authHeaders(options.token) })
  if (!response.ok) return undefined
  const data = (await response.json()) as Record<string, unknown>
  const license = (data.license ?? {}) as Record<string, unknown>
  const spdx = typeof license.spdx_id === 'string' ? license.spdx_id : undefined
  if (spdx && spdx !== 'NOASSERTION') return spdx
  const content = typeof data.content === 'string' ? Buffer.from(data.content, 'base64').toString('utf8') : ''
  return guessLicense(content)
}

/** 解析一个 GitHub 来源：仓库 + 固定提交 + 许可证判定。 */
export async function resolveGithubSource(input: string, options: GithubFetchOptions = {}): Promise<SourceRef> {
  const parsed = parseSourceInput(input)
  if (!parsed) throw new Error(`看不懂的来源：${input}（写成 owner/repo 或 owner/repo@ref）`)
  const meta = await fetchRepoMeta(parsed.repo, options)
  const ref = parsed.ref ?? meta.defaultBranch
  const commit = await fetchCommitSha(parsed.repo, ref, options)
  // GitHub 没给出明确 SPDX 时，读 LICENSE 文本自己判
  let license = meta.license
  let guessed = false
  if (!license || license === 'NOASSERTION') {
    const fromText = await fetchLicenseGuess(parsed.repo, options)
    if (fromText) {
      license = fromText
      guessed = true
    }
  }
  const notes: string[] = []
  if (guessed) notes.push(`GitHub 没标 SPDX，按 LICENSE 文本判定为 ${license}`)
  if (!commit) notes.push(`没拿到 ${ref} 的 commit（只有分支信息）`)
  const decision = decideLicense(license)
  return {
    repo: meta.repo,
    url: meta.htmlUrl,
    ref: parsed.ref,
    commit,
    license,
    licenseVerdict: decision.verdict,
    policyVersion: decision.policyVersion,
    rule: decision.rule,
    retrievedAt: new Date().toISOString(),
    note: notes.length > 0 ? notes.join('；') : undefined,
  }
}

/** 来源记录文件路径。 */
export function sourcesPath(workspace: string): string {
  return join(workspace, '.mini-harness', 'sources.json')
}

/** 读已记录的来源（没有就空数组）。 */
export async function listSources(workspace: string): Promise<SourceRef[]> {
  const file = sourcesPath(workspace)
  if (!existsSync(file)) return []
  try {
    const data = JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, '')) as unknown
    return Array.isArray(data) ? (data as SourceRef[]) : []
  } catch {
    return []
  }
}

/** 追加/更新一条来源记录（同 repo+commit 覆盖，避免重复）。 */
export async function saveSource(workspace: string, ref: SourceRef): Promise<SourceRef[]> {
  const file = sourcesPath(workspace)
  const current = await listSources(workspace)
  const key = `${ref.repo}@${ref.commit ?? ref.ref ?? ''}`
  const next = current.filter((item) => `${item.repo}@${item.commit ?? item.ref ?? ''}` !== key)
  next.push(ref)
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
  return next
}

/** 一条来源压成一行（CLI/报告用）。 */
export function describeSource(ref: SourceRef): string {
  const badge = ref.licenseVerdict === 'allow' ? '✔' : ref.licenseVerdict === 'review' ? '⚠' : '✖'
  const commit = ref.commit ? ref.commit.slice(0, 10) : '未固定'
  const license = ref.license ?? '未知许可证'
  return `${badge} ${ref.repo}@${commit}  ${license}（${ref.licenseVerdict}）${ref.url}`
}

/** 许可证策略表（CLI 打印用）。 */
export function describePolicy(): string {
  return (['allow', 'review', 'block'] as const)
    .map((verdict) => {
      const label = verdict === 'allow' ? '放行' : verdict === 'review' ? '需人工确认' : '禁止'
      return `${label.padEnd(5)} ${LICENSE_POLICY[verdict].join(', ')}`
    })
    .join('\n')
}

/** 检查一组来源里有没有 BLOCK 的（Run 门禁用）。 */
export function blockedSources(sources: SourceRef[]): SourceRef[] {
  return sources.filter((source) => source.licenseVerdict === 'block')
}
