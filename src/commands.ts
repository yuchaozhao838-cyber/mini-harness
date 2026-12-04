import { existsSync } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

export interface CustomCommand {
  name: string
  description: string
  body: string
  file: string
}

function commandsDir(workspace: string): string {
  return resolve(workspace, '.mini-harness', 'commands')
}

/** 读 `.mini-harness/commands/*.md`：文件名即命令名，首行非空文本作为描述。 */
export async function loadCommands(workspace: string): Promise<CustomCommand[]> {
  const dir = commandsDir(workspace)
  if (!existsSync(dir)) return []
  let names: string[]
  try {
    names = await readdir(dir)
  } catch {
    return []
  }
  const commands: CustomCommand[] = []
  for (const name of names) {
    if (!name.toLowerCase().endsWith('.md')) continue
    const file = join(dir, name)
    let body: string
    try {
      body = await readFile(file, 'utf8')
    } catch {
      continue
    }
    const trimmed = body.trim()
    if (!trimmed) continue
    const firstLine = trimmed.split(/\r?\n/).find((line) => line.trim().length > 0) ?? ''
    const description = firstLine.replace(/^#+\s*/, '').trim().slice(0, 80)
    commands.push({
      name: name.replace(/\.md$/i, ''),
      description: description || '(无描述)',
      body: trimmed,
      file: file.replace(/\\/g, '/'),
    })
  }
  return commands.sort((a, b) => a.name.localeCompare(b.name))
}

/** `$ARGUMENTS` 被替换成命令行参数；没有占位符时把参数追加到末尾。 */
export function expandCommand(command: CustomCommand, args: string): string {
  if (command.body.includes('$ARGUMENTS')) {
    return command.body.split('$ARGUMENTS').join(args.trim())
  }
  const extra = args.trim()
  return extra ? `${command.body}\n\n${extra}` : command.body
}

export function findCommand(commands: CustomCommand[], name: string): CustomCommand | undefined {
  const target = name.replace(/^\//, '').toLowerCase()
  return commands.find((c) => c.name.toLowerCase() === target)
}
