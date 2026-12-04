import { stdout } from 'node:process'

/** 终端渲染：零依赖，只在真终端里上色，管道/重定向/NO_COLOR 时退化成纯文本。 */
const enabled = Boolean(stdout.isTTY) && !process.env.NO_COLOR && process.env.TERM !== 'dumb'

function paint(code: number): (text: string) => string {
  return (text: string) => (enabled ? `\u001b[${code}m${text}\u001b[0m` : text)
}

export const red = paint(31)
export const green = paint(32)
export const yellow = paint(33)
export const blue = paint(34)
export const magenta = paint(35)
export const cyan = paint(36)
export const gray = paint(90)
export const bold = paint(1)

export function write(text: string): void {
  stdout.write(text)
}

export function writeLine(text = ''): void {
  stdout.write(`${text}\n`)
}

/** 大数字压成 1.2k，终端里省地方。 */
export function num(value: number): string {
  if (!Number.isFinite(value)) return '0'
  if (Math.abs(value) < 1000) return String(Math.round(value))
  const k = value / 1000
  return `${k >= 10 ? Math.round(k) : k.toFixed(1).replace(/\.0$/, '')}k`
}

export interface BannerInfo {
  provider: string
  model: string
  toolCount: number
  workspace: string
  session: string
  mode: string
}

export function banner(info: BannerInfo): void {
  writeLine()
  writeLine(`  ${bold('mini-harness')} ${gray('v0.18.1')}`)
  writeLine(
    `  ${gray('model')} ${cyan(info.model)}   ${gray('tools')} ${info.toolCount > 0 ? green(`${info.toolCount} 个`) : gray('off')}   ${gray('mode')} ${magenta(info.mode)}`,
  )
  writeLine(`  ${gray('session')} ${gray(info.session)}   ${gray('cwd')} ${gray(info.workspace)}`)
  writeLine(`  ${gray('/help 看命令 · Ctrl+C 中断当前回答 · /exit 退出')}`)
  writeLine()
}
