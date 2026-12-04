import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Message } from './llm.ts'

export interface SessionData {
  version: 1
  id: string
  createdAt: string
  updatedAt: string
  provider: string
  model: string
  system: string
  messages: Message[]
}

export interface SessionMeta {
  id: string
  updatedAt: string
  model: string
  messages: number
  preview: string
}

export function sessionsDir(workspace: string): string {
  return join(workspace, '.mini-harness', 'sessions')
}

export function newSessionId(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  const stamp =
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}` +
    `-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  return `${stamp}-${Math.random().toString(36).slice(2, 6)}`
}

export async function saveSession(workspace: string, data: SessionData): Promise<string> {
  const dir = sessionsDir(workspace)
  await mkdir(dir, { recursive: true })
  const file = join(dir, `${data.id}.json`)
  const payload: SessionData = { ...data, updatedAt: new Date().toISOString() }
  await writeFile(file, JSON.stringify(payload, null, 2), 'utf8')
  return file
}

export async function listSessions(workspace: string): Promise<SessionMeta[]> {
  const dir = sessionsDir(workspace)
  let names: string[]
  try {
    names = await readdir(dir)
  } catch {
    return []
  }
  const metas: SessionMeta[] = []
  for (const name of names) {
    if (!name.endsWith('.json')) continue
    try {
      const data = JSON.parse(await readFile(join(dir, name), 'utf8')) as SessionData
      const firstUser = data.messages.find((m) => m.role === 'user')
      metas.push({
        id: data.id,
        updatedAt: data.updatedAt,
        model: data.model,
        messages: data.messages.length,
        preview: firstUser && 'content' in firstUser ? String(firstUser.content).slice(0, 60) : '(空)',
      })
    } catch {
      /* 跳过坏文件 */
    }
  }
  return metas.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
}

export async function loadSession(workspace: string, idOrLast: string): Promise<SessionData> {
  if (idOrLast === 'last') {
    const metas = await listSessions(workspace)
    if (metas.length === 0) throw new Error('没有找到任何历史会话')
    return loadSession(workspace, metas[0].id)
  }
  const file = join(sessionsDir(workspace), `${idOrLast}.json`)
  let raw: string
  try {
    raw = await readFile(file, 'utf8')
  } catch {
    throw new Error(`找不到会话 ${idOrLast}。用 /sessions 看列表。`)
  }
  const data = JSON.parse(raw) as SessionData
  if (!Array.isArray(data.messages)) throw new Error(`会话文件损坏：${file}`)
  return data
}
